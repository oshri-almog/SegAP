/*
 * A set's HaLow unit defaults: a partial HaLowRouter configuration by key path, picked from the firmware's fields
 * (shared HLR_FIELDS). Not offered, with why: the HaLow network's keys (a network job changes them, every station
 * with its AP), per-unit keys (hostname, admin and rescue passwords: a rotation job), and the mesh keys halow.mesh_*
 * (a mesh owns them: Global config → HaLow networks and meshes). Secrets it may carry are kept encrypted.
 */
import { ActionIcon, Badge, Button, Collapse, Group, NumberInput, PasswordInput, Select, Stack, Switch, TagsInput, Text, TextInput, Tooltip } from "@mantine/core";
import { IconPlus, IconTrash } from "@tabler/icons-react";
import { HLR_SECTIONS, SECRET_MASK, getPath, leafPaths, type HlrField } from "@segap/shared";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { Empty, Hint, SectionCard } from "../../../components/common";
import { SET_HALOW_SECRETS, halowDefaultValue, setHalowFields, setHalowProblem, withoutPath } from "../../../lib/configSets";
import { setIn } from "../../nodes/NodeConfigForm";
import type { SetTabProps } from "./types";

const FIELDS = setHalowFields();
const BY_PATH = new Map(FIELDS.allowed.map((f) => [f.path, f]));

function ValueInput({ f, value, onChange, readOnly }: { f: HlrField; value: unknown; onChange: (v: unknown) => void; readOnly: boolean }) {
  const common = { "aria-label": f.label, readOnly, size: "xs" as const };
  switch (f.kind) {
    case "bool":
      return <Switch checked={value === true} onChange={(e) => !readOnly && onChange(e.currentTarget.checked)} aria-label={f.label} />;
    case "enum": {
      const data = (f.options ?? []).map((o) => ({ value: String(o.value), label: o.label }));
      return <Select {...common} data={data} value={value === undefined || value === null ? null : String(value)} onChange={(x) => x !== null && onChange(f.numeric ? Number(x) : x)} allowDeselect={false} w={240} />;
    }
    case "int":
    case "number":
      return <NumberInput {...common} value={typeof value === "number" ? value : ""} min={f.min} max={f.max} allowDecimal={f.kind === "number"} onChange={(x) => typeof x === "number" && onChange(x)} w={160} />;
    case "cidrs":
      return <TagsInput {...common} value={Array.isArray(value) ? value.map(String) : []} maxTags={f.max} splitChars={[",", " "]} onChange={(x) => onChange(x.map((c) => c.trim()).filter(Boolean))} w={320} />;
    case "secret": {
      const masked = value === SECRET_MASK;
      return (
        <PasswordInput
          {...common}
          value={masked ? "" : typeof value === "string" ? value : ""}
          placeholder={masked ? "•••••• (unchanged)" : "none"}
          onChange={(e) => onChange(e.currentTarget.value === "" && masked ? SECRET_MASK : e.currentTarget.value)}
          maxLength={f.maxLen}
          autoComplete="new-password"
          w={260}
        />
      );
    }
    default:
      return <TextInput {...common} value={typeof value === "string" ? value : value === undefined || value === null ? "" : String(value)} maxLength={f.maxLen} onChange={(e) => onChange(e.currentTarget.value)} ff={f.kind === "ip" || f.kind === "mac" ? "monospace" : undefined} w={260} />;
  }
}

