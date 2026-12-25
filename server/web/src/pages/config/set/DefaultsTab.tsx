/*
 * A set's radio and app defaults: each one "Device's own" (left to the device) or a value forced on every device and
 * in every profile, the device's own profiles too; and the server's Tailscale auto-login for the set's routers.
 */
import { Badge, Group, Select, SimpleGrid, Stack, Text } from "@mantine/core";
import { DEFAULT_FIELDS, type DefaultField, defaultFromText, defaultToText } from "../../../lib/configSets";
import { SectionCard } from "../../../components/common";
import { OWN, type SetTabProps } from "./types";

const GROUPS: { title: string; platforms: DefaultField["platforms"] }[] = [
  { title: "Phones and routers", platforms: "both" },
  { title: "Phones", platforms: "android" },
  { title: "Routers", platforms: "openwrt" },
];

export function DefaultsTab({ draft, onChange, canEdit }: SetTabProps) {
  return (
    <Stack gap="md">
      <Text size="sm" c="dimmed">
        A value chosen here is forced on every device of the set and in every profile, the device's own ones too. "Device's own" leaves it to each device.
      </Text>
      {GROUPS.map((g) => (
        <SectionCard key={g.platforms} title={g.title}>
          <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md" verticalSpacing="sm">
            {DEFAULT_FIELDS.filter((f) => f.platforms === g.platforms).map((f) => {
              const value = defaultToText(draft.defaults, f.key);
              return (
                <Select
                  key={f.key}
                  label={
                    <Group gap={6} component="span">
                      {f.label}
                      {value !== OWN && (
                        <Badge size="xs" variant="light" tt="none" component="span">
                          forced
                        </Badge>
                      )}
                    </Group>
                  }
                  description={f.help}
                  data={[{ value: OWN, label: "Device's own" }, ...f.options]}
                  value={value}
                  onChange={(v) => onChange({ ...draft, defaults: defaultFromText(draft.defaults, f.key, v ?? OWN) })}
                  allowDeselect={false}
                  readOnly={!canEdit}
                  aria-label={f.label}
                />
              );
            })}
          </SimpleGrid>
        </SectionCard>
      ))}
    </Stack>
  );
}
