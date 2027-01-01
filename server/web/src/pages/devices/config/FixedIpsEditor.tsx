/* Fixed IPs (staticLeases) and blocked devices (blockedMacs): the app's Fixed IPs tab. */
import { ActionIcon, Button, Group, Modal, Select, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { IconBan, IconPencil, IconPlus, IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import { Empty, Hint, Mono } from "../../../components/basics";
import { DASH } from "../../../lib/format";
import { inSubnet, networkCidr, normalizeMac, parseIpv4 } from "../../../lib/ipv4";
import type { PhoneConfig, StaticLease } from "../../../lib/phoneConfig";
import type { HotspotClient } from "../../../lib/telemetry";
import { EditorTable } from "./EditorTable";
import { type EditorProps, hasMac, nounOf } from "./shared";
import { FromSetBadge } from "../../config/FromSetBadge";

/** The add/edit dialog's checks (FixedIpsTab / GroupEditScreen). */
export function leaseProblem(config: PhoneConfig, l: StaticLease, editingMac: string | null): string | null {
  const m = normalizeMac(l.mac);
  if (m === null) return "MAC must look like aa:bb:cc:dd:ee:ff";
  const g = config.groups.find((x) => x.id === l.groupId);
  if (!g) return "Pick a network";
  const ip = parseIpv4(l.ip);
  if (ip === null) return "Not a valid IPv4 address";
  const gw = parseIpv4(g.gateway);
  if (gw === null || !inSubnet(ip, gw, g.prefix)) return `Must be inside ${networkCidr(g.gateway, g.prefix)}`;
  if (l.ip === g.gateway) return "That's the gateway address";
  const others = config.staticLeases.filter((x) => normalizeMac(x.mac) !== normalizeMac(editingMac ?? ""));
  if (others.some((x) => normalizeMac(x.mac) === m)) return "This device already has a fixed IP";
  if (others.some((x) => x.ip === l.ip)) return "Another device already has this address";
  return null;
}

export function LeaseModal({
  config,
  initial,
  suggested,
  ownPage = false,
  clients,
  onClose,
  onSave,
}: {
  config: PhoneConfig;
  initial: StaticLease | null;
  /** A new one's values to start with (a connected device's). */
  suggested?: StaticLease;
  ownPage?: boolean;
  clients: HotspotClient[];
  onClose: () => void;
  onSave: (l: StaticLease) => void;
}) {
  const [l, setL] = useState<StaticLease>(initial ?? suggested ?? { mac: "", groupId: config.groups[0]?.id ?? "", ip: "", label: "" });
  const problem = leaseProblem(config, l, initial?.mac ?? null);
  const touched = l.mac !== "" || l.ip !== "";
  const pick = clients.filter((c) => !config.staticLeases.some((s) => normalizeMac(s.mac) === normalizeMac(c.mac)));
  return (
    <Modal opened onClose={onClose} title={initial ? "Edit fixed IP" : "Add fixed IP"}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!problem) onSave({ ...l, mac: normalizeMac(l.mac)!, ip: l.ip.trim(), label: l.label.trim() });
        }}
      >
        <Stack gap="sm">
          {!initial && !suggested && pick.length > 0 && (
            <Select
              label="From a connected device"
              placeholder="Pick one (optional)"
              data={pick.map((c) => ({ value: c.mac, label: `${c.hostname ?? c.ip ?? c.mac} · ${c.mac}` }))}
              onChange={(mac) => {
                const c = pick.find((x) => x.mac === mac);
                if (c) setL({ ...l, mac: c.mac.toLowerCase(), groupId: c.groupId ?? l.groupId, ip: c.ip ?? l.ip, label: c.hostname ?? l.label });
              }}
              clearable
            />
          )}
          <TextInput label="Device MAC" value={l.mac} onChange={(e) => setL({ ...l, mac: e.currentTarget.value })} data-autofocus ff="monospace" />
          <Select
            label="Network"
            data={config.groups.map((g) => ({ value: g.id, label: `${g.name} · ${networkCidr(g.gateway, g.prefix)}` }))}
            value={l.groupId}
            onChange={(v) => setL({ ...l, groupId: v ?? "" })}
            allowDeselect={false}
          />
          <TextInput label="IP address" value={l.ip} onChange={(e) => setL({ ...l, ip: e.currentTarget.value.trim() })} error={touched ? problem : undefined} ff="monospace" />
          <TextInput label="Label (optional)" value={l.label} onChange={(e) => setL({ ...l, label: e.currentTarget.value })} />
          <Hint>
            {ownPage
              ? "A phone may show each Wi-Fi another MAC (its private address): use the one it has here. The device takes the address the next time it joins."
              : "Tip: phones use a random MAC per network; copy it from the hotspot clients after the device connected once."}
          </Hint>
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!!problem}>
              {initial ? "Apply" : "Add"}
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

