/* The bar under the pages while the draft has edits: Discard, Save & Apply, and what came of it. */
import { Alert, Button, Group, Paper, Stack, Text } from "@mantine/core";
import { IconAlertTriangle, IconDeviceFloppy } from "@tabler/icons-react";
import { Problems } from "@web/pages/devices/config/shared";
import { PiError } from "./api";
import { Refused, useDraft } from "./draft";

/** The button's name; the editors' texts point to it. */
export const SAVE_LABEL = "Save & Apply";

export function SaveBar() {
  const d = useDraft();
  if (!d.dirty) return null;
  const e = d.saveError;
  const conflict = e instanceof PiError && e.status === 409;
  return (
    <Paper withBorder shadow="md" radius="md" p="sm" style={{ position: "sticky", bottom: "calc(var(--app-shell-footer-offset, 0px) + 8px)", zIndex: 50 }}>
      <Stack gap="sm">
        {e instanceof Refused && <Problems problems={e.problems} />}
        {e && !(e instanceof Refused) && (
          <Alert color={conflict ? "orange" : "red"} variant="light" icon={<IconAlertTriangle size={18} />} title={conflict ? "The settings changed meanwhile" : "Not saved"}>
            <Text size="sm">{conflict ? "Someone, or the management server, changed the Pi's settings since you started." : e.message}</Text>
            {conflict && (
              <Group gap="xs" mt="xs">
                <Button size="xs" color="orange" onClick={d.discard}>
                  Load the new settings
                </Button>
                <Button size="xs" variant="default" onClick={d.keepMine}>
                  Keep mine
                </Button>
              </Group>
            )}
          </Alert>
        )}
        <Group justify="space-between" wrap="wrap" gap="sm">
          <Text size="sm" fw={600}>
            {!d.saving
              ? "Unsaved changes"
              : d.silent
                ? "The Pi does not answer at the moment. If it can't be reached again, it returns to the old settings by itself."
                : "Applying, and checking that the Pi still answers…"}
          </Text>
          <Group gap="xs">
            <Button variant="default" onClick={d.discard} disabled={d.saving}>
              Discard
            </Button>
            <Button leftSection={<IconDeviceFloppy size={16} />} onClick={d.save} loading={d.saving}>
              {SAVE_LABEL}
            </Button>
          </Group>
        </Group>
      </Stack>
    </Paper>
  );
}
