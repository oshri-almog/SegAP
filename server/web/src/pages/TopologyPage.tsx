/*
 * The network as a tree, drawn like HaLowRouter's own network map: internet → phones → HaLow units → devices, top
 * to bottom. Cards show each unit's interfaces, battery, GPS and uptime; edges are coloured by link type (or by
 * quality) and labelled "HaLow · -49/-40 dBm" over "8 ms", dashed when there is no reply. Below the map, the same
 * nodes as a table with a filter on every column. While the page shows one phone, the server watches it (faster
 * telemetry and live ping probes).
 */
import "@xyflow/react/dist/style.css";
import { ActionIcon, Box, Group, Paper, SegmentedControl, Select, Stack, Text, useComputedColorScheme } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { IconChevronDown, IconChevronUp } from "@tabler/icons-react";
import type { Topology } from "@segap/shared";
import { Background, Controls, MiniMap, Panel, ReactFlow, useEdgesState, useNodesState } from "@xyflow/react";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { useDevices, useTopology } from "../api/hooks";
import { useWatch } from "../api/live";
import { Empty, ErrorAlert, Loading, PageHeader } from "../components/common";
import { ALL, SiteFilter } from "../components/filters";
import { qualityCssColor } from "../lib/linkQuality";
import { LEGEND_TYPES, NETMAP_COLORS, type Scheme, legendLabel, linkColor } from "../lib/netmap";
import { type TopoNode, TopoNodeView } from "./topology/cards";
import { type ColorBy, type TopoEdge, TopoEdgeView, buildFlow } from "./topology/flow";
import { TopologyTable } from "./topology/DeviceTable";

const nodeTypes = { topo: TopoNodeView };
const edgeTypes = { topo: TopoEdgeView };

/** Where this browser keeps the choice of link colours. */
const COLOR_BY_KEY = "segap.topology.colorBy";

function readColorBy(): ColorBy {
  try {
    return window.localStorage.getItem(COLOR_BY_KEY) === "quality" ? "quality" : "type";
  } catch {
    return "type";
  }
}

function LegendLine({ label, color, dashed = false, dotted = false }: { label: string; color: string; dashed?: boolean; dotted?: boolean }) {
  return (
    <Group gap={6} wrap="nowrap">
      <Box component="svg" w={24} h={8} style={{ flexShrink: 0 }}>
        <line x1="0" y1="4" x2="24" y2="4" stroke={color} strokeWidth="2.5" strokeDasharray={dotted ? "2 5" : dashed ? "5 4" : undefined} />
      </Box>
      <Text size="xs" style={{ whiteSpace: "nowrap" }}>
        {label}
      </Text>
    </Group>
  );
}

/** The colour choice, and the legend for it (folded away at first on a narrow screen). */
function Legend({ colorBy, onColorBy, scheme, narrow }: { colorBy: ColorBy; onColorBy: (c: ColorBy) => void; scheme: Scheme; narrow: boolean }) {
  const [open, setOpen] = useState(!narrow);
  return (
    <Paper withBorder p={8} radius="md" shadow="xs">
      <Stack gap={4}>
        <Group gap={6} wrap="nowrap">
          <Text size="xs" c="dimmed" style={{ whiteSpace: "nowrap" }}>
            Colour links by
          </Text>
          <SegmentedControl
            size="xs"
            value={colorBy}
            onChange={(v) => onColorBy(v === "quality" ? "quality" : "type")}
            data={[
              { value: "type", label: "Type" },
              { value: "quality", label: "Quality" },
            ]}
            aria-label="Colour links by"
          />
          <ActionIcon size="sm" variant="subtle" color="gray" onClick={() => setOpen((o) => !o)} aria-label={open ? "Hide the legend" : "Show the legend"}>
            {open ? <IconChevronUp size={14} /> : <IconChevronDown size={14} />}
          </ActionIcon>
        </Group>
        {!open ? null : colorBy === "type" ? (
          <>
            <Text size="xs" fw={700}>
              Link type
            </Text>
            {LEGEND_TYPES.map((t) => (
              <LegendLine key={t} label={legendLabel(t)} color={linkColor(t, scheme)} />
            ))}
            <LegendLine label="no reply" color={NETMAP_COLORS[scheme].muted} dashed />
            <LegendLine label="a second way (HaLow beside USB)" color={NETMAP_COLORS[scheme].muted} dotted />
          </>
        ) : (
          <>
            <Text size="xs" fw={700}>
              Link quality
            </Text>
            <LegendLine label="good: ≥ -65 dBm, < 20 ms" color={qualityCssColor("good")} />
            <LegendLine label="fair: ≥ -75 dBm, < 100 ms" color={qualityCssColor("fair")} />
            <LegendLine label="poor: weaker, slower or loss" color={qualityCssColor("poor")} />
            <LegendLine label="no reply" color={qualityCssColor("poor")} dashed />
            <LegendLine label="no link data" color={qualityCssColor("unknown")} />
          </>
        )}
        {open && (
          <Text size="10px" c="dimmed">
            Signal: at the unit / at its AP · ping
          </Text>
        )}
      </Stack>
    </Paper>
  );
}

const MINIMAP_KIND: Record<string, keyof typeof NETMAP_COLORS.light> = { phone: "accent", unit: "halow", device: "wifi", internet: "muted" };

