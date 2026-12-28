/* Tailscale: the networks' own nodes with their sign-in, the program that runs them, and the Pi's own Tailscale. */
import { Anchor, Button, Group, Progress, Stack, Text } from "@mantine/core";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { Empty, KeyValue, Loading, SectionCard } from "@web/components/basics";
import type { PhoneGroup } from "@web/lib/phoneConfig";
import { rpc } from "../api";
import { Failed, PageTitle, StateBadge, ask, useAction } from "../components/parts";
import { NodeCard } from "../components/TailscaleNode";
import { useDraft } from "../draft";
import { useStatus } from "../status";
import type { TsInfo } from "../types";

/** A network with a Tailscale node of its own. */
const wantsNode = (g: PhoneGroup) => g.enabled && ((g.exitNodeIp.trim() !== "" && g.internet) || g.shareSubnet);

function Program() {
  const info = useQuery({ queryKey: ["ts_info"], queryFn: () => rpc<TsInfo>("ts_info", {}, 60_000), refetchInterval: 5000, retry: false });
  const install = useAction(() => rpc("ts_install", {}, 60_000));
  const clean = useAction(() => rpc<{ removed: string[] | null }>("ts_gc", {}, 60_000));
  const t = info.data;
  if (!t) return info.error ? <Failed title="Tailscale's state can't be read" error={info.error} /> : <Loading />;
  const running = t.install?.state === "running";
  const removed = clean.data?.removed?.length ?? 0;
  return (
    <SectionCard title="The program">
      <Stack gap="sm">
        <KeyValue
          labelWidth={150}
          items={[
            ["Tailscale", t.binary ? `installed${t.binary.version ? `, version ${t.binary.version}` : ""}` : "not installed"],
            ["Memory", t.canStartNode ? `enough for another network (${t.memEffectiveMB} MB free, each needs about ${t.nodeMB} MB)` : `not enough for another network (${t.memEffectiveMB} MB free, each needs about ${t.nodeMB} MB)`],
          ]}
        />
        {running && (
          <Stack gap={4} role="status">
            <Text size="sm">
              Installing version {t.install?.version}: {t.install?.step}
            </Text>
            {t.install?.percent !== undefined && <Progress value={t.install.percent} />}
          </Stack>
        )}
        {t.install?.state === "failed" && <Failed title="Tailscale was not installed" error={t.install.error} />}
        <Failed title="That did not work" error={install.error ?? clean.error} />
        {clean.isSuccess && (
          <Text size="sm" role="status">
            {removed === 0 ? "There was nothing left over." : `Removed what was left of ${removed} deleted ${removed === 1 ? "network" : "networks"}.`}
          </Text>
        )}
        <Group gap="xs">
          {!running && t.binary?.version !== t.pinned && (
            <Button variant="default" onClick={() => install.mutate()} loading={install.isPending}>
              {t.binary ? `Install version ${t.pinned}` : "Install Tailscale"}
            </Button>
          )}
          <Button
            variant="subtle"
            loading={clean.isPending}
            onClick={() => ask({ title: "Remove old logins?", text: "The Tailscale logins of networks that were deleted here are removed from the Pi for good. Networks you still have are not touched.", yes: "Remove", danger: true, onYes: () => clean.mutate() })}
          >
            Remove logins of deleted networks
          </Button>
        </Group>
      </Stack>
    </SectionCard>
  );
}

export default function TailscalePage() {
  const status = useStatus().data;
  const { stored } = useDraft();
  if (!status || !stored) return <Loading />;
  const nodes = status.groups.flatMap((g) => (g.ts ? [{ network: g, node: g.ts }] : []));
  const waiting = stored.groups.filter((g) => wantsNode(g) && !nodes.some((n) => n.network.id === g.id));
  const through = stored.groups.filter((g) => g.tailscale).map((g) => g.name);
  const own = status.tailscale?.routerUp;
  return (
    <>
      <PageTitle text="Tailscale joins your devices over the internet. A network here can send its internet through one of your devices, or be reached from them. Each such network signs in by itself.">Tailscale</PageTitle>
      {nodes.map((n) => (
        <NodeCard key={n.network.id} {...n} />
      ))}
      {waiting.map((g) => (
        <SectionCard key={g.id}>
          <Group gap="sm">
            <Text fw={600}>{g.name}</Text>
            <Text size="sm" c="dimmed">
              {status.state === "running" ? "Its Tailscale is not running now." : "Its Tailscale starts together with SegAP."}
            </Text>
          </Group>
        </SectionCard>
      ))}
      {nodes.length + waiting.length === 0 && (
        <SectionCard>
          <Empty title="No network uses Tailscale">
            Open a network on the page{" "}
            <Anchor component={Link} to="/networks" inherit>
              Networks
            </Anchor>
            , unfold Tailscale, and switch on an exit node or sharing. Then sign it in here.
          </Empty>
        </SectionCard>
      )}
      <SectionCard title="The Pi's own Tailscale">
        <Stack gap="sm" align="flex-start">
          <StateBadge color={own ? "teal" : "gray"}>{own ? "Connected" : "Not connected"}</StateBadge>
          <Text size="sm">SegAP never changes it. {own ? "" : "It is not needed for the networks above. "}You manage it on the Pi with the command "tailscale".</Text>
          <Text size="sm">
            {through.length > 0 ? `Networks that may reach your tailnet through it: ${through.join(", ")}.` : 'No network reaches your tailnet through it. The switch is "May reach your Tailscale network".'}
            {through.length > 0 && !own && " They can't at the moment, as it is not connected."}
          </Text>
        </Stack>
      </SectionCard>
      <Program />
    </>
  );
}
