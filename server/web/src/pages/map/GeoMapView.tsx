/*
 * The map: units, phones and the links between units, the topology (every link between phones and units with a
 * position, coloured by link type, and each one's devices around it), plus coverage hexagons of one AP and the
 * best AP per place, over OpenStreetMap. Loaded lazily (MapLibre).
 */
import { Anchor, Badge, Box, Button, Chip, CloseButton, Group, NumberInput, Paper, Select, Stack, Text, Tooltip, useComputedColorScheme } from "@mantine/core";
import { useDebouncedValue } from "@mantine/hooks";
import { IconFocus2, IconMapPin } from "@tabler/icons-react";
import type { GeoMap, PositionSource } from "@segap/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { useBestAp, useCoverage, useGeoMap, useNodes, useTopology } from "../../api/hooks";
import { Empty, ErrorAlert, Hint, LinkText, Loading, OnlineBadge, RelativeTime } from "../../components/common";
import { TimeRangePicker } from "../../components/TimeRangePicker";
import {
  type LayerGroup,
  fitTo,
  phoneMarkerEl,
  routerMarkerEl,
  spreadOffsets,
  unitMarkerEl,
  useHoverPopup,
  useLayers,
  useMapLibre,
  useMarkers,
  useSourceData,
  useVisibility,
} from "../../components/map/maplibre";
import { formatDbm, formatMs, formatPct } from "../../lib/format";
import {
  OFFLINE_HEX,
  QUALITY_HEX,
  RSSI_SCALE,
  ROLE_HEX,
  apColors,
  bestApFeatures,
  boundsOf,
  coverageFeatures,
  halowRole,
  isMeshGate,
  linkFeatures,
  popupHtml,
  topologyFeatures,
  unitColor,
} from "../../lib/geo";
import { LEGEND_TYPES, NETMAP_COLORS, halowModeText, legendLabel, linkColor } from "../../lib/netmap";
import { POSITION_TEXT, isTyped } from "../../lib/position";
import { type TimeRange, resolveRange } from "../../lib/timeRange";

/** A router's place: "gps" and "board" are live ones, all else is typed (an older server doesn't say). */
const sourceOf = (p: GeoMap["phones"][number] & { source?: string | null }): string => p.source ?? "fixed";
const isLive = (p: GeoMap["phones"][number]) => ["gps", "board"].includes(sourceOf(p));

type LayerKey = "units" | "phones" | "links" | "topology" | "coverage" | "best";

const LAYERS: LayerGroup[] = [
  {
    source: "best",
    layers: [
      { id: "best-fill", type: "fill", source: "best", paint: { "fill-color": ["get", "color"], "fill-opacity": 0.45 } },
      { id: "best-line", type: "line", source: "best", paint: { "line-color": ["get", "color"], "line-width": 1, "line-opacity": 0.8 } },
    ],
  },
  {
    source: "coverage",
    layers: [
      { id: "coverage-fill", type: "fill", source: "coverage", paint: { "fill-color": ["get", "color"], "fill-opacity": 0.55 } },
      { id: "coverage-line", type: "line", source: "coverage", paint: { "line-color": "#ffffff", "line-width": 0.6, "line-opacity": 0.7 } },
    ],
  },
  {
    source: "links",
    layers: [
      // A wider transparent line makes thin links easy to hover.
      { id: "links-hit", type: "line", source: "links", paint: { "line-color": "#000", "line-opacity": 0, "line-width": 12 } },
      {
        id: "links-line",
        type: "line",
        source: "links",
        filter: ["!", ["get", "noReply"]],
        paint: { "line-color": ["get", "color"], "line-width": 3 },
        layout: { "line-cap": "round" },
      },
      {
        id: "links-noreply",
        type: "line",
        source: "links",
        filter: ["get", "noReply"],
        paint: { "line-color": ["get", "color"], "line-width": 3, "line-dasharray": [2, 1.5] },
      },
    ],
  },
  {
    // the topology: links between phones and units, and the spokes to each one's devices (from zoom 15)
    source: "topo-links",
    layers: [
      { id: "topo-hit", type: "line", source: "topo-links", filter: ["!", ["get", "spoke"]], paint: { "line-color": "#000", "line-opacity": 0, "line-width": 12 } },
      {
        id: "topo-spoke",
        type: "line",
        source: "topo-links",
        minzoom: 15,
        filter: ["get", "spoke"],
        paint: { "line-color": ["get", "color"], "line-width": 1.5, "line-opacity": 0.85 },
      },
      {
        id: "topo-line",
        type: "line",
        source: "topo-links",
        filter: ["all", ["!", ["get", "spoke"]], ["!", ["get", "noReply"]]],
        paint: { "line-color": ["get", "color"], "line-width": 3.5 },
        layout: { "line-cap": "round" },
      },
      {
        id: "topo-noreply",
        type: "line",
        source: "topo-links",
        filter: ["all", ["!", ["get", "spoke"]], ["get", "noReply"]],
        paint: { "line-color": ["get", "color"], "line-width": 3.5, "line-dasharray": [2, 1.5] },
      },
    ],
  },
  {
    source: "topo-devices",
    layers: [
      {
        id: "topo-dev",
        type: "circle",
        source: "topo-devices",
        minzoom: 15,
        paint: {
          "circle-radius": 5,
          "circle-color": ["get", "color"],
          "circle-opacity": ["case", ["get", "active"], 1, 0.45],
          "circle-stroke-color": "#ffffff",
          "circle-stroke-width": 1.5,
          "circle-stroke-opacity": ["case", ["get", "active"], 1, 0.45],
        },
      },
    ],
  },
];

