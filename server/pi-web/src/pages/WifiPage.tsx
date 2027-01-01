/* Wi-Fi: name, band, channel and power of the one Wi-Fi all networks share; which radio carries it; the country. */
import { Alert, Stack, Text } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { InfoAlert, Loading, SectionCard } from "@web/components/basics";
import { effectiveBands, saveProfile, syncedProfiles } from "@web/lib/phoneConfig";
import { ProfileForm } from "@web/pages/devices/config/ProfilesEditor";
import { CountryChoice, RadioChoice } from "../components/RadioChoice";
import { PageTitle } from "../components/parts";
import { useDraft } from "../draft";
import { bothBands, radioFor, radiosIn, widthsFor } from "../lib/radios";
import { bandName } from "../lib/words";
import { useNetInfo, usePlatform, useStatus } from "../status";
import type { Band } from "../types";

export default function WifiPage() {
  const d = useDraft();
  const info = usePlatform().data;
  const net = useNetInfo().data;
  const status = useStatus().data;
  if (!d.config || !d.platform || !info) {
    return d.loadError ? (
      <InfoAlert color="red" title="The settings can't be loaded">
        {d.loadError.message}
      </InfoAlert>
    ) : (
      <Loading label="Loading the settings…" />
    );
  }
  const synced = syncedProfiles(d.config);
  const profile = synced.profiles.find((p) => p.id === synced.activeProfile)!;
  const bands = effectiveBands(d.config) as Band[];
  const platform = d.platform;
  const radios = radiosIn(info, platform.country);
  const channels = Object.fromEntries(bands.map((b) => [b, radioFor(b, radios, platform, bands)?.bands[b] ?? []]));
  const limit = Math.min(...bands.flatMap((b) => radioFor(b, radios, platform, bands)?.clientLimit || []));
  const down = (status?.radios ?? []).filter((r) => !r.up);
  return (
    <>
      <PageTitle text="One Wi-Fi name for all networks. The password a device joins with decides which network it is in.">Wi-Fi</PageTitle>
      {status?.state === "running" && down.length > 0 && (
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title={`The Wi-Fi on ${down.map((r) => bandName(r.band)).join(" and ")} is not running`}>
          <Text size="sm">SegAP tries again by itself. The Status page says why.</Text>
        </Alert>
      )}
      <SectionCard title="Name and channel">
        <Stack gap="md">
          {synced.profiles.length > 1 && (
            <Text size="sm" c="dimmed">
              These are the settings of the profile "{profile.name}", which is in use.
            </Text>
          )}
          <ProfileForm
            profile={profile}
            edit={(patch) => d.change(saveProfile(d.config!, { ...profile, ...patch }))}
            readOnly={d.saving}
            router
            noun="Pi"
            auto24
            bothBands={bothBands(radios)}
            ownPage
            channels={channels}
            widths={widthsFor(radios, platform, bands)}
          />
          {Number.isFinite(limit) && limit < profile.maxClients && (
            <Text size="sm" c="orange">
              This Wi-Fi takes only about {limit} devices at a time.
            </Text>
          )}
        </Stack>
      </SectionCard>
      <SectionCard title="Which Wi-Fi of the Pi">
        <RadioChoice bands={bands} info={{ ...info, radios }} net={net} settings={platform} onChange={d.changePlatform} disabled={d.saving} />
      </SectionCard>
      <SectionCard title="Country">
        <CountryChoice info={info} value={platform.country} onChange={(country) => d.changePlatform({ ...platform, country })} disabled={d.saving} />
      </SectionCard>
    </>
  );
}
