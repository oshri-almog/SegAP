/* Status: whether SegAP runs, what needs attention, and a look at networks, Wi-Fi, the Pi's connections and boards. */
import { Alert, Anchor, Badge, Button, Group, SimpleGrid, Stack, Text } from "@mantine/core";
import { IconPlayerPlay, IconPlayerStop, IconReload } from "@tabler/icons-react";
import { Link } from "react-router";
import { InfoAlert, KeyValue, Loading, Mono, SectionCard } from "@web/components/basics";
import { DASH } from "@web/lib/format";
import { type PhoneConfig, networkName } from "@web/lib/phoneConfig";
import { rpc } from "../api";
import { Actions, Failed, PageTitle, StateBadge, Warnings, ask, useAction } from "../components/parts";
import { useDraft } from "../draft";
import { linkLine } from "../lib/boards";
import { countryName } from "../lib/countries";
import { radioName } from "../lib/radios";
import { bandName, plain, suspendedText, uplinkName } from "../lib/words";
import { useSession } from "../session";
import { useNetInfo, usePending, usePlatform, useStatus } from "../status";
import type { NetInfo, PlatformInfo, Status } from "../types";

/** The Pi answers a start only when it is done: a radio can take its time. */
const START_MS = 120_000;
const start = () => rpc("start", {}, START_MS);
const stop = () => rpc("stop", {}, START_MS);

/** What needs attention, each thing once and in plain words. A paused network has its own place in the list below. */
export function attention(status: Status, platform: PlatformInfo | undefined): string[] {
  const all = [...(platform?.warnings ?? []), ...(status.warnings ?? []).filter((w) => !/ is suspended: /.test(w))];
  return [...new Set(all.map(plain))];
}