export function FixedIpsEditor({ config, onChange, readOnly, clients, managed, ownPage, esp }: EditorProps & { clients: HotspotClient[] }) {
  const [editing, setEditing] = useState<{ lease: StaticLease | null } | null>(null);
  const groupName = (id: string) => config.groups.find((g) => g.id === id)?.name ?? config.usbLinks.find((u) => u.id === id)?.name ?? `${id} (deleted)`;
  const order = new Map(config.groups.map((g, i) => [g.id, i]));

  const save = (l: StaticLease) => {
    const old = editing?.lease;
    const rest = config.staticLeases.filter((x) => x !== old && normalizeMac(x.mac) !== normalizeMac(l.mac));
    onChange({ ...config, staticLeases: [...rest, { ...(old ?? {}), ...l }] });
    setEditing(null);
  };

  return (
    <Stack gap="sm">
      <Group justify="space-between">
        <Text size="sm" c="dimmed">
          {esp
            ? "A device with a fixed IP always gets the same address, on the radio or port that has its network's own addresses. On a HaLow board it gets another one: boards can't give fixed IPs."
            : `A device with a fixed IP always gets the same address in its network${ownPage ? "" : " (root engine)"}.`}
        </Text>
        {!readOnly && (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setEditing({ lease: null })} disabled={config.groups.length === 0}>
            Add fixed IP
          </Button>
        )}
      </Group>
      <EditorTable
        ownPage={ownPage}
        data={config.staticLeases}
        rowKey={(l) => `${l.mac}|${l.groupId}|${l.ip}`}
        minWidth={560}
        initialSort={{ key: "net", dir: "asc" }}
        empty={<Empty title="No fixed IPs">Add one to give a device (a printer, a camera…) the same address every time.</Empty>}
        columns={[
          { key: "ip", header: "IP", render: (l) => <Mono>{l.ip}</Mono>, sort: (l) => parseIpv4(l.ip) },
          {
            key: "label",
            header: "Label",
            render: (l) => (
              <Group gap={6} wrap="nowrap">
                {l.label || <Text size="sm" c="dimmed">{DASH}</Text>}
                {hasMac(managed?.fixed, l.mac) && managed && <FromSetBadge setId={managed.setId} setName={managed.setName} />}
              </Group>
            ),
            sort: (l) => l.label,
          },
          { key: "mac", header: "MAC", render: (l) => <Mono>{l.mac}</Mono>, sort: (l) => l.mac },
          { key: "net", header: "Network", render: (l) => groupName(l.groupId), sort: (l) => (order.get(l.groupId) ?? 99) * 1e10 + (parseIpv4(l.ip) ?? 0) },
          {
            key: "actions",
            header: "",
            align: "right",
            render: (l) =>
              !readOnly && !hasMac(managed?.fixed, l.mac) && (
                <Group gap={4} justify="flex-end" wrap="nowrap">
                  <ActionIcon variant="subtle" onClick={() => setEditing({ lease: l })} aria-label="Edit">
                    <IconPencil size={16} />
                  </ActionIcon>
                  <ActionIcon variant="subtle" color="red" onClick={() => onChange({ ...config, staticLeases: config.staticLeases.filter((x) => x !== l) })} aria-label="Remove">
                    <IconTrash size={16} />
                  </ActionIcon>
                </Group>
              ),
          },
        ]}
      />
      {editing && <LeaseModal config={config} initial={editing.lease} ownPage={ownPage} clients={clients} onClose={() => setEditing(null)} onSave={save} />}
    </Stack>
  );
}

