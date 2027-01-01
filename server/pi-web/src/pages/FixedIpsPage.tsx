/* Fixed IPs and blocked devices: the management server's editors on the shared draft. */
import { InfoAlert, Loading, SectionCard } from "@web/components/basics";
import { networkName } from "@web/lib/phoneConfig";
import type { HotspotClient } from "@web/lib/telemetry";
import { BlockedEditor, FixedIpsEditor } from "@web/pages/devices/config/FixedIpsEditor";
import { PageTitle } from "../components/parts";
import { useDraft } from "../draft";
import { useStatus } from "../status";

export default function FixedIpsPage() {
  const d = useDraft();
  const status = useStatus().data;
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
  // the editors' shape of a connected device, to choose from
  const clients = (status?.clients ?? []).map((c): HotspotClient => ({
    mac: c.mac, groupId: c.group || null, groupName: networkName(config, c.group), ip: c.ip || null, hostname: c.hostname || null, on: null, rssi: c.rssi,
    linkDownKbps: null, linkUpKbps: null, uploadBytes: null, downloadBytes: null, uploadRate: null, downloadRate: null, connectedSince: null,
  }));
  const props = { config, onChange: d.change, readOnly: d.saving, router: true, noun: "Pi", ownPage: true, clients };
  return (
    <>
      <PageTitle>Fixed IPs</PageTitle>
      <SectionCard title="Fixed IP addresses">
        <FixedIpsEditor {...props} />
      </SectionCard>
      <SectionCard title="Blocked devices">
        <BlockedEditor {...props} />
      </SectionCard>
    </>
  );
}
