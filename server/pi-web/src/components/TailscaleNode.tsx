/*
 * One Tailscale node: its state, the sign-in with a link, a QR code or a key, and what it does for its network. Also used
 * for the node of the connection to the management server, which has only the sign-in.
 */
import { Alert, Anchor, Button, Group, Paper, PasswordInput, QRCode, Stack, Text } from "@mantine/core";
import { IconExternalLink, IconQrcode } from "@tabler/icons-react";
import { useState } from "react";
import { Hint, Mono, SectionCard } from "@web/components/basics";
import { rpc } from "../api";
import type { NetworkStatus, TsNode } from "../types";
import { Actions, Failed, StateBadge, ask, useAction, webLink } from "./parts";

const ADMIN = "https://login.tailscale.com/admin/machines";
const NODE_MS = 60_000;

const STATES: Record<string, [text: string, color: string]> = {
  Running: ["Signed in", "teal"],
  NeedsLogin: ["Needs you to sign in", "orange"],
  NeedsMachineAuth: ["Waits for approval", "orange"],
  Starting: ["Starting", "blue"],
  NoState: ["Starting", "blue"],
  starting: ["Starting", "blue"],
  Stopped: ["Stopped", "gray"],
  stopped: ["SegAP is stopped", "gray"],
  down: ["Not running", "red"],
  refused: ["Not enough memory", "red"],
  error: ["Problem", "red"],
  notInstalled: ["Tailscale is not installed", "red"],
  installing: ["Installing Tailscale", "blue"],
  removing: ["Being removed", "gray"],
  own: ["Not needed", "gray"],
};

export function NodeBadge({ state, signingOut }: { state: string; signingOut?: boolean }) {
  const [text, color] = signingOut ? ["Signing out", "gray"] : (STATES[state] ?? [state || "Unknown", "gray"]);
  return <StateBadge color={color}>{text}</StateBadge>;
}

/** The sign-in link of a node, as a button and as a code for a phone. */
export function SignIn({ url, host }: { url: string | undefined; host: string }) {
  const [code, setCode] = useState(false);
  const href = webLink(url);
  if (!href) return <Hint>Getting a link for signing in…</Hint>;
  return (
    <Stack gap="sm" align="flex-start">
      <Text size="sm">Open the link where you are signed in to Tailscale, and confirm the new device "{host}".</Text>
      <Actions>
        <Button component="a" href={href} target="_blank" rel="noopener noreferrer" leftSection={<IconExternalLink size={16} />}>
          Sign in
        </Button>
        <Button variant="default" leftSection={<IconQrcode size={16} />} onClick={() => setCode(!code)} aria-expanded={code}>
          {code ? "Hide the QR code" : "QR code for a phone"}
        </Button>
      </Actions>
      {code && (
        <Paper bg="white" p="xs" withBorder>
          <QRCode value={href} size={200} color="#000" role="img" aria-label="Code for signing in to Tailscale" />
        </Paper>
      )}
    </Stack>
  );
}

const AdminLink = () => (
  <Anchor href={ADMIN} target="_blank" rel="noopener noreferrer" size="sm">
    Open Tailscale's list of machines
  </Anchor>
);

function KeyForm({ id }: { id: string }) {
  const [key, setKey] = useState("");
  const [open, setOpen] = useState(false);
  const use = useAction((k: string) => rpc("ts_auth_key", { id, key: k }, NODE_MS));
  const wrong = key !== "" && !/^tskey-[A-Za-z0-9_-]{8,200}$/.test(key.trim());
  if (!open) {
    return (
      <Button variant="subtle" onClick={() => setOpen(true)}>
        Use a key instead
      </Button>
    );
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (key.trim() === "" || wrong) return;
        use.mutate(key.trim());
        setKey(""); // not kept, also if it is refused
      }}
    >
      <Stack gap="xs">
        <PasswordInput label="Auth key" description="From Tailscale's admin console, Settings, Keys. It begins with tskey-." value={key} onChange={(e) => setKey(e.currentTarget.value)} error={wrong ? "This is not a Tailscale key" : null} autoComplete="off" maw={420} />
        <Failed title="Signing in with the key failed" error={use.error} />
        <Button type="submit" w="fit-content" loading={use.isPending} disabled={key.trim() === "" || wrong}>
          Sign in with the key
        </Button>
      </Stack>
    </form>
  );
}

