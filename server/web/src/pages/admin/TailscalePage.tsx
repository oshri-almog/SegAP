/*
 * Admin → Tailscale: this server on the tailnet, the tailnet's machines, access to the Tailscale API, the keys for
 * SegAP network nodes, SegAP's machines (names, cleanup, routes) and public enrollment through Tailscale Funnel (admins
 * only; the server enforces every rule, the page mirrors them). `local`: served by the local console on the server's
 * own computer, where the rest of the app is not: phone names are plain text, and a notice says where the console is.
 */
import { SimpleGrid, Stack } from "@mantine/core";
import { useInstall, useTailnetDevices, useTailscaleCredentials, useTailscaleFunnel, useTailscaleStatus } from "../../api/hooks";
import { InfoAlert, PageHeader } from "../../components/common";
import { AccessCard, AuthKeyCard, NodeKeysCard } from "./tailscale/Access";
import { DevicesCard } from "./tailscale/Devices";
import { FunnelCard } from "./tailscale/Funnel";
import { SegapMachinesCard } from "./tailscale/SegapMachines";
import { ThisServerCard } from "./tailscale/ThisServer";

export function TailscalePage({ local = false }: { local?: boolean }) {
  const status = useTailscaleStatus({ page: true });
  const devices = useTailnetDevices();
  const creds = useTailscaleCredentials();
  const funnel = useTailscaleFunnel();
  const install = useInstall();
  return (
    <>
      <PageHeader title="Tailscale" subtitle="This server on the tailnet, the tailnet's machines, and access to the Tailscale API" />
      <Stack gap="md">
        {local && (
          <InfoAlert title="Local console">
            Local console on {install.host}. Only the Tailscale settings are here; the rest of the app is at {status.data?.publicUrl ?? "the server's address"} once
            this server is on the tailnet.{install.kind === "docker" && " Stop the console when you are done: docker compose stop console."}
          </InfoAlert>
        )}
        <ThisServerCard query={status} creds={creds.data} devices={devices.data} local={local} />
        <DevicesCard query={devices} status={status.data} local={local} />
        <SimpleGrid cols={{ base: 1, lg: 2 }} spacing="md">
          <AccessCard query={creds} />
          <AuthKeyCard query={creds} status={status.data} />
        </SimpleGrid>
        <NodeKeysCard query={creds} />
        {/* not on the local console: its rows link to devices, which the console doesn't serve */}
        {!local && <SegapMachinesCard />}
        <FunnelCard query={funnel} />
      </Stack>
    </>
  );
}
