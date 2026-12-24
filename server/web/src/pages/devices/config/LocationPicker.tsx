/*
 * A map to pick a router's position: a click puts the pin there (and so does dragging it). Loaded lazily with
 * MapLibre (RouterEditor).
 */
import { Box } from "@mantine/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { pinMarkerEl, useMapLibre, useMarkers } from "../../../components/map/maplibre";
import { Hint } from "../../../components/common";

export default function LocationPicker({ value, onPick }: { value: { lat: number; lon: number } | null; onPick: (p: { lat: number; lon: number }) => void }) {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const map = useMapLibre(container, value ? { center: [value.lon, value.lat], zoom: 15 } : {});
  const pick = useRef(onPick);
  pick.current = onPick;

  useEffect(() => {
    if (!map) return;
    map.getCanvas().style.cursor = "crosshair";
    const onClick = (e: { lngLat: { lat: number; lng: number } }) =>
      pick.current({ lat: Number(e.lngLat.lat.toFixed(6)), lon: Number(e.lngLat.lng.toFixed(6)) });
    map.on("click", onClick);
    return () => {
      map.off("click", onClick);
    };
  }, [map]);

  const markers = useMemo(
    () =>
      value
        ? [{
            id: "pin", lon: value.lon, lat: value.lat, key: "pin", element: () => pinMarkerEl("The router's position"), draggable: true,
            onDragEnd: (lon: number, lat: number) => pick.current({ lat: Number(lat.toFixed(6)), lon: Number(lon.toFixed(6)) }),
          }]
        : [],
    [value],
  );
  useMarkers(map, markers);

  return (
    <>
      <Box pos="relative" h={340} style={{ borderRadius: 8, overflow: "hidden", border: "1px solid var(--mantine-color-default-border)" }}>
        <div ref={setContainer} style={{ position: "absolute", inset: 0 }} data-testid="router-location-map" />
      </Box>
      <Hint>Click where the router stands, or drag the pin.</Hint>
    </>
  );
}