export function NodeCard({ network, node }: { network: NetworkStatus; node: TsNode }) {
  const id = network.id;
  const link = useAction(() => rpc("ts_login", { id }, NODE_MS));
  const restart = useAction(() => rpc("ts_restart", { id }, NODE_MS));
  const logout = useAction(() => rpc("ts_logout", { id }, NODE_MS));
  const { exit, subnet } = node;
  const active = !["stopped", "notInstalled"].includes(node.state) && !node.signingOut;
  return (
    <SectionCard>
      <Stack gap="sm">
        <Group gap="sm">
          <Text fw={600}>{network.name}</Text>
          <NodeBadge state={node.state} signingOut={node.signingOut} />
        </Group>
        <Text size="xs" c="dimmed">
          In your tailnet: {node.dnsName || node.hostname}
          {node.ip && (
            <>
              {" · "}
              <Mono size="xs">{node.ip}</Mono>
            </>
          )}
        </Text>
        <Failed title="Tailscale says" error={node.error} />
        {node.state === "NeedsLogin" && (
          <>
            <SignIn url={node.authUrl} host={node.hostname} />
            <Actions>
              <Button variant="subtle" onClick={() => link.mutate()} loading={link.isPending}>
                The link is old: get a new one
              </Button>
              <KeyForm id={id} />
            </Actions>
          </>
        )}
        {node.state === "NeedsMachineAuth" && (
          <Stack gap={4}>
            <Text size="sm">Your tailnet wants new devices to be approved. Approve "{node.hostname}" there.</Text>
            <AdminLink />
          </Stack>
        )}
        {exit && (
          <Text size="sm">
            Internet through {exit.name || exit.ip}:{" "}
            <Text span fw={600} c={exit.active ? "teal" : "orange"}>
              {exit.active ? "in use" : exit.online ? "not usable at the moment" : "offline"}
            </Text>
            {!exit.active &&
              (exit.blocked
                ? ". The network has no internet. To use the Pi's normal internet, take the exit node out of the network's settings."
                : ". The network uses the Pi's normal internet meanwhile.")}
          </Text>
        )}
        {subnet && (
          <Stack gap={4}>
            <Text size="sm">
              Shared with your tailnet ({subnet.cidr}):{" "}
              <Text span fw={600} c={subnet.approved ? "teal" : "orange"}>
                {subnet.approved ? "approved" : "not approved yet"}
              </Text>
            </Text>
            {!subnet.approved && node.state === "Running" && (
              <Alert color="blue" variant="light">
                <Text size="sm">Approve it once: open the list of machines, choose "{node.hostname}", then Edit route settings.</Text>
                <AdminLink />
              </Alert>
            )}
          </Stack>
        )}
        {(node.health ?? []).length > 0 && <Hint>{node.health!.join(" ")}</Hint>}
        {node.onSwap && <Hint>The Pi has little memory left, so this can be slow.</Hint>}
        <Failed title="That did not work" error={link.error ?? restart.error ?? logout.error} />
        {active && (
          <Actions>
            <Button variant="default" onClick={() => restart.mutate()} loading={restart.isPending}>
              Restart
            </Button>
            {node.state === "Running" && (
              <Button
                variant="subtle"
                color="red"
                loading={logout.isPending}
                onClick={() =>
                  ask({
                    title: `Sign ${network.name} out of Tailscale?`,
                    text: "It leaves your tailnet at once and its login is deleted. The network then uses the Pi's normal internet. To use Tailscale again you have to sign in anew.",
                    yes: "Sign out",
                    danger: true,
                    onYes: () => logout.mutate(),
                  })
                }
              >
                Sign out
              </Button>
            )}
          </Actions>
        )}
      </Stack>
    </SectionCard>
  );
}
