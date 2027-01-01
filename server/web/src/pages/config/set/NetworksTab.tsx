/*
 * A set's networks: one password each on the Wi-Fi name, with internet, isolation, DNS, lease time, Tailscale, which
 * other networks of the set it reaches, an exit node, sharing its subnet, on/off, a router's uplink, and the kinds of
 * device that get it. Each device numbers a network itself (it keeps the subnet it has, or takes the next free /24 of
 * its address plan block). The password: kept (the stored one, masked), a new random one made at save (Generate), or
 * typed.
 */
import { ActionIcon, Alert, Badge, Button, Checkbox, Chip, Drawer, Group, NumberInput, PasswordInput, Select, Stack, Switch, Text, TextInput, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle, IconPencil, IconPlus, IconRefresh, IconTrash } from "@tabler/icons-react";
import { SECRET_MASK, fleetNetworkSchema } from "@segap/shared";
import { useState } from "react";
import { DataTable } from "../../../components/DataTable";
import { Empty, Hint } from "../../../components/common";
import { generatePassword } from "../../../lib/ipv4";
import { MAGIC_DNS, type PhoneGroup } from "../../../lib/phoneConfig";
import { type DraftNetwork, type NetworkPassword, networkDependents, newNetwork, withoutNetwork } from "../../../lib/configSets";
import { AccessBadges, SectionLabel, SwitchRow } from "../../devices/config/shared";
import type { SetTabProps } from "./types";

/** How a network's password reads in the list. */
export function passwordText(p: NetworkPassword): string {
  if (typeof p === "object") return "new random one at save";
  if (p === SECRET_MASK) return "kept";
  return `${p.length} characters, typed`;
}

/** The password field: kept (masked), a new random one made by the server (Generate), or typed. */
function PasswordField({ value, initial, onChange, readOnly }: { value: NetworkPassword; initial: NetworkPassword; onChange: (v: NetworkPassword) => void; readOnly: boolean }) {
  const generating = typeof value === "object";
  const kept = value === SECRET_MASK;
  return (
    <Stack gap={4}>
      <Group gap={6} align="flex-end" wrap="nowrap">
        <PasswordInput
          style={{ flex: 1 }}
          label="Wi-Fi password for this network"
          description={
            generating
              ? "The server makes a new random password when you save: Show secrets on a device's configuration shows it."
              : kept
                ? "Hidden: the current password is kept unless you type a new one."
                : "8-63 characters, unique per network. Devices that join with it land in this network."
          }
          placeholder={generating ? "(made at save)" : kept ? "•••••• (unchanged)" : undefined}
          value={typeof value === "string" && !kept ? value : ""}
          onChange={(e) => {
            const v = e.currentTarget.value;
            onChange(v === "" ? (initial === SECRET_MASK ? SECRET_MASK : { generate: true }) : v);
          }}
          readOnly={readOnly}
          autoComplete="new-password"
        />
        {!readOnly && (
          <Tooltip label="Type a random password here" withArrow>
            <ActionIcon variant="default" size={36} onClick={() => onChange(generatePassword())} aria-label="Type a random password">
              <IconRefresh size={16} />
            </ActionIcon>
          </Tooltip>
        )}
      </Group>
      {!readOnly && (
        <Group gap="xs">
          <Button size="compact-xs" variant={generating ? "light" : "default"} onClick={() => onChange({ generate: true })}>
            Generate at save
          </Button>
          {initial === SECRET_MASK && !kept && (
            <Button size="compact-xs" variant="subtle" onClick={() => onChange(SECRET_MASK)}>
              Keep the current one
            </Button>
          )}
        </Group>
      )}
    </Stack>
  );
}

