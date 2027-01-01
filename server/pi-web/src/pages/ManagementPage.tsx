/* Management: the connection to a SegAP management server. Enroll, pause, leave. */
import { Anchor, Button, Group, Stack, Switch, Text, TextInput } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { KeyValue, Loading, Mono, SectionCard, useNow } from "@web/components/basics";
import { formatDateTime } from "@web/lib/format";
import { rpc } from "../api";
import { Help } from "../login/parts";
import { Failed, PageTitle, StateBadge, ask, useAction, webLink } from "../components/parts";
import { NodeBadge, SignIn } from "../components/TailscaleNode";
import { plain } from "../lib/words";
import { ANSWER_MS } from "../status";
import type { Enrolled, MgmtStatus } from "../types";

const PHASES: Record<MgmtStatus["phase"], [text: string, color: string]> = {
  off: ["Not connected to a server", "gray"],
  paused: ["Switched off", "gray"],
  connecting: ["Connecting", "blue"],
  connected: ["Connected", "teal"],
  waiting: ["No connection", "orange"],
  removed: ["Removed by the server", "red"],
};
const ENROLL_MS = 90_000;

function wait(until: number, now: number): string {
  const s = Math.max(0, Math.round((until - now) / 1000));
  return s < 120 ? `${s} s` : `${Math.round(s / 60)} min`;
}

