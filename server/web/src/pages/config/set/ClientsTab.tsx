/*
 * A set's client controls: MACs blocked on every device (with a label), and fixed addresses for known clients: a
 * network of the set and a host number (2-99 or 201-254, outside the DHCP pool), the same on every device, in that
 * device's subnet for the network.
 */
import { ActionIcon, Button, Group, Modal, NumberInput, Select, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { IconBan, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { fixedClientSchema, type FixedClient } from "@segap/shared";
import { useState } from "react";
import { DataTable } from "../../../components/DataTable";
import { Empty, Hint, Mono, SectionCard } from "../../../components/common";
import { normalizeMac } from "../../../lib/ipv4";
import type { SetTabProps } from "./types";

const MAC_HINT = "a MAC like 0E:5E:A1:00:7C:31";

function FixedModal({ draft, initial, onClose, onSave }: { draft: SetTabProps["draft"]; initial: FixedClient | null; onClose: () => void; onSave: (f: FixedClient) => void }) {
  const [f, setF] = useState<FixedClient>(initial ?? { mac: "", network: draft.networks[0]?.id ?? "", host: 20, label: "" });
  const others = draft.clients.fixed.filter((x) => x !== initial);
  const mac = normalizeMac(f.mac);
  const parsed = fixedClientSchema.safeParse({ ...f, mac: f.mac.trim(), label: f.label.trim() });
  const problem =
    f.mac === ""
      ? null
      : !mac
        ? `Enter ${MAC_HINT}`
        : !parsed.success
          ? parsed.error.issues[0]?.message ?? "Not valid"
          : others.some((x) => normalizeMac(x.mac) === mac)
            ? "This client already has a fixed address"
            : others.some((x) => x.network === f.network && x.host === f.host)
              ? "Another client has this host number in this network"
              : null;
  return (
    <Modal opened onClose={onClose} title={initial ? "Edit fixed address" : "Add fixed address"}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem && parsed.success) onSave(parsed.data);
        }}
      >
        <Stack gap="sm">
          <TextInput label="Client MAC" placeholder="0E:5E:A1:00:7C:31" value={f.mac} onChange={(e) => setF({ ...f, mac: e.currentTarget.value })} ff="monospace" data-autofocus />
          <Select
            label="Network"
            data={draft.networks.map((n) => ({ value: n.id!, label: n.name }))}
            value={f.network}
            onChange={(v) => setF({ ...f, network: v ?? "" })}
            allowDeselect={false}
          />
          <NumberInput
            label="Host number"
            description="The last number of its address, the same on every device: 2-99 or 201-254 (.100-.200 is the DHCP pool)."
            min={2}
            max={254}
            allowDecimal={false}
            value={f.host}
            onChange={(v) => setF({ ...f, host: typeof v === "number" ? v : Number(v) || 0 })}
            w={200}
          />
          <TextInput label="Label (optional)" placeholder="Dock printer" value={f.label} onChange={(e) => setF({ ...f, label: e.currentTarget.value })} maxLength={64} />
          {problem && (
            <Text size="sm" c="red">
              {problem}
            </Text>
          )}
          <Hint>Phones use a random MAC per network: copy it from a device's hotspot clients after it connected once.</Hint>
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!!problem || !parsed.success}>
              {initial ? "Apply" : "Add"}
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

