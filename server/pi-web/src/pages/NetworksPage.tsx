/* Networks: the management server's editor on the shared draft, with what only the Pi knows: devices, state, passwords. */
import { ActionIcon, Alert, Button, Stack, Text, Tooltip } from "@mantine/core";
import { IconAlertTriangle, IconQrcode } from "@tabler/icons-react";
import { useState } from "react";
import type { Column } from "@web/components/DataTable";
import { Hint, InfoAlert, Loading, SectionCard } from "@web/components/basics";
import { addressingBlock } from "@web/lib/addressPlan";
import { type PhoneConfig, type PhoneGroup, effectiveBands } from "@web/lib/phoneConfig";
import { NetworksEditor } from "@web/pages/devices/config/NetworksEditor";
import { ExitNodePicker } from "../components/ExitNodePicker";
import { JoinDialog } from "../components/JoinDialog";
import { PageTitle } from "../components/parts";
import { useDraft } from "../draft";
import { cidrOf, moveNetwork } from "../lib/networks";
import { NO_RADIO, ONE_NETWORK, canRun, radioFor, radiosIn } from "../lib/radios";
import { suspendedText } from "../lib/words";
import { SAVE_LABEL } from "../SaveBar";
import { useNetInfo, usePlatform, useStatus } from "../status";
import type { Band, Status } from "../types";

function NetworkState({ g, stored, status }: { g: PhoneGroup; stored: PhoneConfig | null; status: Status | undefined }) {
  const live = status?.groups.find((x) => x.id === g.id);
  const known = stored?.groups.find((x) => x.id === g.id);
  if (!known || known.enabled !== g.enabled) return <Text size="sm" c="dimmed">not applied yet</Text>;
  if (!g.enabled) return <Text size="sm" c="dimmed">off</Text>;
  if (status?.suspended?.[g.id]) return <Text size="sm" c="orange" fw={600}>paused</Text>;
  if (status?.state !== "running") return <Text size="sm" c="dimmed">SegAP is stopped</Text>;
  if (!live?.up) return <Text size="sm" c="orange">not running</Text>;
  if (live.uplink !== "auto" && !live.uplinkUp) return <Text size="sm" c="orange">its internet connection is down</Text>;
  return <Text size="sm">{live.clients === 0 ? "no devices" : `${live.clients} device${live.clients === 1 ? "" : "s"}`}</Text>;
}

export default function NetworksPage() {
  const d = useDraft();
  const status = useStatus().data;
  const net = useNetInfo().data;
  const platform = usePlatform().data;
  const [joining, setJoining] = useState<{ id: string; name: string } | null>(null);

  if (!d.config) {
    return d.loadError ? (
      <InfoAlert color="red" title="The settings can't be loaded">
        {d.loadError.message}
      </InfoAlert>
    ) : (
      <Loading label="Loading the settings…" />
    );
  }
  const config = d.config;
  const home = net?.subnets ?? [];
  const uplinks = (net?.uplinks ?? []).map((u) => ({
    name: u.name, device: null, up: u.up, gateway: null, metric: null, internet: null, ip: u.addrs?.[0] ?? null,
    label: null, state: null, current: false, pinned: false, rttMs: null, sinceS: null,
  }));
  const inUse = (id: string) => d.stored?.groups.some((g) => g.id === id) ?? false;
  const paused = config.groups.filter((g) => g.enabled && status?.suspended?.[g.id]);

  const enabled = config.groups.filter((g) => g.enabled).length;
  const there = d.platform && platform ? radiosIn(platform, d.platform.country) : null;
  const radios = there ? effectiveBands(config).map((b, _, all) => radioFor(b as Band, there, d.platform!, all as Band[])) : [];
  // the server gives this Pi's networks their addresses
  const block = addressingBlock(config);
  const single = enabled > 1 && radios.some((r) => r && !r.apVlan);

  const columns: Column<PhoneGroup>[] = [{ key: "state", header: "Now", render: (g) => <NetworkState g={g} stored={d.stored} status={status} />, width: 130 }];
  return (
    <>
      <PageTitle>Networks</PageTitle>
      {there && !there.some((r) => canRun(r)) && (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="No suitable Wi-Fi">
          <Text size="sm">{NO_RADIO}</Text>
        </Alert>
      )}
      {single && (
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="Only one network is possible">
          <Text size="sm">{ONE_NETWORK}</Text>
        </Alert>
      )}
      {paused.map((g) => (
        <Alert key={g.id} color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title={`${g.name} is paused`}>
          <Stack gap="sm" align="flex-start">
            <Text size="sm">{suspendedText(status!.suspended![g.id]!)}</Text>
            {d.stored?.groups.some((x) => x.id === g.id && cidrOf(x) === cidrOf(g)) ? (
              <Button variant="default" onClick={() => d.change(moveNetwork(config, g.id, home))} disabled={d.saving}>
                Give it other addresses
              </Button>
            ) : (
              <Text size="sm" fw={600}>
                New addresses: {cidrOf(g)}. They are used after "{SAVE_LABEL}".
              </Text>
            )}
          </Stack>
        </Alert>
      ))}
      <SectionCard>
        <NetworksEditor
          config={config}
          onChange={d.change}
          readOnly={d.saving}
          router
          noun="Pi"
          ownPage
          homeNetwork
          saveLabel={SAVE_LABEL}
          uplinks={uplinks}
          ownSubnets={home}
          own={{
            columns,
            actions: (g) =>
              inUse(g.id) && (
                <Tooltip label="Password and QR code" withArrow>
                  <ActionIcon variant="subtle" onClick={() => setJoining(g)} aria-label={`Password and QR code of ${g.name}`}>
                    <IconQrcode size={18} />
                  </ActionIcon>
                </Tooltip>
              ),
            password: (g) =>
              inUse(g.id) && (
                <Button variant="default" w="fit-content" leftSection={<IconQrcode size={16} />} onClick={() => setJoining(g)}>
                  Show the password and QR code
                </Button>
              ),
            exitNode: (g, pick) => <ExitNodePicker id={g.id} onPick={pick} />,
          }}
        />
        {block && <Hint>The management server numbers this Pi's networks: a new one gets free addresses of {block}.</Hint>}
      </SectionCard>
      <JoinDialog network={joining} onClose={() => setJoining(null)} />
    </>
  );
}
