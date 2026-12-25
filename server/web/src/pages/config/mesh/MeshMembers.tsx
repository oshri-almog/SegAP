/*
 * A mesh's members: add HaLow units (only RC32 units on the Heltec build can mesh; the others say why), each a
 * gateway (its number 1-4 or the next free one, its priority) or a point (which gateway it prefers: automatic, 1-4 or
 * off; when it moves back to a better gateway; when it leaves a silent one), and with restricted peers the members it
 * may peer with.
 */
import { ActionIcon, Badge, Button, Group, MultiSelect, NumberInput, SegmentedControl, Select, Stack, Text, Tooltip } from "@mantine/core";
import { IconPlus, IconTrash } from "@tabler/icons-react";
import { MESH_MAX_PEERS, MESH_SELECT, type MeshMember, type NodeSummary } from "@segap/shared";
import { useState } from "react";
import { Link } from "react-router";
import { DataTable } from "../../../components/DataTable";
import { Dot, Empty, Hint } from "../../../components/common";
import { type MeshDraft, SELECT_LABELS, gatewayIp, gatewayNumbers, meshJoinProblem, newMember, withRole } from "../../../lib/meshes";

export function MeshMembers({
  draft,
  onChange,
  canEdit,
  nodes,
  otherMesh,
}: {
  draft: MeshDraft;
  onChange: (d: MeshDraft) => void;
  canEdit: boolean;
  nodes: NodeSummary[];
  /** The other mesh a unit is in, by node id. */
  otherMesh: Map<string, string>;
}) {
  const [adding, setAdding] = useState<string[]>([]);
  const [role, setRole] = useState<"gateway" | "point">("point");
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const members = draft.members;
  const numbers = gatewayNumbers(members);
  const inMesh = new Set(members.map((m) => m.nodeId));
  const setMember = (m: MeshMember) => onChange({ ...draft, members: members.map((x) => (x.nodeId === m.nodeId ? m : x)) });
  const nameOf = (id: string) => byId.get(id)?.name ?? "unknown unit";

  const candidates = nodes
    .filter((n) => !inMesh.has(n.id))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((n) => {
      const why = meshJoinProblem(n, otherMesh.get(n.id) ?? null);
      const extra = [n.board?.toUpperCase(), n.online ? null : "offline", n.manageable ? null : "read-only"].filter(Boolean).join(", ");
      return { value: n.id, label: why ? `${n.name}: ${why}` : `${n.name}${extra ? ` (${extra})` : ""}`, disabled: !!why };
    });

  const add = () => {
    let list = [...members];
    for (const id of adding) list = [...list, newMember(id, role, list)];
    onChange({ ...draft, members: list });
    setAdding([]);
  };

  const gwOptions = (m: MeshMember) => [
    { value: "", label: `Next free (${numbers.get(m.nodeId) ?? "?"})` },
    ...[1, 2, 3, 4].map((k) => ({ value: String(k), label: `${k}${[...numbers.entries()].some(([id, n]) => id !== m.nodeId && n === k) ? " (taken)" : ""}` })),
  ];

  return (
    <Stack gap="md">
      {canEdit && (
        <Group align="flex-end" gap="sm" wrap="wrap">
          <MultiSelect
            label="Add units"
            description="Only RC32 units can mesh; a unit is in one mesh at most."
            placeholder="Pick units"
            data={candidates}
            value={adding}
            onChange={setAdding}
            searchable
            clearable
            maxDropdownHeight={320}
            w={420}
          />
          <Stack gap={4}>
            <Text size="sm" fw={500}>
              As
            </Text>
            <SegmentedControl
              value={role}
              onChange={(v) => setRole(v as "gateway" | "point")}
              data={[
                { value: "gateway", label: "Gateway" },
                { value: "point", label: "Point" },
              ]}
            />
          </Stack>
          <Button leftSection={<IconPlus size={14} />} disabled={adding.length === 0} onClick={add}>
            Add
          </Button>
        </Group>
      )}
      <DataTable<MeshMember>
        data={members}
        rowKey={(m) => m.nodeId}
        itemsName="members"
        minWidth={980}
        initialSort={{ key: "role", dir: "asc" }}
        empty={<Empty title="No members yet">Add RC32 units: one to four gateways, and points.</Empty>}
        columns={[
          {
            key: "name",
            header: "Unit",
            sort: (m) => nameOf(m.nodeId).toLowerCase(),
            render: (m) => {
              const n = byId.get(m.nodeId);
              const why = n ? meshJoinProblem(n, otherMesh.get(m.nodeId) ?? null) : "not known to the server";
              return (
                <Stack gap={0}>
                  <Group gap={6} wrap="nowrap">
                    <Dot color={n?.online ? "teal" : "gray"} />
                    <Text component={Link} to={`/nodes/${m.nodeId}`} size="sm" fw={500} c="blue">
                      {nameOf(m.nodeId)}
                    </Text>
                  </Group>
                  {why && (
                    <Text size="xs" c="red">
                      {why}
                    </Text>
                  )}
                  {n && !n.manageable && (
                    <Text size="xs" c="orange">
                      read-only: the server can't change it
                    </Text>
                  )}
                </Stack>
              );
            },
          },
          {
            key: "role",
            header: "Role",
            sort: (m) => (m.role === "gateway" ? `0${numbers.get(m.nodeId) ?? 9}` : "1"),
            render: (m) => (
              <SegmentedControl
                size="xs"
                value={m.role}
                onChange={(v) => setMember(withRole(m, v as "gateway" | "point", members))}
                data={[
                  { value: "gateway", label: "Gateway" },
                  { value: "point", label: "Point" },
                ]}
                disabled={!canEdit}
              />
            ),
          },
          {
            key: "settings",
            header: "Settings",
            render: (m) =>
              m.role === "gateway" ? (
                <Group gap="xs" wrap="nowrap" align="flex-end">
                  <Select
                    size="xs"
                    label="Number"
                    data={gwOptions(m)}
                    value={m.gw ? String(m.gw) : ""}
                    onChange={(v) => setMember({ ...m, gw: v ? Number(v) : undefined })}
                    allowDeselect={false}
                    readOnly={!canEdit}
                    w={130}
                  />
                  <NumberInput
                    size="xs"
                    label="Priority"
                    min={1}
                    max={9}
                    allowDecimal={false}
                    value={m.prio ?? 5}
                    onChange={(v) => setMember({ ...m, prio: typeof v === "number" ? v : 5 })}
                    readOnly={!canEdit}
                    w={90}
                  />
                  <Tooltip label="Points prefer the lowest priority; its address in the mesh" withArrow>
                    <Text size="xs" c="dimmed" ff="monospace" mb={6}>
                      {gatewayIp(draft.subnet, numbers.get(m.nodeId) ?? 0) ?? ""}
                    </Text>
                  </Tooltip>
                </Group>
              ) : (
                <Group gap="xs" wrap="nowrap" align="flex-end">
                  <Select
                    size="xs"
                    label="Gateway choice"
                    data={MESH_SELECT.map((s) => ({ value: s, label: SELECT_LABELS[s]! }))}
                    value={m.select ?? "auto"}
                    onChange={(v) => setMember({ ...m, select: (v ?? "auto") as MeshMember["select"] })}
                    allowDeselect={false}
                    readOnly={!canEdit}
                    w={200}
                  />
                  <NumberInput
                    size="xs"
                    label="Failback (s)"
                    min={0}
                    max={3600}
                    allowDecimal={false}
                    value={m.failbackS ?? 60}
                    onChange={(v) => setMember({ ...m, failbackS: typeof v === "number" ? v : 60 })}
                    readOnly={!canEdit}
                    w={100}
                  />
                  <NumberInput
                    size="xs"
                    label="Leave a silent gateway (s)"
                    min={20}
                    max={600}
                    allowDecimal={false}
                    value={m.failS ?? 40}
                    onChange={(v) => setMember({ ...m, failS: typeof v === "number" ? v : 40 })}
                    readOnly={!canEdit}
                    w={170}
                  />
                </Group>
              ),
          },
          ...(draft.restrictPeers
            ? [{
                key: "peers",
                header: "Peers",
                render: (m: MeshMember) => (
                  <MultiSelect
                    size="xs"
                    aria-label={`Peers of ${nameOf(m.nodeId)}`}
                    data={members.filter((x) => x.nodeId !== m.nodeId).map((x) => ({ value: x.nodeId, label: nameOf(x.nodeId) }))}
                    value={m.peers ?? []}
                    onChange={(v) => setMember({ ...m, peers: v.slice(0, MESH_MAX_PEERS) })}
                    maxValues={MESH_MAX_PEERS}
                    readOnly={!canEdit}
                    placeholder="pick up to 4"
                    w={220}
                  />
                ),
              }]
            : []),
          {
            key: "actions",
            header: "",
            align: "right" as const,
            render: (m: MeshMember) =>
              canEdit && (
                <Tooltip label="Remove from the mesh (it keeps its configuration)" withArrow>
                  <ActionIcon
                    variant="subtle"
                    color="red"
                    aria-label={`Remove ${nameOf(m.nodeId)}`}
                    onClick={() =>
                      onChange({
                        ...draft,
                        members: members.filter((x) => x.nodeId !== m.nodeId).map((x) => (x.peers ? { ...x, peers: x.peers.filter((p) => p !== m.nodeId) } : x)),
                      })
                    }
                  >
                    <IconTrash size={16} />
                  </ActionIcon>
                </Tooltip>
              ),
          },
        ]}
      />
      <Group gap="xs">
        <Badge variant="light" tt="none">
          {members.filter((m) => m.role === "gateway").length} gateway(s)
        </Badge>
        <Badge variant="light" color="gray" tt="none">
          {members.filter((m) => m.role === "point").length} point(s)
        </Badge>
      </Group>
      <Hint>
        Failback: a point moves back to a better gateway once that one has had internet this long (0 = stay). A member removed from the mesh keeps its configuration;
        the server stops managing its mesh settings.
      </Hint>
    </Stack>
  );
}
