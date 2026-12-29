/*
 * The password of one network, and the QR code with which a phone joins it. The password is asked from the Pi when the
 * dialog opens and forgotten when it closes; it goes nowhere else (no cache, no storage).
 */
import { CopyButton, Button, Group, Loader, Modal, Paper, QRCode, Stack, Text } from "@mantine/core";
import { IconCheck, IconCopy } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { errorText, rpc } from "../api";
import { useDraft } from "../draft";
import { joinCode } from "../lib/networks";
import { useSession } from "../session";
import { useStatus } from "../status";
import { Failed } from "./parts";

function Secret({ id }: { id: string }) {
  const stored = useDraft().stored;
  const status = useStatus().data;
  const [password, setPassword] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let open = true;
    rpc<{ secret: string }>("secret_get", { kind: "network", id }, 15_000).then(
      (r) => open && setPassword(r.secret),
      (e: unknown) => open && setError(errorText(e)),
    );
    return () => {
      open = false;
    };
  }, [id]);
  if (error) return <Failed title="The password can't be shown" error={error} />;
  if (password === null || !stored) return <Loader size="sm" aria-label="Loading" />;
  const off = stored.groups.find((g) => g.id === id)?.enabled === false;
  const why = off ? "This network is switched off." : status?.suspended?.[id] ? "This network is paused." : status && status.state !== "running" ? "SegAP is stopped." : null;
  return (
    <Stack gap="md" align="center">
      {why && (
        <Text size="sm" c="orange" fw={600}>
          {why} Until that changes nobody can join it.
        </Text>
      )}
      <Text size="sm">Point the phone's camera at the code. It then offers to join.</Text>
      <Paper bg="white" p="xs" withBorder>
        <QRCode value={joinCode(stored.ssid, password, stored.hidden)} size={220} color="#000" role="img" aria-label="Code for joining the Wi-Fi" />
      </Paper>
      <Stack gap={2} align="center">
        <Text size="xs" c="dimmed">
          Wi-Fi name
        </Text>
        <Text fw={600} ta="center">
          {stored.ssid}
        </Text>
        <Text size="xs" c="dimmed" mt="xs">
          Password
        </Text>
        <Text ff="monospace" fw={600} ta="center" data-testid="password">
          {password}
        </Text>
      </Stack>
      <Group>
        <CopyButton value={password} timeout={1500}>
          {({ copied, copy }) => (
            <Button variant="default" onClick={copy} leftSection={copied ? <IconCheck size={16} /> : <IconCopy size={16} />}>
              {copied ? "Copied" : "Copy the password"}
            </Button>
          )}
        </CopyButton>
      </Group>
      <Text size="xs" c="dimmed" ta="center">
        Everyone who sees this can join the network.
      </Text>
    </Stack>
  );
}

export function JoinDialog({ network, onClose }: { network: { id: string; name: string } | null; onClose: () => void }) {
  // not under the login either, when the session ends while it is open
  const loggedIn = useSession().session.state === "ok";
  return (
    <Modal opened={network !== null} onClose={onClose} title={network ? `Join ${network.name}` : ""} centered keepMounted={false} zIndex={300}>
      {network && loggedIn && <Secret id={network.id} />}
    </Modal>
  );
}
