/*
 * A unit's location: a small map with its position, its track (coloured by signal, with a time slider), and the
 * fixed position, set by typing or by clicking on the map (operators). Loaded lazily (MapLibre).
 */
import { Anchor, Badge, Box, Button, Grid, Group, NumberInput, Paper, Slider, Stack, Text, Tooltip } from "@mantine/core";
import { IconClick, IconFocus2, IconMapPin } from "@tabler/icons-react";
import type { NodeSummary, PositionSource } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { useGeoMap, useNodes, useTrack } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { ErrorAlert, Hint, KeyValue, RelativeTime, SectionCard } from "../../components/common";
import { TimeRangePicker } from "../../components/TimeRangePicker";
import {
  type LayerGroup,
  cursorMarkerEl,
  fitTo,
  pinMarkerEl,
  unitMarkerEl,
  useHoverPopup,
  useLayers,
  useMapLibre,
  useMarkers,
  useSourceData,
} from "../../components/map/maplibre";
import { DASH, formatDateTime, formatDbm, formatLatLon, formatMs, formatPct, osmLink } from "../../lib/format";
import { RSSI_SCALE, boundsOf, popupHtml, rssiColor, trackMaxGapMs, trackPoints, trackSegments, trackSignal, unitColor } from "../../lib/geo";
import { isNoReply } from "../../lib/linkQuality";
import { type TimeRange, resolveRange } from "../../lib/timeRange";

const LAYERS: LayerGroup[] = [
  {
    source: "track",
    layers: [{ id: "track-line", type: "line", source: "track", paint: { "line-color": ["get", "color"], "line-width": 4 }, layout: { "line-cap": "round" } }],
  },
  {
    source: "track-points",
    layers: [
      {
        id: "track-dots",
        type: "circle",
        source: "track-points",
        paint: { "circle-radius": 4, "circle-color": ["get", "color"], "circle-stroke-color": "#ffffff", "circle-stroke-width": 1 },
      },
    ],
  },
];

const SOURCE_TEXT: Record<PositionSource, string> = {
  gps: "the unit's GPS", phone: "the phone it is on", fixed: "its fixed position", "host-fixed": "the typed place of the device it is on",
  shared: "what another unit or device says",
};

