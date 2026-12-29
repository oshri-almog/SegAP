/* Profiles: saved Wi-Fi settings, one of them in use. The networks and passwords are the same in all of them. */
import { Badge, Button, Drawer, Group, Stack, Text } from "@mantine/core";
import { IconCheck, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import { Hint, InfoAlert, KeyValue, Loading, SectionCard } from "@web/components/basics";
import { type HotspotProfile, addProfile, deleteProfile, effectiveBands, saveProfile, syncedProfiles, withSettingsOf } from "@web/lib/phoneConfig";
import { NameModal, ProfileForm } from "@web/pages/devices/config/ProfilesEditor";
import { Actions, PageTitle, ask } from "../components/parts";
import { useDraft } from "../draft";
import { bothBands, radiosIn, widthsFor } from "../lib/radios";
import { bandName } from "../lib/words";
import { SAVE_LABEL } from "../SaveBar";
import { usePlatform } from "../status";

const channelText = (p: HotspotProfile) => effectiveBands(p).map((b) => (b === "5g" ? p.channel5 : p.channel) || "automatic").join(" / ");

export default function ProfilesPage() {
  const d = useDraft();
  const info = usePlatform().data;
  const radios = info ? radiosIn(info, d.platform?.country ?? "") : [];
  const [naming, setNaming] = useState<{ profile: HotspotProfile | null } | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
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
  const { profiles, activeProfile } = syncedProfiles(config);
  const edited = profiles.find((p) => p.id === editing);
  const remove = (p: HotspotProfile) =>
    ask({ title: `Delete "${p.name}"?`, text: "Its Wi-Fi settings are removed. The networks and their passwords stay.", yes: "Delete", danger: true, onYes: () => d.change(deleteProfile(syncedProfiles(config), p.id)) });

  return (
    <>
      <PageTitle text="A profile keeps the settings of the Wi-Fi page: name, band, channel, power. Switch between them, for example at home and on the road. Networks and passwords are the same in all.">Profiles</PageTitle>
      <Stack gap="sm">
        {profiles.map((p) => {
          const inUse = p.id === activeProfile;
          return (
            <SectionCard key={p.id}>
              <Stack gap="sm">
                <Group gap="xs">
                  <Text fw={600}>{p.name}</Text>
                  {inUse && <Badge variant="light" color="teal" tt="none">in use</Badge>}
                </Group>
                <KeyValue items={[["Wi-Fi name", `${p.ssid}${p.hidden ? " (hidden)" : ""}`], ["Band", effectiveBands(p).map(bandName).join(" and ")], ["Channel", channelText(p)]]} />
                <Actions>
                  {!inUse && (
                    <Button leftSection={<IconCheck size={16} />} onClick={() => d.change(withSettingsOf(syncedProfiles(config), p))} disabled={d.saving}>
                      Use
                    </Button>
                  )}
                  <Button variant="default" leftSection={<IconPencil size={16} />} onClick={() => setEditing(p.id)} disabled={d.saving}>
                    Edit
                  </Button>
                  <Button variant="default" onClick={() => setNaming({ profile: p })} disabled={d.saving}>
                    Rename
                  </Button>
                  {!inUse && (
                    <Button variant="subtle" color="red" leftSection={<IconTrash size={16} />} onClick={() => remove(p)} disabled={d.saving}>
                      Delete
                    </Button>
                  )}
                </Actions>
              </Stack>
            </SectionCard>
          );
        })}
        <Button variant="default" w="fit-content" leftSection={<IconPlus size={16} />} onClick={() => setNaming({ profile: null })} disabled={d.saving}>
          New profile
        </Button>
        <Hint>A new profile starts as a copy of the one in use. Changes here take effect after "{SAVE_LABEL}".</Hint>
      </Stack>
      <Drawer opened={edited !== undefined} onClose={() => setEditing(null)} position="right" size="lg" title={edited ? `Profile "${edited.name}"` : ""}>
        {edited && (
          <Stack gap="md">
            {edited.id !== activeProfile && <Hint>This profile is not in use: changing it does nothing to the Wi-Fi now.</Hint>}
            <ProfileForm profile={edited} edit={(patch) => d.change(saveProfile(config, { ...edited, ...patch }))} readOnly={d.saving} router noun="Pi" auto24 bothBands={bothBands(radios)} ownPage widths={d.platform ? widthsFor(radios, d.platform) : {}} />
            <Group justify="flex-end">
              <Button onClick={() => setEditing(null)}>Done</Button>
            </Group>
          </Stack>
        )}
      </Drawer>
      {naming && (
        <NameModal
          opened
          title={naming.profile ? "Rename the profile" : "New profile"}
          initial={naming.profile?.name ?? ""}
          others={profiles.filter((p) => p.id !== naming.profile?.id).map((p) => p.name)}
          onClose={() => setNaming(null)}
          onSubmit={(name) => {
            if (naming.profile) d.change(saveProfile(config, { ...naming.profile, name }));
            else d.change(addProfile(config, name, activeProfile).config);
            setNaming(null);
          }}
        />
      )}
    </>
  );
}