function Service({ status }: { status: Status }) {
  const { session } = useSession();
  const d = useDraft();
  const pending = usePending();
  const starting = useAction(start);
  const stopping = useAction(stop);
  const restarting = useAction(async () => {
    await stop();
    await start();
  });
  const running = status.state === "running";
  const busy = starting.isPending || stopping.isPending || restarting.isPending;
  const noCountry = d.platform?.country === "";
  const devices = status.clients?.length ?? 0;
  return (
    <SectionCard title="SegAP">
      <Stack gap="md">
        <Group gap="sm">
          <StateBadge color={running ? "teal" : status.state === "error" ? "red" : "gray"}>{running ? "Running" : status.state === "error" ? "Not running: there is a problem" : "Stopped"}</StateBadge>
          {running && <Text size="sm">{devices === 1 ? "1 device" : `${devices} devices`} on the Wi-Fi</Text>}
        </Group>
        <KeyValue
          items={[
            ["Wi-Fi name", d.stored?.ssid ?? DASH],
            d.platform && ["Country", d.platform.country ? countryName(d.platform.country) : "not chosen yet"],
            ["Version", session.version],
          ]}
        />
        {!running && <Text size="sm" c="dimmed">While SegAP is stopped, its Wi-Fi is off. The Pi's own connection is not affected.</Text>}
        <Actions>
          {!running && !restarting.isPending && (
            <Button leftSection={<IconPlayerPlay size={16} />} onClick={() => starting.mutate()} loading={starting.isPending} disabled={noCountry || busy}>
              Start
            </Button>
          )}
          {(running || restarting.isPending) && (
            <>
              <Button
                variant="default"
                leftSection={<IconReload size={16} />}
                loading={restarting.isPending}
                disabled={busy || pending !== null}
                onClick={() => ask({ title: "Restart SegAP?", text: "All devices lose the Wi-Fi for about half a minute. They join again by themselves.", yes: "Restart", onYes: () => restarting.mutate() })}
              >
                Restart
              </Button>
              <Button
                variant="light"
                color="red"
                leftSection={<IconPlayerStop size={16} />}
                loading={stopping.isPending}
                disabled={busy}
                onClick={() =>
                  ask({
                    title: "Stop SegAP?",
                    text: "Its Wi-Fi goes off and all devices are disconnected. It stays off, also after a restart of the Pi, until you press Start here. The settings are kept.",
                    yes: "Stop",
                    danger: true,
                    onYes: () => stopping.mutate(),
                  })
                }
              >
                Stop
              </Button>
            </>
          )}
        </Actions>
        <Failed title="SegAP did not start" error={starting.error} />
        <Failed title="SegAP did not stop" error={stopping.error} />
        <Failed title="The restart failed" error={restarting.error} />
      </Stack>
    </SectionCard>
  );
}

function Row({ name, state, color = "gray", children }: { name: string; state: string; color?: string; children?: React.ReactNode }) {
  return (
    <Stack gap={2} py={6} style={{ borderBottom: "1px solid var(--mantine-color-default-border)" }}>
      <Group justify="space-between" wrap="nowrap" gap="sm">
        <Text size="sm" fw={500} style={{ minWidth: 0 }}>
          {name}
        </Text>
        <Badge color={color} variant="light" tt="none" style={{ flexShrink: 0 }}>
          {state}
        </Badge>
      </Group>
      {children && (
        <Text size="xs" c="dimmed" component="div">
          {children}
        </Text>
      )}
    </Stack>
  );
}

const More = ({ to, children }: { to: string; children: string }) => (
  <Anchor component={Link} to={to} size="sm" py={6} display="inline-block">
    {children}
  </Anchor>
);
const None = ({ children }: { children: string }) => (
  <Text size="sm" c="dimmed">
    {children}
  </Text>
);

function Networks({ status, config }: { status: Status; config: PhoneConfig | null }) {
  const paused = Object.entries(status.suspended ?? {});
  return (
    <SectionCard title="Networks" actions={<More to="/networks">Settings</More>}>
      {status.groups.map((g) => (
        <Row key={g.id} name={g.name} state={!g.up ? "not running" : g.clients === 1 ? "1 device" : `${g.clients} devices`} color={!g.up ? "orange" : g.clients > 0 ? "teal" : "gray"}>
          <Mono size="xs">{g.subnet}</Mono>
          {g.uplink !== "auto" && ` · internet over ${g.uplink.startsWith("usb:") ? (status.usb?.links.find((l) => `usb:${l.id}` === g.uplink)?.name ?? "a HaLow board") : g.uplink}${g.uplinkUp ? "" : ", which is down"}`}
          {g.ts && g.ts.state === "NeedsLogin" && (
            <>
              {" · "}
              <Anchor component={Link} to="/tailscale" size="xs">
                sign in to Tailscale
              </Anchor>
            </>
          )}
        </Row>
      ))}
      {paused.map(([id, why]) => (
        <Row key={id} name={(config && networkName(config, id)) ?? id} state="paused" color="orange">
          {suspendedText(why)}
        </Row>
      ))}
      {status.groups.length + paused.length === 0 && <None>{status.state === "running" ? "No network is switched on." : "SegAP is stopped."}</None>}
    </SectionCard>
  );
}

function Radios({ status, platform }: { status: Status; platform: PlatformInfo | undefined }) {
  return (
    <SectionCard title="Wi-Fi" actions={<More to="/wifi">Settings</More>}>
      {(status.radios ?? []).map((r) => {
        const radio = platform?.radios.find((x) => x.netdev === r.radio);
        const facts = [
          radio ? radioName(radio) : r.radio,
          r.channel > 0 && `channel ${r.channel}`,
          r.segmented === true ? "several networks" : r.segmented === false ? "one network" : null,
          (r.clientLimit ?? 0) > 0 && `takes about ${r.clientLimit} devices`,
        ];
        return (
          <Row key={r.band} name={bandName(r.band)} state={r.up ? "on" : "off"} color={r.up ? "teal" : "orange"}>
            {facts.filter(Boolean).join(" · ")}
          </Row>
        );
      })}
      {(status.radios ?? []).length === 0 && <None>{status.state === "running" ? "SegAP has no Wi-Fi to use at the moment." : "SegAP is stopped."}</None>}
    </SectionCard>
  );
}

function Uplinks({ net }: { net: NetInfo | undefined }) {
  const list = net?.uplinks ?? [];
  const main = list.find((u) => u.default && u.up);
  return (
    <SectionCard title="The Pi's own connection">
      {list.map((u) => (
        <Row key={u.name} name={`${uplinkName(u.name)} (${u.name})`} state={!u.up ? "down" : u === main ? "in use" : "connected"} color={!u.up ? "orange" : u === main ? "teal" : "gray"}>
          <Mono size="xs">{(u.addrs ?? []).join(", ") || "no address"}</Mono>
        </Row>
      ))}
      {net && list.length === 0 && <None>The Pi has no connection to the internet or to a home network.</None>}
      {!net && <None>Loading…</None>}
    </SectionCard>
  );
}

const TONES = { ok: "teal", wait: "blue", off: "gray", problem: "orange" } as const;
const TONE_WORDS = { ok: "connected", wait: "wait", off: "off", problem: "problem" } as const;

function Boards({ status }: { status: Status }) {
  const links = status.usb?.links ?? [];
  const loose = (status.usb?.boards ?? []).filter((b) => !b.linkId && !b.foreign);
  if (links.length + loose.length === 0) return null;
  return (
    <SectionCard title="HaLow boards" actions={<More to="/usb">Settings</More>}>
      {links.map((l) => {
        const line = linkLine(l);
        return (
          <Row key={l.id} name={l.name || l.id} state={TONE_WORDS[line.tone]} color={TONES[line.tone]}>
            {line.text}
          </Row>
        );
      })}
      {loose.map((b) => (
        <Row key={b.serial} name={b.probe?.summary?.hostname || b.serial} state="not set up">
          Plugged in. Add it on the page USB.
        </Row>
      ))}
    </SectionCard>
  );
}

export default function StatusPage() {
  const query = useStatus();
  const platform = usePlatform().data;
  const net = useNetInfo().data;
  const { stored } = useDraft();
  const status = query.data;
  if (!status) return query.error ? <InfoAlert color="red" title="The status can't be loaded">{query.error.message}</InfoAlert> : <Loading />;
  return (
    <>
      <PageTitle>Status</PageTitle>
      <Service status={status} />
      <Warnings title="Needs attention" texts={attention(status, platform)} />
      <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
        <Networks status={status} config={stored} />
        <Radios status={status} platform={platform} />
        <Uplinks net={net} />
        <Boards status={status} />
      </SimpleGrid>
      {(status.usb?.links.length ?? 0) === 0 && status.state === "running" && status.clients.length === 0 && (
        <Alert color="gray" variant="light">
          <Text size="sm">
            Join with a phone: open <Anchor component={Link} to="/networks" inherit>Networks</Anchor> and show the QR code of a network.
          </Text>
        </Alert>
      )}
    </>
  );
}
