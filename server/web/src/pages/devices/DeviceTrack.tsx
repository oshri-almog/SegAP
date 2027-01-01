/* Where an ESP32 device was, from its reports' positions (GET /devices/:id/track). Loaded lazily (MapLibre). */
import { Box, SegmentedControl, Stack } from "@mantine/core";
import type { DeviceTrackPoint } from "@segap/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { api, seg } from "../../api/client";
import { ErrorAlert, Hint } from "../../components/common";
import { type LayerGroup, fitTo, useLayers, useMapLibre, useSourceData } from "../../components/map/maplibre";
import { formatDateTime } from "../../lib/format";
import { boundsOf, trackPoints, trackSegments } from "../../lib/geo";

const LAYERS: LayerGroup[] = [
  { source: "way", layers: [{ id: "way-line", type: "line", source: "way", paint: { "line-color": "#228be6", "line-width": 4 }, layout: { "line-cap": "round" } }] },
  { source: "way-points", layers: [{ id: "way-dots", type: "circle", source: "way-points", paint: { "circle-radius": 4, "circle-color": "#228be6", "circle-stroke-color": "#ffffff", "circle-stroke-width": 1 } }] },
];
const HOUR = 3600_000;

export default function DeviceTrack({ deviceId }: { deviceId: string }) {
  const [hours, setHours] = useState("24");
  const q = useQuery({
    queryKey: ["devices", "track", deviceId, hours],
    queryFn: () => api.get<{ points: DeviceTrackPoint[] }>(`/devices/${seg(deviceId)}/track`, { from: new Date(Date.now() - Number(hours) * HOUR).toISOString() }),
    staleTime: 60_000, meta: { silent: true },
  });
  // the unit's track code: without signal values the line has one colour
  const points = useMemo(() => (q.data?.points ?? []).map((p) => ({ ...p, upRssi: null, apRssi: null, rttMs: null, loss: null, apId: null })), [q.data]);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const map = useMapLibre(container);
  useLayers(map, LAYERS);
  useSourceData(map, "way", useMemo(() => trackSegments(points, HOUR), [points]));
  useSourceData(map, "way-points", useMemo(() => trackPoints(points), [points]));
  useEffect(() => {
    const b = boundsOf(points);
    if (map && b) fitTo(map, b, false);
  }, [map, points]);
  const [first, last] = [points[0], points[points.length - 1]];
  return (
    <Stack gap="xs" mt="sm">
      <SegmentedControl size="xs" w="fit-content" aria-label="Time" value={hours} onChange={setHours} data={[{ value: "24", label: "24 hours" }, { value: "168", label: "7 days" }, { value: "720", label: "30 days" }]} />
      {q.error && <ErrorAlert error={q.error} />}
      <Box pos="relative" h={320} style={{ borderRadius: 8, overflow: "hidden", border: "1px solid var(--mantine-color-default-border)" }}>
        <div ref={setContainer} style={{ position: "absolute", inset: 0 }} data-testid="device-track-map" />
      </Box>
      <Hint>{first && last ? `${points.length} positions from ${formatDateTime(first.t)} to ${formatDateTime(last.t)}.` : q.isPending ? "Loading…" : "No position was reported in this time."}</Hint>
    </Stack>
  );
}