export function BlockedEditor({ config, onChange, readOnly, clients, managed, ownPage, ...p }: EditorProps & { clients: HotspotClient[] }) {
  const [mac, setMac] = useState("");
  const normalized = normalizeMac(mac);
  const already = normalized !== null && config.blockedMacs.some((m) => normalizeMac(m) === normalized);
  const error = mac === "" ? null : normalized === null ? "MAC must look like aa:bb:cc:dd:ee:ff" : already ? "Already blocked" : null;
  const add = (m: string) => {
    const n = normalizeMac(m);
    if (!n || config.blockedMacs.some((x) => normalizeMac(x) === n)) return;
    onChange({ ...config, blockedMacs: [...config.blockedMacs, n] });
  };
  const pick = clients.filter((c) => !config.blockedMacs.some((b) => normalizeMac(b) === normalizeMac(c.mac)));
  const names = new Map(clients.map((c) => [normalizeMac(c.mac), c.hostname ?? c.ip]));

  return (
    <Stack gap="sm">
      <Text size="sm" c="dimmed">
        Blocked devices can't join any of your networks, whatever password they use.
      </Text>
      {!readOnly && (
        <Group align="flex-end" gap="sm" wrap="wrap">
          <TextInput
            label="Block a device by MAC"
            placeholder="aa:bb:cc:dd:ee:ff"
            value={mac}
            onChange={(e) => setMac(e.currentTarget.value)}
            error={error}
            ff="monospace"
            w={260}
          />
          <Button
            leftSection={<IconBan size={14} />}
            disabled={!normalized || already}
            onClick={() => {
              add(mac);
              setMac("");
            }}
            mb={error ? 22 : 0}
          >
            Block
          </Button>
          {pick.length > 0 && (
            <Select
              label="…or a connected device"
              placeholder="Pick a device"
              data={pick.map((c) => ({ value: c.mac, label: `${c.hostname ?? c.ip ?? c.mac} · ${c.mac}` }))}
              value={null}
              onChange={(v) => v && add(v)}
              w={300}
            />
          )}
        </Group>
      )}
      <EditorTable
        ownPage={ownPage}
        data={config.blockedMacs}
        rowKey={(m) => m}
        minWidth={360}
        empty={<Empty title="No blocked devices">Block a device to keep it off every network of this {nounOf(p)}.</Empty>}
        columns={[
          { key: "mac", header: "MAC", render: (m) => <Mono>{m}</Mono>, sort: (m) => m },
          {
            key: "name",
            header: "Seen as",
            render: (m) => (
              <Group gap={6} wrap="nowrap">
                {names.get(normalizeMac(m)) ?? <Text size="sm" c="dimmed">{DASH}</Text>}
                {hasMac(managed?.blocked, m) && managed && <FromSetBadge setId={managed.setId} setName={managed.setName} />}
              </Group>
            ),
          },
          {
            key: "actions",
            header: "",
            align: "right",
            render: (m) =>
              !readOnly && !hasMac(managed?.blocked, m) && (
                <Tooltip label="Unblock" withArrow>
                  <ActionIcon variant="subtle" color="red" onClick={() => onChange({ ...config, blockedMacs: config.blockedMacs.filter((x) => x !== m) })} aria-label="Unblock">
                    <IconTrash size={16} />
                  </ActionIcon>
                </Tooltip>
              ),
          },
        ]}
      />
    </Stack>
  );
}