const TOPO_LAYERS = ["topo-hit", "topo-spoke", "topo-line", "topo-noreply", "topo-dev"];

const DEFAULT_LAYERS: Record<LayerKey, boolean> = { units: true, phones: true, links: true, topology: false, coverage: false, best: false };

type Selected = { kind: "unit"; id: string } | { kind: "phone"; id: string } | null;

function Legend({ title, items }: { title: string; items: { color: string; label: string; dashed?: boolean; square?: boolean }[] }) {
  return (
    <Stack gap={3}>
      <Text size="xs" fw={700}>
        {title}
      </Text>
      {items.map((i) => (
        <Group key={i.label} gap={6} wrap="nowrap">
          {i.square ? (
            <Box w={14} h={10} style={{ background: i.color, borderRadius: 2, opacity: 0.85, flexShrink: 0 }} />
          ) : (
            <Box component="svg" w={22} h={8} style={{ flexShrink: 0 }}>
              <line x1="0" y1="4" x2="22" y2="4" stroke={i.color} strokeWidth="3" strokeDasharray={i.dashed ? "4 3" : undefined} />
            </Box>
          )}
          <Text size="xs" style={{ whiteSpace: "nowrap" }}>
            {i.label}
          </Text>
        </Group>
      ))}
    </Stack>
  );
}

