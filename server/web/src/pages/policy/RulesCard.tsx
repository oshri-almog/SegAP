/*
 * The rules in order (the first that matches a new connection decides): each with its switch, allow or deny, from,
 * to and ports in words, and the buttons to move, edit, duplicate and delete it. Read-only for who can't edit.
 */
import { ActionIcon, Badge, Button, Group, Stack, Switch, Table, Text, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconArrowDown, IconArrowUp, IconCopy, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { POLICY_MAX_RULES, type Policy, type PolicyRule, type PolicyTargetOption } from "@segap/shared";
import { useState } from "react";
import { Empty, SectionCard } from "../../components/common";
import { duplicateRule, emptyRule, moveItem, portsText } from "../../lib/policy";
import { RuleEditor } from "./RuleEditor";
import { TargetList } from "./TargetPicker";

/** The rules as a table; without [onChange] read-only (a revision from the history). */
export function RulesTable({
  rules,
  optionsByValue,
  onChange,
  onEdit,
  highlight,
}: {
  rules: PolicyRule[];
  optionsByValue: Map<string, PolicyTargetOption>;
  onChange?: (rules: PolicyRule[]) => void;
  onEdit?: (i: number) => void;
  /** Rule ids to mark (the one a test of access found). */
  highlight?: string | null;
}) {
  const canEdit = !!onChange;
  const confirmDelete = (i: number) => {
    const r = rules[i]!;
    modals.openConfirmModal({
      title: `Delete rule ${i + 1}${r.name ? ` "${r.name}"` : ""}?`,
      children: <Text size="sm">It leaves your draft; nothing changes on the devices until the policy is saved and applied.</Text>,
      labels: { confirm: "Delete", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => onChange?.(rules.filter((_, j) => j !== i)),
    });
  };
  return (
    <Table.ScrollContainer minWidth={760}>
      <Table verticalSpacing={8} horizontalSpacing="xs" striped highlightOnHover>
        <Table.Thead>
          <Table.Tr>
            <Table.Th w={36}>#</Table.Th>
            <Table.Th w={54}>On</Table.Th>
            <Table.Th>Rule</Table.Th>
            <Table.Th>From</Table.Th>
            <Table.Th>To</Table.Th>
            <Table.Th>Ports</Table.Th>
            {canEdit && <Table.Th w={150} />}
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rules.map((r, i) => (
            <Table.Tr
              key={r.id}
              style={{
                opacity: r.enabled ? 1 : 0.55,
                outline: highlight === r.id ? "2px solid var(--mantine-color-blue-5)" : undefined,
                outlineOffset: -2,
              }}
            >
              <Table.Td>
                <Text size="sm" c="dimmed">
                  {i + 1}
                </Text>
              </Table.Td>
              <Table.Td>
                <Switch
                  size="sm"
                  checked={r.enabled}
                  disabled={!canEdit}
                  onChange={(e) => onChange?.(rules.map((x, j) => (j === i ? { ...x, enabled: e.currentTarget.checked } : x)))}
                  aria-label={`Rule ${i + 1} on`}
                />
              </Table.Td>
              <Table.Td>
                <Stack gap={2}>
                  <Group gap={6} wrap="nowrap">
                    <Badge size="sm" variant="light" color={r.action === "allow" ? "teal" : "red"} w={52} style={{ flexShrink: 0 }}>
                      {r.action}
                    </Badge>
                    <Text size="sm" fw={500}>
                      {r.name || <Text span c="dimmed" inherit>{r.id}</Text>}
                    </Text>
                  </Group>
                  {r.comment && (
                    <Text size="xs" c="dimmed" lineClamp={2}>
                      {r.comment}
                    </Text>
                  )}
                  {!r.enabled && (
                    <Text size="xs" c="dimmed">
                      Off: kept, but decides nothing
                    </Text>
                  )}
                </Stack>
              </Table.Td>
              <Table.Td>
                <TargetList values={r.src} optionsByValue={optionsByValue} />
              </Table.Td>
              <Table.Td>
                <TargetList values={r.dst} optionsByValue={optionsByValue} />
              </Table.Td>
              <Table.Td>
                <Tooltip label={r.ports.join(", ")} withArrow openDelay={300}>
                  <Text size="sm">{portsText(r.ports)}</Text>
                </Tooltip>
              </Table.Td>
              {canEdit && (
                <Table.Td>
                  <Group gap={0} wrap="nowrap" justify="flex-end">
                    <Tooltip label="Move up" withArrow>
                      <ActionIcon variant="subtle" color="gray" disabled={i === 0} onClick={() => onChange(moveItem(rules, i, -1))} aria-label={`Move rule ${i + 1} up`}>
                        <IconArrowUp size={16} />
                      </ActionIcon>
                    </Tooltip>
                    <Tooltip label="Move down" withArrow>
                      <ActionIcon variant="subtle" color="gray" disabled={i === rules.length - 1} onClick={() => onChange(moveItem(rules, i, 1))} aria-label={`Move rule ${i + 1} down`}>
                        <IconArrowDown size={16} />
                      </ActionIcon>
                    </Tooltip>
                    <Tooltip label="Edit" withArrow>
                      <ActionIcon variant="subtle" color="gray" onClick={() => onEdit?.(i)} aria-label={`Edit rule ${i + 1}`}>
                        <IconPencil size={16} />
                      </ActionIcon>
                    </Tooltip>
                    <Tooltip label="Duplicate" withArrow>
                      <ActionIcon
                        variant="subtle"
                        color="gray"
                        disabled={rules.length >= POLICY_MAX_RULES}
                        onClick={() => onChange(duplicateRule(rules, i))}
                        aria-label={`Duplicate rule ${i + 1}`}
                      >
                        <IconCopy size={16} />
                      </ActionIcon>
                    </Tooltip>
                    <Tooltip label="Delete" withArrow>
                      <ActionIcon variant="subtle" color="red" onClick={() => confirmDelete(i)} aria-label={`Delete rule ${i + 1}`}>
                        <IconTrash size={16} />
                      </ActionIcon>
                    </Tooltip>
                  </Group>
                </Table.Td>
              )}
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

export function RulesCard({
  policy,
  onChange,
  canEdit,
  options,
  optionsByValue,
  highlight,
}: {
  policy: Policy;
  onChange: (p: Policy) => void;
  canEdit: boolean;
  options: PolicyTargetOption[];
  optionsByValue: Map<string, PolicyTargetOption>;
  highlight?: string | null;
}) {
  // the rule open in the editor: its index, or -1 for a new one
  const [editing, setEditing] = useState<number | null>(null);
  const rules = policy.rules;
  const setRules = (next: PolicyRule[]) => onChange({ ...policy, rules: next });
  const editingRule = editing === null ? null : editing === -1 ? emptyRule(rules) : rules[editing] ?? null;
  return (
    <SectionCard
      title={`Rules (${rules.length})`}
      actions={
        canEdit && (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setEditing(-1)} disabled={rules.length >= POLICY_MAX_RULES}>
            Add rule
          </Button>
        )
      }
    >
      <Text size="xs" c="dimmed" mb="xs">
        Checked from the top: the first rule that matches a new connection allows or denies it, and replies always pass. Where no rule matches, each
        network's own settings decide (can reach, internet, tailnet access, devices see each other).
      </Text>
      {rules.length === 0 ? (
        <Empty title="No rules">Every network works as it is configured on its phone or router. Add a rule to allow or deny something on top of that.</Empty>
      ) : (
        <RulesTable rules={rules} optionsByValue={optionsByValue} onChange={canEdit ? setRules : undefined} onEdit={setEditing} highlight={highlight} />
      )}
      {editingRule && (
        <RuleEditor
          rule={editingRule}
          isNew={editing === -1}
          options={options}
          optionsByValue={optionsByValue}
          sets={Object.keys(policy.sets)}
          onClose={() => setEditing(null)}
          onDone={(r) => {
            setRules(editing === -1 ? [...rules, r] : rules.map((x, j) => (j === editing ? r : x)));
            setEditing(null);
          }}
        />
      )}
    </SectionCard>
  );
}