export default function NodeLocation({ node }: { node: NodeSummary }) {
  const { isOperator } = useRole();
  const qc = useQueryClient();
  const nodes = useNodes();
  const geo = useGeoMap();
  const [range, setRange] = useState<TimeRange>({ preset: "24h" });
  const minute = Math.floor(Date.now() / 60_000);
  const win = useMemo(() => resolveRange(range, minute * 60_000), [range, minute]);
  const track = useTrack(node.id, win.from, win.to);
  const points = useMemo(() => track.data?.points ?? [], [track.data]);
  // the line breaks only at a gap longer than the time between two reports (3 telemetry intervals, at least 15 min)
  const maxGapMs = trackMaxGapMs(track.data?.telemetryIntervalS);
  const [idx, setIdx] = useState<number | null>(null);
  const cur = idx !== null ? points[Math.min(idx, points.length - 1)] : undefined;
  const apName = (id: string | null) => (id ? (nodes.data?.find((n) => n.id === id)?.name ?? id) : DASH);

  // Fixed position: the form fields, and picking on the map.
  const [lat, setLat] = useState<number | "">(node.fixedPosition?.lat ?? "");
  const [lon, setLon] = useState<number | "">(node.fixedPosition?.lon ?? "");
  const [picking, setPicking] = useState(false);
  const valid = lat !== "" && lon !== "" && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
  const changed = valid && (node.fixedPosition?.lat !== lat || node.fixedPosition?.lon !== lon);
  const save = useMutation({
    mutationFn: (fixedPosition: { lat: number; lon: number } | null) => api.patch(`/nodes/${seg(node.id)}`, { fixedPosition }),
    onSuccess: (_r, v) => {
      notifySuccess(v ? "Fixed position saved." : "Fixed position cleared.");
      setPicking(false);
      void qc.invalidateQueries({ queryKey: ["nodes"] });
      void qc.invalidateQueries({ queryKey: ["geo"] });
    },
  });

  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const map = useMapLibre(container);
  useLayers(map, LAYERS);
  const segs = useMemo(() => trackSegments(points, maxGapMs), [points, maxGapMs]);
  const dots = useMemo(() => trackPoints(points), [points]);
  useSourceData(map, "track", segs);
  useSourceData(map, "track-points", dots);
  useHoverPopup(map, ["track-dots"], (p) => {
    const pt = points[Number(p["i"])];
    if (!pt) return "";
    return popupHtml(formatDateTime(pt.t), [
      ["Signal remote/AP", `${formatDbm(pt.upRssi)} / ${formatDbm(pt.apRssi)}`],
      ["Ping", isNoReply(pt.loss) ? "no reply" : pt.rttMs !== null ? `${formatMs(pt.rttMs)}${pt.loss ? ` · ${formatPct(pt.loss)} loss` : ""}` : null],
      ["AP", apName(pt.apId)],
    ]);
  });

  // Clicking a track dot moves the slider there; in picking mode a click sets the fixed position.
  const pickingRef = useRef(picking);
  pickingRef.current = picking;
  useEffect(() => {
    if (!map) return;
    const onDot = (e: { features?: { properties?: Record<string, unknown> }[] }) => {
      if (pickingRef.current) return;
      const i = Number(e.features?.[0]?.properties?.["i"]);
      if (Number.isFinite(i)) setIdx(i);
    };
    const onClick = (e: { lngLat: { lat: number; lng: number } }) => {
      if (!pickingRef.current) return;
      setLat(Number(e.lngLat.lat.toFixed(6)));
      setLon(Number(e.lngLat.lng.toFixed(6)));
    };
    map.on("click", "track-dots", onDot);
    map.on("click", onClick);
    return () => {
      map.off("click", "track-dots", onDot);
      map.off("click", onClick);
    };
  }, [map]);
  useEffect(() => {
    if (map) map.getCanvas().style.cursor = picking ? "crosshair" : "";
  }, [map, picking]);

  const pos = node.position;
  const markers = useMemo(() => {
    const out = [];
    if (pos) {
      const color = unitColor(node.halowMode, node.online);
      out.push({
        id: "unit",
        lon: pos.lon,
        lat: pos.lat,
        key: `${color}|${pos.source}`,
        element: () => unitMarkerEl(node.name, color, pos.source === "fixed", `${node.name}: from ${SOURCE_TEXT[pos.source]}`),
      });
    }
    if (valid && (changed || picking)) {
      out.push({
        id: "pick",
        lon: lon as number,
        lat: lat as number,
        key: "pin",
        element: () => pinMarkerEl("New fixed position (drag to adjust)"),
        draggable: isOperator,
        onDragEnd: (lng: number, la: number) => {
          setLat(Number(la.toFixed(6)));
          setLon(Number(lng.toFixed(6)));
        },
      });
    }
    if (cur) out.push({ id: "cursor", lon: cur.lon, lat: cur.lat, key: "cursor", element: cursorMarkerEl });
    return out;
  }, [pos, node.name, node.halowMode, node.online, valid, changed, picking, lat, lon, cur, isOperator]);
  useMarkers(map, markers);

  // Fit: the track and the unit; without either, every positioned unit (to pick a place nearby).
  const bounds = useMemo(() => {
    const own = [...points, ...(pos ? [pos] : []), ...(node.fixedPosition ? [node.fixedPosition] : [])];
    return boundsOf(own.length > 0 ? own : [...(geo.data?.nodes ?? []), ...(geo.data?.phones ?? [])]);
  }, [points, pos, node.fixedPosition, geo.data]);
  const fittedFor = useRef<string>("");
  useEffect(() => {
    if (!map || !bounds) return;
    const key = JSON.stringify(bounds);
    // The first time at once; later only when a new track arrives (another window), not while sliding.
    if (fittedFor.current === "" || (points.length > 0 && fittedFor.current !== key && idx === null)) {
      const animate = fittedFor.current !== "";
      fittedFor.current = key;
      fitTo(map, bounds, animate);
    }
  }, [map, bounds, points.length, idx]);

  return (
    <Grid gap="md">
      <Grid.Col span={{ base: 12, lg: 8 }}>
        <Stack gap="sm">
          <Group justify="space-between" wrap="wrap">
            <TimeRangePicker
              value={range}
              onChange={(r) => {
                setRange(r);
                setIdx(null);
              }}
              presets={["1h", "24h", "7d", "custom"]}
            />
            <Group gap="xs">
              <Text size="xs" c="dimmed">
                {track.isFetching ? "Loading the track…" : `${points.length} point${points.length === 1 ? "" : "s"}`}
              </Text>
              <Button size="compact-xs" variant="default" leftSection={<IconFocus2 size={14} />} onClick={() => map && bounds && fitTo(map, bounds)} disabled={!map || !bounds}>
                Fit
              </Button>
            </Group>
          </Group>
          {track.isError && <ErrorAlert error={track.error} />}
          <Box pos="relative" h={440} style={{ borderRadius: 8, overflow: "hidden", border: "1px solid var(--mantine-color-default-border)" }}>
            <div ref={setContainer} style={{ position: "absolute", inset: 0 }} data-testid="node-map" />
            {picking && (
              <Badge pos="absolute" top={10} left={10} size="lg" color="orange" style={{ zIndex: 2 }} leftSection={<IconClick size={14} />}>
                Click on the map to place the unit
              </Badge>
            )}
            <Paper withBorder shadow="xs" p={6} radius="md" pos="absolute" bottom={28} left={10} style={{ zIndex: 2 }}>
              <Group gap={4} wrap="nowrap">
                {RSSI_SCALE.slice()
                  .reverse()
                  .map((s) => (
                    <Tooltip key={s.label} label={`${s.label} dBm`} withArrow>
                      <Box w={16} h={10} style={{ background: s.color, borderRadius: 2 }} />
                    </Tooltip>
                  ))}
                <Text size="10px" c="dimmed" ml={4}>
                  weak → strong signal
                </Text>
              </Group>
            </Paper>
          </Box>
          {points.length > 0 ? (
            <Stack gap={4}>
              <Slider
                min={0}
                max={Math.max(0, points.length - 1)}
                value={idx ?? points.length - 1}
                onChange={setIdx}
                label={(v) => {
                  const p = points[v];
                  return p ? new Date(p.t).toLocaleTimeString() : "";
                }}
                color={cur ? undefined : "gray"}
              />
              <Hint>Slide through the track, or click a point on it. The line's colour is the signal at each point.</Hint>
            </Stack>
          ) : (
            !track.isPending && <Hint>No track in this window: the unit had no position samples (no GPS fix, or not moving with a phone).</Hint>
          )}
        </Stack>
      </Grid.Col>
      <Grid.Col span={{ base: 12, lg: 4 }}>
        <Stack gap="md">
          {cur && (
            <SectionCard title="At this point">
              <KeyValue
                labelWidth={110}
                items={[
                  ["Time", formatDateTime(cur.t)],
                  ["Position", formatLatLon(cur.lat, cur.lon)],
                  [
                    "Signal",
                    <Text key="s" size="sm" fw={600} c={trackSignal(cur) === null ? "dimmed" : undefined} style={{ color: trackSignal(cur) !== null ? rssiColor(trackSignal(cur)) : undefined }}>
                      {formatDbm(cur.upRssi)} / {formatDbm(cur.apRssi)}
                    </Text>,
                  ],
                  ["Ping", isNoReply(cur.loss) ? "no reply" : `${formatMs(cur.rttMs)}${cur.loss ? ` · ${formatPct(cur.loss)} loss` : ""}`],
                  ["AP", apName(cur.apId)],
                ]}
              />
            </SectionCard>
          )}
          <SectionCard title="Position">
            <KeyValue
              labelWidth={90}
              items={[
                [
                  "Now",
                  pos ? (
                    <Anchor key="p" href={osmLink(pos.lat, pos.lon)} target="_blank" rel="noopener noreferrer" size="sm">
                      {formatLatLon(pos.lat, pos.lon)}
                    </Anchor>
                  ) : (
                    <Text key="p" size="sm" c="dimmed">unknown</Text>
                  ),
                ],
                pos ? ["From", SOURCE_TEXT[pos.source]] : null,
                pos ? ["As of", <RelativeTime key="a" value={pos.at} />] : null,
              ]}
            />
          </SectionCard>
          <SectionCard title="Fixed position">
            <Stack gap="xs">
              <Hint>For units that don't move (APs on masts): used when the unit has no GPS fix and isn't on a phone.</Hint>
              <Group gap="xs" grow>
                <NumberInput label="Latitude" value={lat} onChange={(v) => setLat(typeof v === "number" ? v : v === "" ? "" : Number(v))} min={-90} max={90} decimalScale={6} readOnly={!isOperator} hideControls />
                <NumberInput label="Longitude" value={lon} onChange={(v) => setLon(typeof v === "number" ? v : v === "" ? "" : Number(v))} min={-180} max={180} decimalScale={6} readOnly={!isOperator} hideControls />
              </Group>
              {isOperator && (
                <Group gap="xs">
                  <Button size="xs" variant={picking ? "filled" : "default"} color={picking ? "orange" : undefined} leftSection={<IconMapPin size={14} />} onClick={() => setPicking((p) => !p)}>
                    {picking ? "Picking on the map…" : "Pick on the map"}
                  </Button>
                  <Button size="xs" disabled={!changed} loading={save.isPending} onClick={() => valid && save.mutate({ lat, lon })}>
                    Save
                  </Button>
                  {node.fixedPosition && (
                    <Button
                      size="xs"
                      variant="subtle"
                      color="red"
                      onClick={() => {
                        setLat("");
                        setLon("");
                        save.mutate(null);
                      }}
                    >
                      Clear
                    </Button>
                  )}
                  {changed && (
                    <Button
                      size="xs"
                      variant="subtle"
                      onClick={() => {
                        setLat(node.fixedPosition?.lat ?? "");
                        setLon(node.fixedPosition?.lon ?? "");
                        setPicking(false);
                      }}
                    >
                      Undo
                    </Button>
                  )}
                </Group>
              )}
            </Stack>
          </SectionCard>
        </Stack>
      </Grid.Col>
    </Grid>
  );
}