function SelectedPanel({ map, selected, onClose }: { map: GeoMap; selected: NonNullable<Selected>; onClose: () => void }) {
  if (selected.kind === "unit") {
    const n = map.nodes.find((x) => x.id === selected.id);
    if (!n) return null;
    const parent = n.parentId ? map.nodes.find((x) => x.id === n.parentId) : undefined;
    return (
      <Stack gap={6}>
        <Group justify="space-between" wrap="nowrap">
          <Text fw={700} size="sm">
            {n.name}
          </Text>
          <CloseButton size="sm" onClick={onClose} aria-label="Close" />
        </Group>
        <Group gap={6}>
          <OnlineBadge online={n.online} />
          {n.halowMode && <Badge size="sm" variant="light">{halowModeText(n.halowMode)}</Badge>}
          {n.fixed && <Badge size="sm" variant="outline" color="gray">fixed position</Badge>}
        </Group>
        {parent && (
          <Text size="xs">
            AP: <b>{parent.name}</b>
          </Text>
        )}
        <LinkText link={n.link} empty="no link data" />
        <Text size="xs" c="dimmed">
          Position from {POSITION_TEXT[n.source as PositionSource] ?? n.source}
        </Text>
        <Group gap="xs">
          <Button size="compact-xs" component={Link} to={`/nodes/${n.id}`} variant="light">
            Open unit
          </Button>
          <Button size="compact-xs" component={Link} to={`/nodes/${n.id}/location`} variant="subtle" leftSection={<IconMapPin size={12} />}>
            Track
          </Button>
        </Group>
      </Stack>
    );
  }
  const p = map.phones.find((x) => x.id === selected.id);
  if (!p) return null;
  return (
    <Stack gap={6}>
      <Group justify="space-between" wrap="nowrap">
        <Text fw={700} size="sm">
          {p.name}
        </Text>
        <CloseButton size="sm" onClick={onClose} aria-label="Close" />
      </Group>
      <OnlineBadge online={p.online} />
      {p.at && (
        <Text size="xs" c="dimmed">
          Position <RelativeTime value={p.at} />
        </Text>
      )}
      {p.platform === "openwrt" && (
        <Text size="xs" c="dimmed">
          Router · {sourceOf(p) === "gps" ? "from its GPS" : sourceOf(p) === "board" ? "from the GPS of a HaLow board" : "fixed position"}
        </Text>
      )}
      <Anchor component={Link} to={`/devices/${p.id}`} size="sm">
        {p.platform === "openwrt" ? "Open router →" : "Open phone →"}
      </Anchor>
    </Stack>
  );
}