export function HalowTab({ draft, onChange, canEdit }: SetTabProps) {
  const [showForbidden, setShowForbidden] = useState(false);
  const config = draft.halow.config;
  const leaves = useMemo(() => [...leafPaths(config).keys()].sort(), [config]);
  const setConfig = (c: Record<string, unknown>) => onChange({ ...draft, halow: { config: c } });
  const options = HLR_SECTIONS.map((s) => ({
    group: s.label,
    items: FIELDS.allowed.filter((f) => f.section === s.id && !leaves.includes(f.path)).map((f) => ({ value: f.path, label: `${f.label} (${f.path})` })),
  })).filter((g) => g.items.length > 0);

  return (
    <Stack gap="md">
      <Text size="sm" c="dimmed">
        The HaLowRouter settings every unit of the set gets. Units that differ are changed by a job, two at a time, each change with a revert timer; a unit in another
        job, offline or read-only waits.
      </Text>
      {canEdit && (
        <Select
          label="Add a setting"
          placeholder="Search the HaLowRouter settings"
          data={options}
          value={null}
          onChange={(path) => {
            const f = path ? BY_PATH.get(path) : undefined;
            if (f) setConfig(setIn(config, f.path, halowDefaultValue(f)));
          }}
          searchable
          nothingFoundMessage="No such setting (or a set may not set it)"
          maw={520}
          leftSection={<IconPlus size={14} />}
        />
      )}
      <SectionCard title={`Settings the set gives every unit (${leaves.length})`}>
        {leaves.length === 0 ? (
          <Empty title="No HaLow settings">The units keep their own configuration. Add a setting, for example NTP server or Upstream DNS 1.</Empty>
        ) : (
          <Stack gap="xs">
            {leaves.map((path) => {
              const f = BY_PATH.get(path);
              const problem = setHalowProblem(path);
              return (
                <Group key={path} gap="sm" wrap="nowrap" align="center" justify="space-between">
                  <Stack gap={0} style={{ minWidth: 0, flex: 1 }}>
                    <Group gap={6}>
                      <Text size="sm" fw={500}>
                        {f?.label ?? path}
                      </Text>
                      {SET_HALOW_SECRETS.includes(path) && (
                        <Badge size="xs" variant="outline" color="gray" tt="none">
                          kept encrypted
                        </Badge>
                      )}
                    </Group>
                    <Text size="xs" c={problem ? "red" : "dimmed"} ff="monospace">
                      {path}
                      {problem ? `: ${problem}` : ""}
                    </Text>
                  </Stack>
                  {f ? (
                    <ValueInput f={f} value={getPath(config, path)} onChange={(v) => setConfig(setIn(config, path, v))} readOnly={!canEdit} />
                  ) : (
                    <Text size="sm" ff="monospace">
                      {JSON.stringify(getPath(config, path))}
                    </Text>
                  )}
                  {canEdit && (
                    <Tooltip label="Remove from the set (units keep the value they have)" withArrow>
                      <ActionIcon variant="subtle" color="red" onClick={() => setConfig(withoutPath(config, path))} aria-label={`Remove ${path}`}>
                        <IconTrash size={16} />
                      </ActionIcon>
                    </Tooltip>
                  )}
                </Group>
              );
            })}
          </Stack>
        )}
      </SectionCard>
      <Stack gap={4}>
        <Group gap="xs">
          <Button size="compact-sm" variant="subtle" onClick={() => setShowForbidden((o) => !o)}>
            {showForbidden ? "Hide" : "Show"} the settings a set can't give ({FIELDS.forbidden.length})
          </Button>
        </Group>
        <Collapse expanded={showForbidden}>
          <Stack gap={4}>
            <Hint>
              The HaLow network (mode, SSID, password, region, channel, width, its LAN) changes only with a network job, every station with its AP. The hostname
              and the admin and rescue passwords differ per unit: a rotation job makes new ones. The mesh keys belong to the mesh:{" "}
              <Link to="/config/halow">Global config → HaLow networks and meshes</Link>.
            </Hint>
            {FIELDS.forbidden.map(({ field, why }) => (
              <Group key={field.path} gap={6} wrap="nowrap">
                <Badge size="sm" variant="light" color="gray" ff="monospace" tt="none">
                  {field.path}
                </Badge>
                <Text size="xs" c="dimmed">
                  {why}
                </Text>
              </Group>
            ))}
          </Stack>
        </Collapse>
      </Stack>
    </Stack>
  );
}
