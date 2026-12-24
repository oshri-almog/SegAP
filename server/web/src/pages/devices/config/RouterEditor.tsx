/*
 * A router's own settings (P5): where it stands (its fixed position, sent as its location: the map shows it there)
 * and the SD card or USB drive that holds SegAP's storage (the Tailscale binary and the per-network nodes' state).
 * The bands, 5 GHz channel and width are in the hotspot profiles; each network's uplink in its editor.
 */
import { Button, Group, NumberInput, Stack, Text, TextInput } from "@mantine/core";
import { IconMapPin, IconTrash } from "@tabler/icons-react";
import { lazy, Suspense, useState } from "react";
import { Hint, Loading } from "../../../components/common";
import { formatLatLon } from "../../../lib/format";
import { storageProblem } from "../../../lib/phoneConfig";
import { type EditorProps, SectionLabel } from "./shared";

// MapLibre loads only when the picker opens.
const LocationPicker = lazy(() => import("./LocationPicker"));

export function RouterEditor({ config, onChange, readOnly }: EditorProps) {
  const loc = config.location && typeof config.location.lat === "number" && typeof config.location.lon === "number" ? config.location : null;
  const [lat, setLat] = useState<number | "">(loc?.lat ?? "");
  const [lon, setLon] = useState<number | "">(loc?.lon ?? "");
  const [picking, setPicking] = useState(false);
  const storage = typeof config.tailscaleStorage === "string" ? config.tailscaleStorage : "";
  const storageError = storageProblem(config["tailscaleStorage"]);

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
      <SectionLabel>Location</SectionLabel>
      <Text size="sm" c="dimmed">
        The router has no GPS: set where it stands. It reports this position, so the map and the Topology show it there, and an
        RC32 on its USB without a GPS fix is placed here too.
      </Text>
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
      <Hint>{loc ? `Now ${formatLatLon(loc.lat, loc.lon)}.` : "No location: the router is not on the map."}</Hint>
      {picking && (
        <Suspense fallback={<Loading label="Loading the map…" />}>
          <LocationPicker value={loc} onPick={(p) => setLocation(p)} />
        </Suspense>
      )}

      <SectionLabel>Storage</SectionLabel>
      <TextInput
        label="SegAP storage (SD card or USB drive)"
        description="The mounted card or drive that holds SegAP's folder: the Tailscale binary and the state of each network's Tailscale node. Empty: SegAP finds it under /mnt by itself."
        placeholder="/mnt/sda1"
        value={storage}
        onChange={(e) => {
          const v = e.currentTarget.value;
          const next = { ...config };
          if (v.trim() === "") delete next.tailscaleStorage;
          else next.tailscaleStorage = v;
          onChange(next);
        }}
        error={storageError}
        readOnly={readOnly}
        maw={480}
      />
      <Hint>Without a card or drive, the nodes' state is kept in the router's own flash, which is small.</Hint>
    </Stack>
  );
}