export default function GeoMapView() {
  const geo = useGeoMap();
  const nodes = useNodes();
  const [layers, setLayers] = useState<Record<LayerKey, boolean>>(DEFAULT_LAYERS);
  const [range, setRange] = useState<TimeRange>({ preset: "7d" });
  const [cellInput, setCellInput] = useState<number>(25);
  const [cellM] = useDebouncedValue(Math.min(200, Math.max(10, cellInput || 25)), 400);
  const [minSamples, setMinSamples] = useState<number>(3);
  const [ap, setAp] = useState<string | null>(null);
  const [selected, setSelected] = useState<Selected>(null);
  const minute = Math.floor(Date.now() / 60_000);
  const win = useMemo(() => resolveRange(range, minute * 60_000), [range, minute]);

  // APs to choose for coverage: units in AP or mesh gateway mode (all units if none says so).
  const apOptions = useMemo(() => {
    const all = nodes.data ?? [];
    const aps = all.filter((n) => halowRole(n.halowMode) === "ap" || isMeshGate(n.halowMode));
    return (aps.length > 0 ? aps : all).map((n) => ({ value: n.id, label: n.name })).sort((a, b) => a.label.localeCompare(b.label));
  }, [nodes.data]);
  useEffect(() => {
    if (ap === null && apOptions.length > 0) setAp(apOptions[0]!.value);
  }, [ap, apOptions]);

  // every phone's topology, while the Topology layer is on
  const topo = useTopology({}, layers.topology);
  const scheme = useComputedColorScheme("light");

  const coverage = useCoverage({ cellM, ap: ap ?? "", minSamples, from: win.from, to: win.to }, layers.coverage);
  const best = useBestAp({ cellM, minSamples, from: win.from, to: win.to }, layers.best);

  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const map = useMapLibre(container);
  useLayers(map, LAYERS);

  const data = geo.data;
  const links = useMemo(() => (data ? linkFeatures(data) : null), [data]);
  const topoFc = useMemo(() => (data && topo.data ? topologyFeatures(topo.data, data, scheme) : null), [data, topo.data, scheme]);
  const covFc = useMemo(() => (coverage.data ? coverageFeatures(coverage.data) : null), [coverage.data]);
  const bestColors = useMemo(() => apColors((best.data ?? []).map((c) => c.ap)), [best.data]);
  const bestFc = useMemo(() => (best.data ? bestApFeatures(best.data, bestColors) : null), [best.data, bestColors]);
  const bestLegend = useMemo(() => {
    const names = new Map((best.data ?? []).map((c) => [c.ap, c.apName]));
    return [...bestColors.entries()].map(([id, color]) => ({ color, label: names.get(id) ?? id, square: true }));
  }, [best.data, bestColors]);

  useSourceData(map, "links", links);
  useSourceData(map, "topo-links", topoFc?.links ?? null);
  useSourceData(map, "topo-devices", topoFc?.devices ?? null);
  useSourceData(map, "coverage", covFc);
  useSourceData(map, "best", bestFc);
  useVisibility(map, ["links-hit", "links-line", "links-noreply"], layers.links);
  useVisibility(map, TOPO_LAYERS, layers.topology);
  useVisibility(map, ["coverage-fill", "coverage-line"], layers.coverage);
  useVisibility(map, ["best-fill", "best-line"], layers.best);

  // where both draw a unit's link, the Topology layer's popup (which also gives the quality) stands in for this one
  useHoverPopup(map, layers.topology ? [] : ["links-hit"], (p) => popupHtml(`${p["parent"]} → ${p["child"]}`, [["Link", String(p["label"] || "no link data")], ["Quality", String(p["quality"])]]));
  useHoverPopup(map, ["topo-hit"], (p) =>
    popupHtml(`${p["from"]} → ${p["to"]}`, [
      ["Link", String(p["type"] || "") || null],
      ["Signal", String(p["signal"] || "") || null],
      ["Ping", String(p["ping"] || "") || null],
      ["Quality", p["quality"] && p["quality"] !== "unknown" ? String(p["quality"]) : null],
    ]),
  );
  useHoverPopup(map, ["topo-dev"], (p) =>
    popupHtml(String(p["name"]), [
      ["IP", String(p["ip"] || "") || null],
      ["Connection", String(p["type"] || "") || null],
      ["On", String(p["on"] || "") || null],
      ["Signal", String(p["signal"] || "") || null],
      ["Ping", String(p["ping"] || "") || null],
      ["Status", p["active"] === false || p["active"] === "false" ? "inactive" : null],
    ]),
  );
  useHoverPopup(map, ["coverage-fill"], (p) =>
    popupHtml(String(p["apName"]), [
      ["Samples", Number(p["n"])],
      ["Median", formatDbm(Number(p["rssiMed"]))],
      ["P10 / P90", p["rssiP10"] !== null && p["rssiP10"] !== undefined ? `${Math.round(Number(p["rssiP10"]))} / ${Math.round(Number(p["rssiP90"]))} dBm` : null],
      ["RTT", p["rttMed"] !== null && p["rttMed"] !== undefined ? formatMs(Number(p["rttMed"])) : null],
      ["Loss", p["lossAvg"] !== null && p["lossAvg"] !== undefined ? formatPct(Number(p["lossAvg"]), 1) : null],
    ]),
  );
  useHoverPopup(map, ["best-fill"], (p) =>
    popupHtml(`Best: ${p["apName"]}`, [
      ["Median", formatDbm(Number(p["rssiMed"]))],
      ["Samples", Number(p["n"])],
      ["Runner-up", String(p["runnerUp"] || "none")],
    ]),
  );

  const markers = useMemo(() => {
    if (!data) return [];
    const units = layers.units
      ? data.nodes.map((n) => {
          const color = unitColor(n.halowMode, n.online);
          const sel = selected?.kind === "unit" && selected.id === n.id;
          return {
            id: `u:${n.id}`,
            lon: n.lon,
            lat: n.lat,
            key: `${color}|${n.fixed}|${n.name}|${sel}`,
            element: () => unitMarkerEl(n.name, color, n.fixed || isTyped(n.source), `${n.name}${n.halowMode ? ` · ${halowModeText(n.halowMode)}` : ""}${n.online ? "" : " · offline"}${n.fixed ? " · fixed position" : ""}`, sel),
            onClick: () => setSelected({ kind: "unit", id: n.id }),
          };
        })
      : [];
    const phones = layers.phones
      ? data.phones.map((p) => ({
          id: `p:${p.id}`,
          lon: p.lon,
          lat: p.lat,
          key: `${p.online}|${p.name}|${p.platform}|${sourceOf(p)}`,
          element: () =>
            p.platform === "openwrt"
              ? routerMarkerEl(p.name, p.online, `${p.name} (router)${p.online ? "" : " · offline"}`, isLive(p))
              : phoneMarkerEl(p.name, p.online, `${p.name} (phone)${p.online ? "" : " · offline"}`),
          onClick: () => setSelected({ kind: "phone", id: p.id }),
        }))
      : [];
    const all = [...units, ...phones];
    const offsets = spreadOffsets(all);
    return all.map((m) => ({ ...m, offset: offsets.get(m.id), key: `${m.key}|${offsets.get(m.id)?.join(",") ?? ""}` }));
  }, [data, layers.units, layers.phones, selected]);
  useMarkers(map, markers);

  // Fit to the data once it is there; afterwards only on request.
  const fitted = useRef(false);
  const cellPolys = useMemo(
    () => [...(layers.coverage ? (covFc?.features ?? []) : []), ...(layers.best ? (bestFc?.features ?? []) : [])].map((f) => f.geometry.coordinates),
    [covFc, bestFc, layers.coverage, layers.best],
  );
  const bounds = useMemo(() => boundsOf([...(data?.nodes ?? []), ...(data?.phones ?? [])], cellPolys), [data, cellPolys]);
  useEffect(() => {
    if (map && bounds && !fitted.current) {
      fitted.current = true;
      fitTo(map, bounds, false);
    }
  }, [map, bounds]);
  // Hexagons are small next to the distances between units: zoom to them when a cell layer gets new cells.
  const cellsKey = cellPolys.length > 0 ? JSON.stringify(boundsOf([], cellPolys)) : "";
  const lastCells = useRef("");
  useEffect(() => {
    if (!map || cellsKey === "" || cellsKey === lastCells.current) return;
    lastCells.current = cellsKey;
    const b = boundsOf([], cellPolys);
    if (b) fitTo(map, b);
  }, [map, cellsKey]);

  const toggle = (k: LayerKey) => setLayers((l) => ({ ...l, [k]: !l[k] }));
  const nothing = !!data && data.nodes.length === 0 && data.phones.length === 0 && !covFc?.features.length && !bestFc?.features.length;

  if (geo.isPending) return <Loading label="Loading positions…" />;
  if (geo.isError) return <ErrorAlert error={geo.error} onRetry={() => void geo.refetch()} />;

  return (
    <Stack gap="sm">
      <Paper withBorder radius="md" p="sm">
        <Stack gap="xs">
          <Group gap="xs" wrap="wrap">
            <Text size="sm" fw={600}>
              Layers
            </Text>
            {(
              [
                ["units", "Units"],
                ["phones", "Phones and routers"],
                ["links", "Links"],
                ["topology", "Topology"],
                ["coverage", "Coverage of an AP"],
                ["best", "Best AP"],
              ] as [LayerKey, string][]
            ).map(([k, label]) => (
              <Chip key={k} size="xs" checked={layers[k]} onChange={() => toggle(k)}>
                {label}
              </Chip>
            ))}
            <Tooltip label="Zoom to everything with a position" withArrow>
              <Button size="compact-xs" variant="default" leftSection={<IconFocus2 size={14} />} onClick={() => map && bounds && fitTo(map, bounds)} disabled={!map || !bounds}>
                Fit
              </Button>
            </Tooltip>
          </Group>
          {(layers.coverage || layers.best) && (
            <Group gap="sm" align="flex-end" wrap="wrap">
              {layers.coverage && (
                <Select label="AP" size="xs" data={apOptions} value={ap} onChange={setAp} searchable allowDeselect={false} w={200} placeholder="Choose an AP" />
              )}
              <Stack gap={2}>
                <Text size="xs" fw={500}>
                  Time window
                </Text>
                <TimeRangePicker value={range} onChange={setRange} presets={["24h", "7d", "30d", "custom"]} />
              </Stack>
              <NumberInput
                label="Cell size (m)"
                size="xs"
                value={cellInput}
                onChange={(v) => setCellInput(typeof v === "number" ? v : Number(v) || 25)}
                min={10}
                max={200}
                step={5}
                allowDecimal={false}
                clampBehavior="blur"
                w={110}
              />
              <NumberInput
                label="Min samples"
                size="xs"
                value={minSamples}
                onChange={(v) => setMinSamples(typeof v === "number" ? v : 3)}
                min={1}
                max={100}
                allowDecimal={false}
                w={100}
              />
              {(coverage.isFetching || best.isFetching) && <Loading />}
            </Group>
          )}
          {layers.coverage && coverage.isError && <ErrorAlert error={coverage.error} />}
          {layers.best && best.isError && <ErrorAlert error={best.error} />}
          {layers.coverage && coverage.data && coverage.data.length === 0 && (
            <Hint>No signal samples for this AP in this window. Samples come from units' links and HaLow scans at known positions.</Hint>
          )}
          {layers.best && best.data && best.data.length === 0 && <Hint>Not enough samples yet to compare APs in this window.</Hint>}
          {layers.topology && topo.isError && <ErrorAlert error={topo.error} onRetry={() => void topo.refetch()} />}
        </Stack>
      </Paper>

      {nothing ? (
        <Paper withBorder radius="md">
          <Empty icon={<IconMapPin size={26} />} title="No positions yet">
            Units need a GPS fix, or set a fixed position on the unit page (Location tab). Phones show up when they share
            their location, routers once their position is set (Configuration → Router).
          </Empty>
        </Paper>
      ) : (
      <Box
        pos="relative"
        style={{
          height: "calc(100vh - 300px)",
          minHeight: 440,
          borderRadius: 8,
          overflow: "hidden",
          border: "1px solid var(--mantine-color-default-border)",
        }}
      >
        <div ref={setContainer} style={{ position: "absolute", inset: 0 }} data-testid="map" />
        {selected && data && (
          <Paper withBorder shadow="sm" p="sm" radius="md" pos="absolute" top={10} left={10} w={250} style={{ zIndex: 2 }}>
            <SelectedPanel map={data} selected={selected} onClose={() => setSelected(null)} />
          </Paper>
        )}
        <Paper withBorder shadow="xs" p={8} radius="md" pos="absolute" bottom={28} left={10} style={{ zIndex: 2, maxHeight: "60%", overflowY: "auto" }}>
          <Stack gap="sm">
            {layers.units && (
              <Legend
                title="Units"
                items={[
                  { color: ROLE_HEX.ap, label: "AP (BASE)", square: true },
                  { color: ROLE_HEX.station, label: "station (remote)", square: true },
                  { color: ROLE_HEX.mesh, label: "mesh", square: true },
                  { color: OFFLINE_HEX, label: "offline", square: true },
                ]}
              />
            )}
            {layers.units && <Hint>◆ fixed or typed position · ● live (own GPS, phone, another unit)</Hint>}
            {layers.links && (
              <Legend
                title="Links"
                items={[
                  { color: QUALITY_HEX.good, label: "good" },
                  { color: QUALITY_HEX.fair, label: "fair" },
                  { color: QUALITY_HEX.poor, label: "poor" },
                  { color: QUALITY_HEX.poor, label: "no reply", dashed: true },
                  { color: QUALITY_HEX.unknown, label: "no data" },
                ]}
              />
            )}
            {layers.topology && (
              <Legend
                title="Topology"
                items={[
                  ...LEGEND_TYPES.map((t) => ({ color: linkColor(t, scheme), label: legendLabel(t) })),
                  { color: NETMAP_COLORS[scheme].muted, label: "no reply", dashed: true },
                ]}
              />
            )}
            {layers.topology && <Hint>● devices around their unit (zoom in)</Hint>}
            {layers.coverage && <Legend title="Median signal (dBm)" items={RSSI_SCALE.map((s) => ({ color: s.color, label: s.label, square: true }))} />}
            {layers.best && bestLegend.length > 0 && <Legend title="Best AP" items={bestLegend} />}
          </Stack>
        </Paper>
      </Box>
      )}
    </Stack>
  );
}
