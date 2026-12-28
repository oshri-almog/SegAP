/* Networks: the management server's editor on the shared draft. */
import { Paper, Title } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { InfoAlert, Loading } from "@web/components/basics";
import { NetworksEditor } from "@web/pages/devices/config/NetworksEditor";
import { type NetInfo, rpc } from "../api";
import { useDraft } from "../draft";
import { SAVE_LABEL } from "../SaveBar";

export function NetworksPage() {
  const d = useDraft();
  const net = useQuery({ queryKey: ["net_info"], queryFn: () => rpc<NetInfo>("net_info"), refetchInterval: 10_000 });
  // the editor's shape of an uplink; the name is the device's (eth0, wlan0), so it is not shown twice
  const uplinks = (net.data?.uplinks ?? []).map((u) => ({ name: u.name, device: null, up: u.up, gateway: null, metric: null, internet: null, ip: u.ip ?? null }));
  return (
    <>
      <Title order={2} fz={{ base: "h3", sm: "h2" }}>
        Networks
      </Title>
      {d.config ? (
        <Paper withBorder radius="md" p="md">
          <NetworksEditor config={d.config} onChange={d.change} readOnly={d.saving} router noun="Pi" ownPage homeNetwork saveLabel={SAVE_LABEL} uplinks={uplinks} />
        </Paper>
      ) : d.loadError ? (
        <InfoAlert color="red" title="The settings can't be loaded">
          {d.loadError.message}
        </InfoAlert>
      ) : (
        <Loading label="Loading the settings…" />
      )}
    </>
  );
}
