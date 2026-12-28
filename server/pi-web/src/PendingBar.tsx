/*
 * A change of the settings that can still be undone, on every page: before it is kept, the time until it goes back, with
 * Keep and Roll back; afterwards, the Pi's check of its own connection.
 */
import { Alert, Button, Group, Text } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconClock, IconShieldCheck } from "@tabler/icons-react";
import { useMutation } from "@tanstack/react-query";
import { post, rpc } from "./api";
import { useDraft } from "./draft";
import { plain } from "./lib/words";
import { usePending, useRefresh, useStatus } from "./status";

export function PendingBar() {
  const pending = usePending();
  const { saving } = useDraft();
  const status = useStatus().data;
  const refresh = useRefresh();
  const keep = useMutation({ mutationFn: (id: string) => post("/api/keep", { id }, 20_000), onSettled: refresh });
  const back = useMutation({ mutationFn: () => rpc("rollback", {}, 60_000), onSettled: refresh });
  // while this page applies a change, the bar with the button says what happens
  if (!pending || (saving && !pending.confirmed)) return null;
  const error = keep.error ?? back.error;
  const refused = error && (
    <Text size="sm" c="red" mt="xs" role="alert">
      {plain(error.message)}
    </Text>
  );
  const rollback = (
    <Button variant="default" onClick={() => back.mutate()} loading={back.isPending} disabled={keep.isPending}>
      Roll back now
    </Button>
  );

  if (pending.confirmed) {
    const ask = () =>
      modals.openConfirmModal({
        title: "Go back to the old settings?",
        children: <Text size="sm">The last change is undone. The Wi-Fi can stop for a few seconds.</Text>,
        labels: { confirm: "Go back", cancel: "Cancel" },
        onConfirm: () => back.mutate(),
      });
    return (
      <Alert color="blue" variant="light" icon={<IconShieldCheck size={18} />} role="group" aria-label="Connection check">
        <Group justify="space-between" gap="sm">
          <Text size="sm" style={{ flex: "1 1 220px" }}>
            <b>Checking the Pi's connection: {pending.secondsLeft} s.</b> The new settings are in use. If the Pi loses its own connection now, the old ones come back.
          </Text>
          <Button variant="subtle" onClick={ask} loading={back.isPending}>
            Go back
          </Button>
        </Group>
        {refused}
      </Alert>
    );
  }
  return (
    <Alert color="orange" variant="light" icon={<IconClock size={18} />} role="group" aria-label="New settings" title="New settings are being tried">
      {status?.error && (
        <Text size="sm" mb="xs">
          Something is wrong with them: {plain(status.error)}
        </Text>
      )}
      <Group justify="space-between" gap="sm">
        <Text size="sm" fw={600} role="timer" style={{ fontVariantNumeric: "tabular-nums", flex: "1 1 220px" }}>
          The old settings come back in {pending.secondsLeft} s, unless you keep the new ones.
        </Text>
        <Group gap="xs">
          {rollback}
          <Button onClick={() => keep.mutate(pending.id)} loading={keep.isPending} disabled={back.isPending}>
            Keep
          </Button>
        </Group>
      </Group>
      {refused}
    </Alert>
  );
}