export function ClientsTab({ draft, onChange, canEdit }: SetTabProps) {
  const [mac, setMac] = useState("");
  const [label, setLabel] = useState("");
  const [editing, setEditing] = useState<{ fixed: FixedClient | null } | null>(null);
  const normalized = normalizeMac(mac);
  const already = normalized !== null && draft.clients.blocked.some((b) => normalizeMac(b.mac) === normalized);
  const error = mac === "" ? null : normalized === null ? `Enter ${MAC_HINT}` : already ? "Already blocked" : null;
  const netName = (id: string) => draft.networks.find((n) => n.id === id)?.name ?? "deleted network";
  const setClients = (c: Partial<SetTabProps["draft"]["clients"]>) => onChange({ ...draft, clients: { ...draft.clients, ...c } });

  const block = () => {
    if (!normalized || already) return;
    setClients({ blocked: [...draft.clients.blocked, { mac: mac.trim().toUpperCase().replace(/-/g, ":"), label: label.trim() }] });
    setMac("");
    setLabel("");
  };

  return (
    <Stack gap="md">
      <SectionCard title={`Blocked clients (${draft.clients.blocked.length})`}>
        <Stack gap="sm">
          <Text size="sm" c="dimmed">
            Blocked clients can't join any network of any device that follows the set. A device's own blocked list stays as it is.
          </Text>
          {canEdit && (
            <Group align="flex-end" gap="sm" wrap="wrap">
              <TextInput label="Block a client by MAC" placeholder="0E:5E:A1:00:7C:31" value={mac} onChange={(e) => setMac(e.currentTarget.value)} error={error} ff="monospace" w={240} />
              <TextInput label="Label (optional)" placeholder="Lost tablet" value={label} onChange={(e) => setLabel(e.currentTarget.value)} maxLength={64} w={220} mb={error ? 22 : 0} />
              <Button leftSection={<IconBan size={14} />} disabled={!normalized || already || draft.clients.blocked.length >= 256} onClick={block} mb={error ? 22 : 0}>
                Block
              </Button>
            </Group>
          )}
          <DataTable
            data={draft.clients.blocked}
            rowKey={(b) => b.mac}
            minWidth={420}
            initialSort={{ key: "mac", dir: "asc" }}
            empty={<Empty title="No blocked clients">Block a client to keep it off every device of the set.</Empty>}
            columns={[
              { key: "mac", header: "MAC", sort: (b) => b.mac, render: (b) => <Mono>{b.mac}</Mono> },
              {
                key: "label",
                header: "Label",
                sort: (b) => b.label,
                render: (b) =>
                  canEdit ? (
                    <TextInput
                      size="xs"
                      value={b.label}
                      aria-label={`Label of ${b.mac}`}
                      maxLength={64}
                      onChange={(e) => setClients({ blocked: draft.clients.blocked.map((x) => (x === b ? { ...x, label: e.currentTarget.value } : x)) })}
                    />
                  ) : (
                    <Text size="sm">{b.label || "—"}</Text>
                  ),
              },
              {
                key: "actions",
                header: "",
                align: "right",
                render: (b) =>
                  canEdit && (
                    <Tooltip label="Unblock" withArrow>
                      <ActionIcon variant="subtle" color="red" onClick={() => setClients({ blocked: draft.clients.blocked.filter((x) => x !== b) })} aria-label={`Unblock ${b.mac}`}>
                        <IconTrash size={16} />
                      </ActionIcon>
                    </Tooltip>
                  ),
              },
            ]}
          />
        </Stack>
      </SectionCard>

      <SectionCard
        title={`Fixed addresses (${draft.clients.fixed.length})`}
        actions={
          canEdit ? (
            <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setEditing({ fixed: null })} disabled={draft.networks.length === 0}>
              Add fixed address
            </Button>
          ) : undefined
        }
      >
        <Stack gap="sm">
          <Text size="sm" c="dimmed">
            A known client gets the same host number on every device, in that device's subnet for the network. It replaces a fixed address of the same MAC a
            device has of its own.
          </Text>
          {draft.networks.length === 0 && <Hint>Add a network to the set first: a fixed address is on one of the set's networks.</Hint>}
          <DataTable
            data={draft.clients.fixed}
            rowKey={(f) => f.mac}
            minWidth={560}
            initialSort={{ key: "net", dir: "asc" }}
            empty={<Empty title="No fixed addresses">Give a printer or a camera the same address on every device.</Empty>}
            columns={[
              { key: "mac", header: "MAC", sort: (f) => f.mac, render: (f) => <Mono>{f.mac}</Mono> },
              { key: "net", header: "Network", sort: (f) => netName(f.network), render: (f) => netName(f.network) },
              { key: "host", header: "Host", align: "right", sort: (f) => f.host, render: (f) => <Mono>.{f.host}</Mono> },
              { key: "label", header: "Label", sort: (f) => f.label, render: (f) => f.label || <Text size="sm" c="dimmed">—</Text> },
              {
                key: "actions",
                header: "",
                align: "right",
                render: (f) =>
                  canEdit && (
                    <Group gap={4} justify="flex-end" wrap="nowrap">
                      <ActionIcon variant="subtle" onClick={() => setEditing({ fixed: f })} aria-label={`Edit ${f.mac}`}>
                        <IconPencil size={16} />
                      </ActionIcon>
                      <ActionIcon variant="subtle" color="red" onClick={() => setClients({ fixed: draft.clients.fixed.filter((x) => x !== f) })} aria-label={`Remove ${f.mac}`}>
                        <IconTrash size={16} />
                      </ActionIcon>
                    </Group>
                  ),
              },
            ]}
          />
        </Stack>
      </SectionCard>
      {editing && (
        <FixedModal
          draft={draft}
          initial={editing.fixed}
          onClose={() => setEditing(null)}
          onSave={(f) => {
            const rest = draft.clients.fixed.filter((x) => x !== editing.fixed);
            setClients({ fixed: [...rest, f] });
            setEditing(null);
          }}
        />
      )}
    </Stack>
  );
}