function Connection({ m }: { m: MgmtStatus }) {
  const now = useNow(1000);
  const connect = useAction((on: boolean) => rpc(on ? "mgmt_connect" : "mgmt_disconnect", {}, ANSWER_MS));
  const leave = useAction(() => rpc("mgmt_remove", {}, 60_000));
  const [text, color] = PHASES[m.phase] ?? [m.phase, "gray"];
  const href = webLink(m.serverUrl);
  const node = m.routerNode;
  return (
    <SectionCard title="Connection">
      <Stack gap="md">
        <Group gap="sm">
          <StateBadge color={color}>{text}</StateBadge>
          {m.phase === "connected" && m.since && <Text size="sm">since {formatDateTime(m.since)}</Text>}
          {m.phase === "waiting" && m.retryAt && <Text size="sm">next try in {wait(m.retryAt, now)}</Text>}
        </Group>
        {m.message && <Text size="sm">{plain(m.message)}</Text>}
        {m.enrolled ? (
          <>
            <KeyValue
              labelWidth={150}
              items={[
                ["Server", <Text key="s" size="sm" component="div">{m.serverName}{m.serverName && " · "}{href ? <Anchor href={href} target="_blank" rel="noopener noreferrer" inherit>{m.serverUrl}</Anchor> : m.serverUrl}</Text>],
                ["This Pi there", m.deviceName || "gets its name at the first connection"],
                !!m.lastTelAt && ["Last report", formatDateTime(m.lastTelAt)],
                m.buffered > 0 && ["Reports waiting", `${m.buffered}, sent when the server can be reached`],
              ]}
            />
            {node && (
              <Stack gap="xs">
                <Group gap="sm">
                  <Text size="sm">Tailscale for this connection:</Text>
                  {node.startedBy === "router" ? <Text size="sm">the Pi's own{node.own ? ` (${node.own})` : ""}</Text> : <NodeBadge state={node.state} />}
                  {node.ip && <Mono size="xs">{node.ip}</Mono>}
                </Group>
                <Failed title="Tailscale says" error={node.error} />
                {node.state === "NeedsLogin" && <SignIn url={node.authUrl} host={node.hostname ?? "this Pi"} />}
              </Stack>
            )}
            {!m.removed && (
              <Switch
                label="Stay connected"
                description="Off: the server shows this Pi as offline and can't change anything. You can switch it on again at any time."
                checked={m.enabled}
                disabled={connect.isPending}
                onChange={(e) => connect.mutate(e.currentTarget.checked)}
              />
            )}
            {m.removed && <Text size="sm">The server no longer knows this Pi. To connect again, get a new code there and enter it below.</Text>}
            <Failed title="That did not work" error={connect.error ?? leave.error} />
            <Button
              variant="light"
              color="red"
              w="fit-content"
              loading={leave.isPending}
              onClick={() =>
                ask({
                  title: "Leave this server?",
                  text: "The Pi forgets the server at once. Its settings stay as they are. To connect again you need a new code from the server.",
                  yes: "Leave",
                  danger: true,
                  onYes: () => leave.mutate(),
                })
              }
            >
              Leave this server
            </Button>
          </>
        ) : (
          <Text size="sm">This Pi works on its own. A management server is only needed to look after several devices from one place.</Text>
        )}
      </Stack>
    </SectionCard>
  );
}

function Enroll({ again }: { again: boolean }) {
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [pub, setPub] = useState("");
  const enroll = useAction(
    () => {
      const link = /^segap:/i.test(address.trim());
      return rpc<Enrolled>("mgmt_enroll", link ? { link: address.trim() } : { serverUrl: address.trim(), code: code.trim(), ...(pub.trim() ? { publicUrl: pub.trim() } : {}) }, ENROLL_MS);
    },
    () => {
      setAddress("");
      setCode("");
      setPub("");
    },
  );
  const isLink = /^segap:/i.test(address.trim());
  const ready = isLink || ((address.trim() !== "" || pub.trim() !== "") && code.trim() !== "");
  const go = () =>
    again
      ? ask({ title: "Connect to another server?", text: "The Pi leaves the present server and belongs to the new one, which can then change its settings.", yes: "Connect", onYes: () => enroll.mutate() })
      : enroll.mutate();
  return (
    <SectionCard title={again ? "Connect to another server" : "Connect to a server"}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (ready && !enroll.isPending) go();
        }}
      >
        <Stack gap="md">
          <Text size="sm">On the server, open Admin, Enrollment, and create a code. The server can then see this Pi and change its settings.</Text>
          <TextInput label="Address or link" description="The server's address, or the whole link it shows (segap://…)." placeholder="https://segap-mgmt.example.ts.net" value={address} onChange={(e) => setAddress(e.currentTarget.value)} autoCapitalize="off" spellCheck={false} />
          {!isLink && <TextInput label="Code" value={code} onChange={(e) => setCode(e.currentTarget.value)} autoComplete="off" autoCapitalize="characters" spellCheck={false} styles={{ input: { fontFamily: "var(--mantine-font-family-monospace)" } }} maw={300} />}
          {!isLink && (
            <Help title="This Pi has no Tailscale of its own">
              <TextInput label="Public address (optional)" description="The server's Enrollment page shows it. It is only used for the first contact; SegAP then starts a Tailscale for the connection." value={pub} onChange={(e) => setPub(e.currentTarget.value)} autoCapitalize="off" spellCheck={false} />
            </Help>
          )}
          <Failed title="Not connected" error={enroll.error} />
          {enroll.data && (
            <Text size="sm" role="status">
              Connected to {enroll.data.serverName || enroll.data.serverUrl}. {enroll.data.message && plain(enroll.data.message)}
            </Text>
          )}
          <Group justify="flex-end">
            <Button type="submit" loading={enroll.isPending} disabled={!ready}>
              Connect
            </Button>
          </Group>
        </Stack>
      </form>
    </SectionCard>
  );
}

export default function ManagementPage() {
  const query = useQuery({ queryKey: ["mgmt"], queryFn: () => rpc<MgmtStatus>("mgmt_status", {}, ANSWER_MS), refetchInterval: 5000, retry: false });
  const m = query.data;
  return (
    <>
      <PageTitle>Management</PageTitle>
      {m ? (
        <>
          <Connection m={m} />
          <Enroll again={m.enrolled && !m.removed} />
        </>
      ) : query.error ? (
        <Failed title="The connection's state can't be read" error={query.error} />
      ) : (
        <Loading />
      )}
    </>
  );
}
