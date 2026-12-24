/*
 * Picks a rule's sources or destinations (or a set's members): the targets the server lists (GET /policy/targets),
 * grouped and searchable by name, address or MAC, and typed ones (host:, client:, tag:, group:, user:, set:)
 * checked before they are added. The pills show the target's name; its value is in the tooltip.
 */
import { Group, Pill, Stack, TagsInput, Text, Tooltip, type ComboboxItem, type ComboboxParsedItem, type OptionsFilter } from "@mantine/core";
import type { PolicyTargetOption } from "@segap/shared";
import { useMemo, useState, type ReactNode } from "react";
import { addTargets, targetDetail, targetLabel } from "../../lib/policy";

/** The options for the dropdown: the server's groups in their order, then the policy's sets. */
function pickerData(options: PolicyTargetOption[], sets: string[], self: string | undefined) {
  const groups = new Map<string, { value: string; label: string }[]>();
  for (const o of options) {
    const list = groups.get(o.group) ?? [];
    list.push({ value: o.value, label: o.label });
    groups.set(o.group, list);
  }
  const named = sets.filter((s) => s !== self).map((s) => ({ value: `set:${s}`, label: `Set ${s}` }));
  if (named.length > 0) groups.set("Named sets", named);
  return [...groups].map(([group, items]) => ({ group, items }));
}

export function TargetPicker({
  label,
  description,
  value,
  onChange,
  options,
  optionsByValue,
  sets,
  self,
  disabled,
  placeholder = "Pick or type…",
  error: outerError,
  required,
  maxTags,
}: {
  label: ReactNode;
  description?: ReactNode;
  value: string[];
  onChange: (v: string[]) => void;
  options: PolicyTargetOption[];
  optionsByValue: Map<string, PolicyTargetOption>;
  /** The policy's set names. */
  sets: string[];
  /** The set being edited (it can't contain itself). */
  self?: string;
  disabled?: boolean;
  placeholder?: string;
  error?: string | null;
  required?: boolean;
  /** At most this many (who-reaches-what takes one). */
  maxTags?: number;
}) {
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const data = useMemo(() => pickerData(options, sets, self), [options, sets, self]);

  const filter: OptionsFilter = ({ options: list, search: q, limit }) => {
    const needle = q.trim().toLowerCase();
    const match = (o: ComboboxItem) => {
      if (!needle) return true;
      const v = String(o.value);
      return `${o.label} ${v} ${optionsByValue.get(v)?.detail ?? ""}`.toLowerCase().includes(needle);
    };
    const out: ComboboxParsedItem[] = [];
    let n = 0;
    for (const item of list) {
      if (n >= limit) break;
      if ("group" in item) {
        const items = item.items.filter(match).slice(0, limit - n);
        if (items.length > 0) {
          out.push({ ...item, items });
          n += items.length;
        }
      } else if (match(item)) {
        out.push(item);
        n++;
      }
    }
    return out;
  };

  return (
    <TagsInput
      label={label}
      description={description}
      required={required}
      placeholder={value.length === 0 ? placeholder : undefined}
      data={data}
      value={value}
      searchValue={search}
      onSearchChange={(s) => {
        setSearch(s);
        if (s) setError(null);
      }}
      onChange={(next) => {
        const added = next.filter((t) => !value.includes(t));
        const r = addTargets(value, next, sets, self);
        setError(r.error);
        // what was refused stays in the box, to be corrected
        if (r.error && added.length === 1 && !r.value.includes(added[0]!)) setSearch(added[0]!);
        onChange(r.value);
      }}
      filter={filter}
      limit={200}
      maxDropdownHeight={320}
      disabled={disabled}
      acceptValueOnBlur={false}
      maxTags={maxTags}
      error={error ?? outerError ?? undefined}
      renderOption={({ option }) => {
        const v = String(option.value);
        const detail = optionsByValue.get(v)?.detail;
        return (
          <Stack gap={0}>
            <Text size="sm">{"label" in option ? String((option as ComboboxItem).label) : v}</Text>
            {detail && (
              <Text size="xs" c="dimmed">
                {detail}
              </Text>
            )}
          </Stack>
        );
      }}
      renderPill={({ value: v, onRemove, disabled: off }) => (
        <Tooltip label={[v, targetDetail(v ?? "", optionsByValue)].filter(Boolean).join(" · ")} withArrow openDelay={300}>
          <Pill withRemoveButton={!off} onRemove={onRemove} removeButtonProps={{ "aria-label": `Remove ${targetLabel(v ?? "", optionsByValue)}` }}>
            {targetLabel(v ?? "", optionsByValue)}
          </Pill>
        </Tooltip>
      )}
    />
  );
}

/** Targets as small read-only badges ("Crew (every device)", "The internet"). */
export function TargetList({ values, optionsByValue, empty = "nothing" }: { values: string[]; optionsByValue: Map<string, PolicyTargetOption>; empty?: string }) {
  if (values.length === 0) {
    return (
      <Text size="sm" c="dimmed" span>
        {empty}
      </Text>
    );
  }
  return (
    <Group gap={4} wrap="wrap">
      {values.map((v) => (
        <Tooltip key={v} label={[v, targetDetail(v, optionsByValue)].filter(Boolean).join(" · ")} withArrow openDelay={300}>
          <Pill size="sm">{targetLabel(v, optionsByValue)}</Pill>
        </Tooltip>
      ))}
    </Group>
  );
}