function NetworkForm({
  draft,
  initial,
  isNew,
  canEdit,
  onSave,
  onCancel,
}: {
  draft: SetTabProps["draft"];
  initial: DraftNetwork;
  isNew: boolean;
  canEdit: boolean;
  onSave: (n: DraftNetwork) => void;
  onCancel: () => void;
}) {
  const [n, setN] = useState<DraftNetwork>(initial);
  const [useExit, setUseExit] = useState(initial.exitNodeIp.trim() !== "");
  const set = (patch: Partial<DraftNetwork>) => setN((x) => ({ ...x, ...patch }));
  const readOnly = !canEdit;
  const others = draft.networks.filter((x) => x.id !== initial.id);
  const routers = n.platforms.includes("openwrt");
  const built: DraftNetwork = {
    ...n,
    name: n.name.trim(),
    dns1: n.dns1.trim(),
    dns2: n.dns2.trim(),
    exitNodeIp: useExit ? n.exitNodeIp.trim() : "",
    exitNodeName: useExit ? n.exitNodeName.trim() : "",
    uplink: routers ? n.uplink : undefined,
    everyRadio: routers ? n.everyRadio : undefined,
    uplinkStrict: routers && n.uplink && n.uplink !== "auto" ? n.uplinkStrict : undefined,
  };
  const parsed = fleetNetworkSchema.safeParse(built);
  const problems = [
    ...(parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join(".") || "network"}: ${i.message}`)),
    ...(others.some((o) => o.name.trim().toLowerCase() === built.name.toLowerCase()) ? ["There is already a network with that name"] : []),
    ...(typeof built.password === "string" && built.password !== SECRET_MASK && others.some((o) => o.password === built.password) ? ["Another network of the set has this password"] : []),
    ...(useExit && built.exitNodeIp === "" ? ['Enter the exit node\'s Tailscale address, or turn off "Use a Tailscale exit node"'] : []),
    ...(useExit && !built.internet ? ["An exit node needs Internet access turned on"] : []),
  ];
  const reachedFrom = others.filter((o) => o.canReach.includes(initial.id!)).map((o) => o.name);

  return (
    <Stack gap="sm">
      <TextInput label="Name" value={n.name} onChange={(e) => set({ name: e.currentTarget.value })} readOnly={readOnly} maxLength={32} data-autofocus />
      <PasswordField value={n.password} initial={initial.password} onChange={(v) => set({ password: v })} readOnly={readOnly} />
      <SwitchRow
        label="Switched on"
        description="Off: its password doesn't work and it isn't set up (kept for switching back on). A schedule can switch it."
        checked={n.enabled}
        onChange={(v) => set({ enabled: v })}
        disabled={readOnly}
      />
      <Stack gap={4}>
        <Text size="sm" fw={500}>
          Which devices get it
        </Text>
        <Checkbox.Group value={n.platforms} onChange={(v) => v.length > 0 && set({ platforms: v as DraftNetwork["platforms"] })}>
          <Group gap="md">
            <Checkbox value="android" label="Phones" disabled={readOnly} />
            <Checkbox value="openwrt" label="Routers" disabled={readOnly} />
          </Group>
        </Checkbox.Group>
      </Stack>

      {routers && (
        <SwitchRow
          label="On every free radio of HaLow boards (ESP32)"
          description="On a SegAP device with an ESP32 that gets this network for the first time, it also takes the free Wi-Fi radios of boards that are access points already. Off: it goes on the device's own radio when that is free; else it is on no radio until somebody chooses one there. Radios that carry a network are never taken."
          checked={n.everyRadio === true}
          onChange={(v) => set({ everyRadio: v || undefined })}
          disabled={readOnly}
        />
      )}

      <SectionLabel>Addressing</SectionLabel>
      <Hint>
        Each device numbers this network itself: one that has it keeps its subnet; a device's own network with the same name is taken over with its subnet;
        otherwise it takes the next free /24 (from its address plan block when the plan is on). Gateway .1, DHCP .100-.200.
      </Hint>
      <NumberInput label="Lease time (hours)" value={n.leaseHours} min={1} max={168} allowDecimal={false} onChange={(v) => set({ leaseHours: typeof v === "number" ? v : Number(v) || 0 })} readOnly={readOnly} maw={200} />
      <Group grow>
        <TextInput label="DNS 1" value={n.dns1} onChange={(e) => set({ dns1: e.currentTarget.value })} readOnly={readOnly} />
        <TextInput label="DNS 2 (optional)" value={n.dns2} onChange={(e) => set({ dns2: e.currentTarget.value })} readOnly={readOnly} />
      </Group>

      <SectionLabel>Access</SectionLabel>
      <SwitchRow label="Internet access" description="Off = devices only reach the phone or router (a LAN-only network, e.g. for IoT)." checked={n.internet} onChange={(v) => set({ internet: v })} disabled={readOnly} />
      {routers && n.internet && (
        <Stack gap={6}>
          <Select
            label="Uplink (routers)"
            description="Where this network's internet goes out on a router: the main route, or a named uplink (wan, wwan, tethering, a modem) the router has."
            data={[
              { value: "auto", label: "Automatic (the router's main route)" },
              { value: "wan", label: "wan" },
              { value: "wwan", label: "wwan (Wi-Fi uplink)" },
              { value: "tethering", label: "tethering (USB)" },
              ...(n.uplink && !["auto", "wan", "wwan", "tethering"].includes(n.uplink) ? [{ value: n.uplink, label: n.uplink }] : []),
            ]}
            value={n.uplink ?? "auto"}
            onChange={(v) => set(v === "auto" || !v ? { uplink: undefined, uplinkStrict: undefined } : { uplink: v })}
            allowDeselect={false}
            searchable
            readOnly={readOnly}
            maw={420}
          />
          {n.uplink && n.uplink !== "auto" && (
            <SwitchRow
              label="Only this uplink"
              description="On: no internet while it is down. Off: the router's main route meanwhile. A router without this uplink refuses the set (its state says why)."
              checked={n.uplinkStrict === true}
              onChange={(v) => set({ uplinkStrict: v })}
              disabled={readOnly}
            />
          )}
        </Stack>
      )}
      <SwitchRow
        label="Devices can see each other"
        description="Off = every device is isolated from the others in this network (recommended for guests)."
        checked={n.devicesSeeEachOther}
        onChange={(v) => set({ devicesSeeEachOther: v })}
        disabled={readOnly}
      />
      <SwitchRow
        label="Access to Tailscale network"
        description="Devices reach your tailnet through the phone or router, whose Tailscale must be connected."
        checked={n.tailscale}
        onChange={(v) => set({ tailscale: v })}
        disabled={readOnly}
      />
      {n.tailscale && n.dns1 !== MAGIC_DNS && canEdit && (
        <Button variant="subtle" size="compact-sm" w="fit-content" onClick={() => set({ dns2: n.dns1, dns1: MAGIC_DNS })}>
          Use Tailscale DNS (MagicDNS) so tailnet names resolve
        </Button>
      )}

      <SectionLabel>Tailscale exit node and sharing</SectionLabel>
      <SwitchRow
        label="Use a Tailscale exit node"
        description="This network's internet goes out through a device in your tailnet."
        checked={useExit}
        onChange={setUseExit}
        disabled={readOnly}
      />
      {useExit && (
        <Group grow>
          <TextInput label="Exit node address (100.x)" value={n.exitNodeIp} onChange={(e) => set({ exitNodeIp: e.currentTarget.value })} readOnly={readOnly} />
          <TextInput label="Exit node name (display only)" value={n.exitNodeName} onChange={(e) => set({ exitNodeName: e.currentTarget.value })} readOnly={readOnly} />
        </Group>
      )}
      <SwitchRow
        label="Share this network with your tailnet"
        description="Its subnet is advertised as a subnet route, so tailnet devices reach its devices."
        checked={n.shareSubnet}
        onChange={(v) => set({ shareSubnet: v })}
        disabled={readOnly}
      />

      <SectionLabel>Access to the set's other networks</SectionLabel>
      {others.length === 0 ? (
        <Hint>Add another network to the set to allow access between them.</Hint>
      ) : (
        <>
          <Hint>Devices in this network can open connections to devices in the selected networks. One-way: those devices can only answer.</Hint>
          <Chip.Group multiple value={n.canReach} onChange={(v) => canEdit && set({ canReach: v })}>
            <Group gap={6}>
              {others.map((o) => (
                <Chip key={o.id} value={o.id!} size="sm" disabled={readOnly}>
                  {o.name}
                </Chip>
              ))}
            </Group>
          </Chip.Group>
          {reachedFrom.length > 0 && <Hint>Can be reached from: {reachedFrom.join(", ")}</Hint>}
        </>
      )}

      {canEdit && problems.length > 0 && (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="Please fix">
          {problems.map((x) => (
            <Text key={x} size="sm">
              {x}
            </Text>
          ))}
        </Alert>
      )}
      {canEdit && (
        <Group justify="flex-end" mt="md">
          <Button variant="default" onClick={onCancel}>
            Cancel
          </Button>
          <Button disabled={problems.length > 0} onClick={() => onSave(built)}>
            {isNew ? "Add network" : "Apply"}
          </Button>
        </Group>
      )}
      <Hint>Changes go into the draft; Review changes, then Save and apply, sends them to the devices.</Hint>
    </Stack>
  );
}

export function NetworksTab({ draft, onChange, canEdit }: SetTabProps) {
  const [editing, setEditing] = useState<{ network: DraftNetwork; isNew: boolean } | null>(null);
  const fixedOn = (id: string) => draft.clients.fixed.filter((f) => f.network === id).length;

  const remove = (n: DraftNetwork) => {
    const dep = networkDependents(draft, n.id!);
    modals.openConfirmModal({
      title: `Delete network "${n.name}"?`,
      children: (
        <Text size="sm">
          It goes from every device that follows the set at the next save, and its password stops working there.
          {dep.fixed ? ` Its ${dep.fixed} fixed address(es) go too.` : ""}
          {dep.schedules ? ` Its ${dep.schedules} schedule(s) go too.` : ""}
          {dep.reachedFrom.length ? ` ${dep.reachedFrom.join(", ")} no longer reach it.` : ""}
        </Text>
      ),
      labels: { confirm: "Delete network", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => onChange(withoutNetwork(draft, n.id!)),
    });
  };

  return (
    <Stack gap="sm">
      <Group justify="space-between">
        <Text size="sm" c="dimmed">
          Each network is one password on the Wi-Fi name, added to every device's own networks. A device has at most 8 networks in all.
        </Text>
        {canEdit && (
          <Button size="xs" leftSection={<IconPlus size={14} />} disabled={draft.networks.length >= 8} onClick={() => setEditing({ network: newNetwork(draft, `Network ${draft.networks.length + 1}`), isNew: true })}>
            Add network
          </Button>
        )}
      </Group>
      <DataTable
        data={draft.networks}
        rowKey={(n) => n.id!}
        minWidth={820}
        onRowClick={(n) => setEditing({ network: n, isNew: false })}
        empty={<Empty title="No networks">Add one to give every device the same network and password. Devices keep their own networks too.</Empty>}
        columns={[
          {
            key: "on",
            header: "On",
            render: (n) => (
              <Switch
                size="sm"
                checked={n.enabled}
                disabled={!canEdit}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => onChange({ ...draft, networks: draft.networks.map((x) => (x.id === n.id ? { ...x, enabled: e.currentTarget.checked } : x)) })}
                aria-label={`Switch ${n.name}`}
              />
            ),
          },
          {
            key: "name",
            header: "Network",
            sort: (n) => n.name.toLowerCase(),
            render: (n) => (
              <Stack gap={0}>
                <Text size="sm" fw={500}>
                  {n.name}
                </Text>
                <Text size="xs" c="dimmed">
                  password {passwordText(n.password)}
                </Text>
              </Stack>
            ),
          },
          {
            key: "platforms",
            header: "Devices",
            render: (n) => (
              <Group gap={4}>
                {n.platforms.includes("android") && <Badge size="xs" variant="light" color="gray" tt="none">phones</Badge>}
                {n.platforms.includes("openwrt") && <Badge size="xs" variant="light" color="gray" tt="none">routers</Badge>}
              </Group>
            ),
          },
          { key: "access", header: "Access", width: 240, render: (n) => <AccessBadges g={n as unknown as PhoneGroup} full router={n.platforms.includes("openwrt")} /> },
          { key: "dns", header: "DNS", wide: true, render: (n) => <Text size="sm">{[n.dns1, n.dns2].filter(Boolean).join(", ")}</Text> },
          { key: "fixed", header: "Fixed", align: "right", wide: true, render: (n) => fixedOn(n.id!) },
          {
            key: "actions",
            header: "",
            align: "right",
            render: (n) => (
              <Group gap={4} justify="flex-end" wrap="nowrap" onClick={(e) => e.stopPropagation()}>
                <Tooltip label={canEdit ? "Edit" : "View"} withArrow>
                  <ActionIcon variant="subtle" onClick={() => setEditing({ network: n, isNew: false })} aria-label={`Edit ${n.name}`}>
                    <IconPencil size={16} />
                  </ActionIcon>
                </Tooltip>
                {canEdit && (
                  <Tooltip label="Delete" withArrow>
                    <ActionIcon variant="subtle" color="red" onClick={() => remove(n)} aria-label={`Delete ${n.name}`}>
                      <IconTrash size={16} />
                    </ActionIcon>
                  </Tooltip>
                )}
              </Group>
            ),
          },
        ]}
      />
      <Drawer
        opened={editing !== null}
        onClose={() => setEditing(null)}
        position="right"
        size="lg"
        title={editing ? (editing.isNew ? "New network" : `${canEdit ? "Edit " : ""}${editing.network.name}`) : ""}
      >
        {editing && (
          <NetworkForm
            key={editing.network.id}
            draft={draft}
            initial={editing.network}
            isNew={editing.isNew}
            canEdit={canEdit}
            onCancel={() => setEditing(null)}
            onSave={(n) => {
              onChange({ ...draft, networks: editing.isNew ? [...draft.networks, n] : draft.networks.map((x) => (x.id === n.id ? n : x)) });
              setEditing(null);
            }}
          />
        )}
      </Drawer>
    </Stack>
  );
}
