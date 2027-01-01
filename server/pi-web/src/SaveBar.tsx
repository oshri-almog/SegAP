/*
 * The bar under the pages while the draft has edits: Discard, Save & Apply, what is about to change, and what came of
 * it.
 */
import { Alert, Button, Group, List, Modal, Paper, Stack, Text } from "@mantine/core";
import { IconAlertTriangle, IconCheck, IconDeviceFloppy } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { useLocation } from "react-router";
import { Problems } from "@web/pages/devices/config/shared";
import { isConflict } from "./api";
import { type Draft, Refused, useDraft } from "./draft";
import { type Change, cutBy } from "./lib/changes";
import { plain } from "./lib/words";
import { usePending, useStatus } from "./status";

/** The button's name; the editors' texts point to it. */
export const SAVE_LABEL = "Save & Apply";

const CUTS = {
  name: "All devices lose the Wi-Fi and have to join again under the new name.",
  all: "All devices lose the Wi-Fi for a few seconds and join again by themselves.",
  network: "Devices in the networks concerned lose the Wi-Fi, for a moment or until they join again.",
} as const;

/** The changes, by what they belong to. */
function ChangeList({ changes }: { changes: readonly Change[] }) {
  const groups = new Map<string, string[]>();
  for (const c of changes) groups.set(c.what, [...(groups.get(c.what) ?? []), c.text]);
  return (
    <Stack gap="xs">
      {[...groups].map(([what, texts]) => (
        <div key={what}>
          <Text size="sm" fw={600}>
            {what}
          </Text>
          <List size="sm" withPadding>
            {texts.map((t, i) => (
              <List.Item key={i}>{t}</List.Item>
            ))}
          </List>
        </div>
      ))}
    </Stack>
  );
}

/** What is about to happen, and the yes to it. */
function ReviewDialog({ d }: { d: Draft }) {
  const stopped = useStatus().data?.state !== "running";
  const review = d.review;
  const cut = review && !stopped ? cutBy(review.changes) : null;
  const country = d.platform?.country && review?.changes.some((c) => c.text.startsWith("Country"));
  return (
    <Modal opened={review !== null} onClose={d.cancel} title="Apply these changes?" size="lg">
      {review && (
        <Stack gap="md">
          {review.changes.length > 0 ? <ChangeList changes={review.changes} /> : <Text size="sm">Nothing you would notice.</Text>}
          {review.warnings.length > 0 && (
            <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="Good to know">
              <Stack gap={4}>
                {review.warnings.map((w, i) => (
                  <Text key={i} size="sm">
                    {w}
                  </Text>
                ))}
              </Stack>
            </Alert>
          )}
          {cut && (
            <Text size="sm" fw={500}>
              {CUTS[cut]}
            </Text>
          )}
          {stopped && (
            <Text size="sm" fw={500}>
              SegAP is stopped now. This also starts it.
            </Text>
          )}
          <Text size="sm" c="dimmed">
            Afterwards the Pi checks for {country ? "two and a half minutes" : "a minute"} that its own connection still works. If not, or if this page can't be reached, the old settings come back
            by themselves.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={d.cancel}>
              Cancel
            </Button>
            <Button onClick={d.apply} data-autofocus>
              Apply
            </Button>
          </Group>
        </Stack>
      )}
    </Modal>
  );
}

/** Two ways on when the Pi's settings are not the ones the edits began with. */
function Overtaken({ d }: { d: Draft }) {
  return (
    <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="The settings changed meanwhile">
      <Text size="sm">
        Someone, or the management server, changed the Pi's settings since you started. Load the new ones and lose your changes, or keep yours, which replaces the other change. You see what changes before it is
        applied.
      </Text>
      <Group gap="xs" mt="xs">
        <Button size="xs" color="orange" onClick={d.discard}>
          Load the new settings
        </Button>
        <Button size="xs" variant="default" onClick={d.keepMine}>
          Keep mine
        </Button>
      </Group>
    </Alert>
  );
}

const SAVED_MS = 8000;

/** The good news, for a while. */
function Saved() {
  const [show, setShow] = useState(true);
  useEffect(() => {
    const t = setTimeout(() => setShow(false), SAVED_MS);
    return () => clearTimeout(t);
  }, []);
  if (!show) return null;
  return (
    <Alert color="teal" variant="light" icon={<IconCheck size={18} />} role="status">
      Saved. The Pi uses the new settings.
    </Alert>
  );
}

export function SaveBar() {
  const d = useDraft();
  const { pathname } = useLocation();
  const pending = usePending();
  const e = d.saveError;
  if (!d.dirty) return d.saved && pathname !== "/start" && !pending ? <Saved /> : null;
  if (d.onTrial) return null;
  const conflict = isConflict(e) || d.overtaken;
  return (
    <Paper withBorder shadow="md" p="sm">
      <Stack gap="sm">
        {e instanceof Refused && <Problems problems={e.problems.map(plain)} />}
        {conflict && <Overtaken d={d} />}
        {e && !conflict && !(e instanceof Refused) && (
          <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="Not saved" role="alert">
            <Text size="sm">{plain(e.message)}</Text>
          </Alert>
        )}
        <Group justify="space-between" wrap="wrap" gap="sm">
          <Text size="sm" fw={600} role="status" style={{ flex: "1 1 200px" }}>
            {!d.saving
              ? pending
                ? "Unsaved changes. They can be applied when the change above is settled."
                : "Unsaved changes"
              : d.silent
                ? "The Pi does not answer at the moment. If it can't be reached again, it returns to the old settings by itself."
                : "Applying, and checking that the Pi still answers…"}
          </Text>
          <Group gap="xs">
            <Button variant="default" onClick={d.discard} disabled={d.saving || d.checking}>
              Discard
            </Button>
            <Button leftSection={<IconDeviceFloppy size={16} />} onClick={d.save} loading={d.saving || d.checking} disabled={pending !== null || conflict}>
              {SAVE_LABEL}
            </Button>
          </Group>
        </Group>
      </Stack>
      <ReviewDialog d={d} />
    </Paper>
  );
}