/** The map itself; mounted with the first data so the initial fit sees every node. */
function FlowView({ flow, scheme, colorBy, onColorBy }: { flow: { nodes: TopoNode[]; edges: TopoEdge[] }; scheme: Scheme; colorBy: ColorBy; onColorBy: (c: ColorBy) => void }) {
  const navigate = useNavigate();
  // a phone's screen: the legend folds away and the minimap is left out
  // read at once (not in an effect): the legend's first state follows it
  const narrow = useMediaQuery("(max-width: 36em)", undefined, { getInitialValueInEffect: false }) ?? false;
  const [nodes, setNodes, onNodesChange] = useNodesState<TopoNode>(flow.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState<TopoEdge>(flow.edges);
  // New data on every refresh: keep the places the user dragged nodes to.
  useEffect(() => {
    setNodes((prev) => {
      const moved = new Map(prev.map((n) => [n.id, n.position]));
      return flow.nodes.map((n) => ({ ...n, position: moved.get(n.id) ?? n.position }));
    });
    setEdges(flow.edges);
  }, [flow, setNodes, setEdges]);

  return (
    <div className="segap-flow">
      <ReactFlow<TopoNode, TopoEdge>
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        fitView
        fitViewOptions={{ padding: 0.12 }}
        minZoom={0.15}
        maxZoom={2}
        nodesConnectable={false}
        elementsSelectable
        forceColorMode={scheme}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_e, n) => {
          const node = n.data.node;
          if (!node.refId) return;
          if (node.kind === "phone") navigate(`/devices/${node.refId}`);
          else if (node.kind === "unit") navigate(`/nodes/${node.refId}`);
        }}
      >
        <Background gap={22} />
        <Controls showInteractive={false} />
        {!narrow && (
          <MiniMap
            pannable
            zoomable
            nodeStrokeWidth={2}
            nodeColor={(n) => NETMAP_COLORS[scheme][MINIMAP_KIND[(n as TopoNode).data.node.kind] ?? "muted"]}
            style={{ width: 150, height: 100 }}
          />
        )}
        <Panel position="top-left">
          <Legend colorBy={colorBy} onColorBy={onColorBy} scheme={scheme} narrow={narrow} />
        </Panel>
      </ReactFlow>
    </div>
  );
}

/** The most phones the page asks the server to watch (the server's limit). */
export const MAX_WATCHED = 16;

/**
 * The phones the server watches while the page is open, so their boards measure signal and ping: the chosen
 * phone, else every online phone shown (sorted, at most MAX_WATCHED).
 */
export function watchedPhones(deviceId: string | null, topo: Topology | undefined): string[] {
  if (deviceId) return [deviceId];
  const ids = (topo?.nodes ?? []).filter((n) => n.kind === "phone" && n.refId && n.online !== false).map((n) => n.refId!);
  return [...new Set(ids)].sort().slice(0, MAX_WATCHED);
}

export default function TopologyPage() {
  const [site, setSite] = useState(ALL);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [colorBy, setColorByState] = useState<ColorBy>(readColorBy);
  const devices = useDevices();
  const params = deviceId ? { deviceId } : site !== ALL ? { siteId: site } : {};
  const topo = useTopology(params);
  const scheme = useComputedColorScheme("light");
  const flow = useMemo(() => (topo.data ? buildFlow(topo.data, { colorBy, scheme }) : null), [topo.data, colorBy, scheme]);
  const watched = watchedPhones(deviceId, topo.data);
  useWatch(watched.length ? { deviceIds: watched } : null);

  const setColorBy = (c: ColorBy) => {
    setColorByState(c);
    try {
      window.localStorage.setItem(COLOR_BY_KEY, c);
    } catch {
      // storage blocked: the choice lasts until the page is reloaded
    }
  };

  return (
    <>
      <PageHeader
        title="Topology"
        subtitle="Phones and routers, the HaLow units behind them and their devices. Click a phone, router or unit to open it."
        actions={
          <Group gap="sm">
            <SiteFilter
              value={site}
              onChange={(v) => {
                setSite(v);
                setDeviceId(null);
              }}
              withNone={false}
            />
            <Select
              placeholder="All phones and routers"
              aria-label="Phone or router"
              clearable
              searchable
              value={deviceId}
              onChange={setDeviceId}
              data={(devices.data ?? []).map((d) => ({ value: d.id, label: d.name }))}
              w={{ base: "100%", xs: 200 }}
            />
          </Group>
        }
      />
      {topo.isPending ? (
        <Loading label="Loading the network…" />
      ) : topo.isError ? (
        <ErrorAlert error={topo.error} onRetry={() => void topo.refetch()} />
      ) : !flow || !topo.data || flow.nodes.length === 0 ? (
        <Paper withBorder radius="md">
          <Empty title="Nothing to show yet">
            The map fills in when enrolled phones and routers report their RC32 boards and the HaLow units behind them.
          </Empty>
        </Paper>
      ) : (
        <Stack gap="md">
          <FlowView key={JSON.stringify(params)} flow={flow} scheme={scheme} colorBy={colorBy} onColorBy={setColorBy} />
          <Text size="xs" c="dimmed">
            {watched.length > 0
              ? "Signal and ping refresh every few seconds while this page is open."
              : "Signal and ping refresh every few seconds while a phone or router shown here is online."}
          </Text>
          <TopologyTable topo={topo.data} />
        </Stack>
      )}
    </>
  );
}
