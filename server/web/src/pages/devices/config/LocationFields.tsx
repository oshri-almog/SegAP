/* A router's typed place (`location`): typed, picked on the map, or none. */
import { Button, Group, NumberInput, Stack } from "@mantine/core";
import { IconMapPin, IconTrash } from "@tabler/icons-react";
import { lazy, Suspense, useState } from "react";
import { Hint, Loading } from "../../../components/common";
import { formatLatLon } from "../../../lib/format";
import type { EditorProps } from "./shared";

// MapLibre loads only when the picker opens.
const LocationPicker = lazy(() => import("./LocationPicker"));

export function LocationFields({ config, onChange, readOnly, none }: EditorProps & { /** What it means that no place is set. */ none: string }) {
  const loc = config.location && typeof config.location.lat === "number" && typeof config.location.lon === "number" ? config.location : null;
  const [lat, setLat] = useState<number | "">(loc?.lat ?? "");
  const [lon, setLon] = useState<number | "">(loc?.lon ?? "");
  const [picking, setPicking] = useState(false);

  const setLocation = (next: { lat: number; lon: number } | null) => {
    setLat(next?.lat ?? "");
    setLon(next?.lon ?? "");
    onChange({ ...config, location: next });
  };
  const typed = (la: number | "", lo: number | "") => {
    setLat(la);
    setLon(lo);
    if (la !== "" && lo !== "" && la >= -90 && la <= 90 && lo >= -180 && lo <= 180) onChange({ ...config, location: { lat: la, lon: lo } });
  };
  return (
    <Stack gap="md">
      <Group gap="sm" align="flex-end" wrap="wrap">
        <NumberInput label="Latitude" value={lat} onChange={(v) => typed(typeof v === "number" ? v : "", lon)} min={-90} max={90} decimalScale={6} w={160} readOnly={readOnly} />
        <NumberInput label="Longitude" value={lon} onChange={(v) => typed(lat, typeof v === "number" ? v : "")} min={-180} max={180} decimalScale={6} w={160} readOnly={readOnly} />
        {!readOnly && (
          <>
            <Button variant="default" leftSection={<IconMapPin size={16} />} onClick={() => setPicking((p) => !p)}>
              {picking ? "Close the map" : "Pick on the map"}
            </Button>
            {loc && (
              <Button variant="subtle" color="red" leftSection={<IconTrash size={16} />} onClick={() => setLocation(null)}>
                No location
              </Button>
            )}
          </>
        )}
      </Group>
      <Hint>{loc ? `Now ${formatLatLon(loc.lat, loc.lon)}.` : none}</Hint>
      {picking && (
        <Suspense fallback={<Loading label="Loading the map…" />}>
          <LocationPicker value={loc} onPick={(p) => setLocation(p)} />
        </Suspense>
      )}
    </Stack>
  );
}
