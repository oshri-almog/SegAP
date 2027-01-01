/*
 * A router's own settings (P5): where it stands (its fixed position, sent as its location: the map shows it there)
 * and the SD card or USB drive that holds SegAP's storage (the Tailscale binary and the per-network nodes' state).
 * The bands, 5 GHz channel and width are in the hotspot profiles; each network's uplink in its editor.
 */
import { Stack, TextInput } from "@mantine/core";
import { lazy } from "react";
import { Hint } from "../../../components/basics";
import { storageProblem } from "../../../lib/phoneConfig";
import { LocationEditor } from "./LocationEditor";
import { type EditorProps, SectionLabel } from "./shared";

// MapLibre loads only when the picker opens.
const LocationPicker = lazy(() => import("./LocationPicker"));

export function RouterEditor(props: EditorProps) {
  const { config, onChange, readOnly } = props;
  const storage = typeof config.tailscaleStorage === "string" ? config.tailscaleStorage : "";
  const storageError = storageProblem(config["tailscaleStorage"]);

  return (
    <Stack gap="md">
      <LocationEditor {...props} picker={LocationPicker} />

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
