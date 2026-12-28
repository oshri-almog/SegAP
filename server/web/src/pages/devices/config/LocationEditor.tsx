/*
 * Where a router stands: its fixed position, typed or picked on a map. The map (MapLibre) is the page's to bring
 * (`picker`): the Raspberry Pi's own page has none and only shows the two fields. Its parts go into the page's Stack.
 */
import { Button, Group, NumberInput, Text } from "@mantine/core";
import { IconMapPin, IconTrash } from "@tabler/icons-react";
import { type ComponentType, Suspense, useState } from "react";
import { Hint, Loading } from "../../../components/basics";
import { formatLatLon } from "../../../lib/format";
import { type EditorProps, SectionLabel, nounOf } from "./shared";

interface Position {
  lat: number;
  lon: number;
}

export function LocationEditor({ config, onChange, readOnly, ownPage, picker: Picker, ...p }: EditorProps & { picker?: ComponentType<{ value: Position | null; onPick: (p: Position) => void }> }) {
  const noun = nounOf(p);
  const loc = config.location && typeof config.location.lat === "number" && typeof config.location.lon === "number" ? config.location : null;
  const [lat, setLat] = useState<number | "">(loc?.lat ?? "");
  const [lon, setLon] = useState<number | "">(loc?.lon ?? "");
  const [picking, setPicking] = useState(false);

  const setLocation = (next: Position | null) => {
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
    <>
      <SectionLabel>Location</SectionLabel>
      <Text size="sm" c="dimmed">
        The {noun} has no GPS: set where it stands. It reports this position, so {ownPage ? "the management server's map shows" : "the map and the Topology show"} it there, and an
        RC32 on its USB without a GPS fix is placed here too.
      </Text>
      <Group gap="sm" align="flex-end" wrap="wrap">
        <NumberInput label="Latitude" value={lat} onChange={(v) => typed(typeof v === "number" ? v : "", lon)} min={-90} max={90} decimalScale={6} w={160} readOnly={readOnly} />
        <NumberInput label="Longitude" value={lon} onChange={(v) => typed(lat, typeof v === "number" ? v : "")} min={-180} max={180} decimalScale={6} w={160} readOnly={readOnly} />
        {!readOnly && (
          <>
            {Picker && (
              <Button variant="default" leftSection={<IconMapPin size={16} />} onClick={() => setPicking((x) => !x)}>
                {picking ? "Close the map" : "Pick on the map"}
              </Button>
            )}
            {loc && (
              <Button variant="subtle" color="red" leftSection={<IconTrash size={16} />} onClick={() => setLocation(null)}>
                No location
              </Button>
            )}
          </>
        )}
      </Group>
      <Hint>{loc ? `Now ${formatLatLon(loc.lat, loc.lon)}.` : `No location: the ${noun} is not on the map.`}</Hint>
      {Picker && picking && (
        <Suspense fallback={<Loading label="Loading the map…" />}>
          <Picker value={loc} onPick={(x) => setLocation(x)} />
        </Suspense>
      )}
    </>
  );
}
