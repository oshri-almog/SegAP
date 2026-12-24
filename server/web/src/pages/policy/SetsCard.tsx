/*
 * The policy's named sets: a list of targets with a name (set:printers), which rules and other sets name. Renaming
 * a set renames it where it is used; a set still in use can't be deleted.
 */
import { ActionIcon, Button, Group, Modal, Stack, Table, Text, TextInput, Tooltip } from "@mantine/core";
import { IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { POLICY_MAX_SETS, type Policy, type PolicyTargetOption } from "@segap/shared";
import { useState } from "react";
import { Empty, SectionCard } from "../../components/common";
import { NAME_RE, renameSet, setUsers } from "../../lib/policy";
import { TargetList, TargetPicker } from "./TargetPicker";

function SetDialog({
  policy,
  name: original,
  options,
  optionsByValue,
  onClose,
  onDone,
}: {
  policy: Policy;
  /** null: a new set. */
  name: string | null;
  options: PolicyTargetOption[];
  optionsByValue: Map<string, PolicyTargetOption>;
  onClose: () => void;
  onDone: (p: Policy) => void;
}) {
  const [name, setName] = useState(original ?? "");
  const [members, setMembers] = useState<string[]>(original ? [...(policy.sets[original] ?? [])] : []);
  const sets = Object.keys(policy.sets);
  const nameError =
    name === "" ? null : !NAME_RE.test(name) ? "Lowercase letters, digits and dashes (printers, kids-tablets)" : name !== original && sets.includes(name) ? "There is a set with that name" : null;
  const usedBy = original ? setUsers(policy, original) : null;
  return (
    <Modal opened onClose={onClose} title={original ? `Edit set ${original}` : "Add a set"} size="lg">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!name || nameError) return;
          let next = original ? renameSet(policy, original, name) : policy;
          next = { ...next, sets: { ...next.sets, [name]: members } };
          onDone(next);
        }}
      >
        <Stack gap="sm">
          <TextInput
            label="Name"
            description={`Rules name it as set:${name || "<name>"}`}
            placeholder="printers"
            value={name}
            onChange={(e) => setName(e.currentTarget.value.toLowerCase())}
            error={nameError}
            maxLength={32}
            required
            data-autofocus
          />
          <TargetPicker
            label="Members"
            description="Anything a rule can name, other sets too"
            value={members}
            onChange={setMembers}
            options={options}
            optionsByValue={optionsByValue}
            sets={sets}
            self={original ?? name}
          />
          {usedBy && name !== original && (usedBy.rules.length > 0 || usedBy.sets.length > 0) && (
            <Text size="xs" c="dimmed">
              Renaming it renames it in {usedBy.rules.length} rule{usedBy.rules.length === 1 ? "" : "s"}
              {usedBy.sets.length > 0 ? ` and ${usedBy.sets.length} other set${usedBy.sets.length === 1 ? "" : "s"}` : ""} too.
            </Text>
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!name || !!nameError}>
              {original ? "Done" : "Add set"}
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

export function SetsCard({
  policy,
  onChange,
  canEdit,
  options,
  optionsByValue,
}: {
  policy: Policy;
  onChange: (p: Policy) => void;
  canEdit: boolean;
  options: PolicyTargetOption[];
  optionsByValue: Map<string, PolicyTargetOption>;
}) {
  const [editing, setEditing] = useState<string | null | undefined>(undefined);
  const names = Object.keys(policy.sets).sort();
  const remove = (name: string) => {
    const { [name]: _gone, ...rest } = policy.sets;
    onChange({ ...policy, sets: rest });
  };
  return (
    <SectionCard
      title={`Named sets (${names.length})`}
      actions={
        canEdit && (
          <Button size="xs" variant="light" leftSection={<IconPlus size={14} />} onClick={() => setEditing(null)} disabled={names.length >= POLICY_MAX_SETS}>
            Add set
          </Button>
        )
      }
    >
      {names.length === 0 ? (
        <Empty title="No sets">A set names a list of targets once (printers, family...), so several rules can use it as set:name.</Empty>
      ) : (
        <Table verticalSpacing={6} horizontalSpacing="xs">
          <Table.Tbody>
            {names.map((n) => {
              const users = setUsers(policy, n);
              const inUse = users.rules.length + users.sets.length;
              return (
                <Table.Tr key={n}>
                  <Table.Td w={130} style={{ verticalAlign: "top" }}>
                    <Text size="sm" ff="monospace">
                      set:{n}
                    </Text>
                    <Text size="xs" c="dimmed">
                      {inUse === 0 ? "not used" : `used by ${[users.rules.length ? `${users.rules.length} rule${users.rules.length === 1 ? "" : "s"}` : "", users.sets.length ? `${users.sets.length} set${users.sets.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ")}`}
                    </Text>
                  </Table.Td>
                  <Table.Td>
                    <TargetList values={policy.sets[n] ?? []} optionsByValue={optionsByValue} empty="empty" />
                  </Table.Td>
                  {canEdit && (
                    <Table.Td w={70} style={{ verticalAlign: "top" }}>
                      <Group gap={2} wrap="nowrap">
                        <Tooltip label="Edit" withArrow>
                          <ActionIcon variant="subtle" color="gray" onClick={() => setEditing(n)} aria-label={`Edit set ${n}`}>
                            <IconPencil size={16} />
                          </ActionIcon>
                        </Tooltip>
                        <Tooltip label={inUse ? "Still used: take it out of the rules and sets first" : "Delete"} withArrow>
                          <ActionIcon variant="subtle" color="red" disabled={inUse > 0} onClick={() => remove(n)} aria-label={`Delete set ${n}`}>
                            <IconTrash size={16} />
                          </ActionIcon>
                        </Tooltip>
                      </Group>
                    </Table.Td>
                  )}
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
      )}
      {editing !== undefined && (
        <SetDialog
          policy={policy}
          name={editing}
          options={options}
          optionsByValue={optionsByValue}
          onClose={() => setEditing(undefined)}
          onDone={(p) => {
            onChange(p);
            setEditing(undefined);
          }}
        />
      )}
    </SectionCard>
  );
}
