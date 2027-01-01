/*
 * Networks (groups): one password each on the shared Wi-Fi name, with its own subnet, DHCP and access rules
 * (the app's Networks tab and GroupEditScreen). On a router each network also picks its uplink (automatic, one of
 * the router's uplinks, or an RC32 that is an internet source) and whether it may fall back to the main route. On an
 * ESP32 device a network also names its radios and ports (the table on top shares them out) and may have a Wi-Fi name
 * of its own; what such a device can't do is grey, with the reason.
 */
import { ActionIcon, Button, Chip, Drawer, Group, NumberInput, Select, Stack, Switch, Text, TextInput, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconPencil, IconPlus, IconTrash, IconUsb } from "@tabler/icons-react";
import { useMemo, useState } from "react";
import { DataTable } from "../../../components/DataTable";
import { Empty, Hint, Mono } from "../../../components/common";
import { DASH } from "../../../lib/format";
import { netmaskText, networkCidr } from "../../../lib/ipv4";
import { esp32Warnings, readEsp32, wifiNames } from "@segap/shared";
import {
  type EspContext, carrierChoices, carriersOf, enableConflict, movesAddresses, networkOn, radioLabel, segmentsOf, setCarrier, spreadWarning, uplinkLabel,
} from "../../../lib/esp32";
import {
  MAGIC_DNS,
  MAX_GROUPS,
  type PhoneConfig,
  type PhoneGroup,
  allProblems,
  isMasked,
  linkCidr,
  suggestNewGroup,
  syncDhcpRange,
  uplinkProblem,
  usbUplinks,
  usbWarnings,
  validateConfig,
  validateGroup,
  validateUsbLinks,
  withoutGroup,
} from "../../../lib/phoneConfig";
import type { RouterUplink } from "../../../lib/telemetry";
import { AccessBadges, type EditorProps, Problems, SecretInput, SectionLabel, SwitchRow } from "./shared";
import { FromSetBadge } from "../../config/FromSetBadge";
import { RadioTable, SegmentLine } from "./RadioTable";

/** Problems this edit brings (the app's GroupEditScreen.save checks; on a router also its uplink). */
function groupSaveProblems(before: PhoneConfig, candidate: PhoneConfig, g: PhoneGroup, router: boolean, esp: EspContext | null): string[] {
  const own = validateGroup(g);
  if (esp?.board.carriers && own.length === 0) {
    const old = new Set(allProblems(before, "openwrt", esp.facts));
    return allProblems(candidate, "openwrt", esp.facts).filter((p) => !old.has(p));
  }
  const uplink = router ? uplinkProblem(candidate, g) : null;
  if (uplink) own.push(uplink.slice(g.name.length + 2));
  if (own.length > 0) return own;
  const all = validateConfig(candidate, router).filter((p) => p.includes(g.name) || p.startsWith("Fixed IP") || p.startsWith("Device"));
  if (all.length > 0) return all;
  const old = new Set(validateUsbLinks(before));
  return validateUsbLinks(candidate).filter((p) => !old.has(p) && p.includes(g.name));
}

function GroupForm({
  config,
  initial,
  isNew,
  readOnly,
  onSave,
  onCancel,
  router,
  uplinks,
  lockedBy = null,
  esp,
}: {
  config: PhoneConfig;
  initial: PhoneGroup;
  isNew: boolean;
  readOnly: boolean;
  /** The config set this network comes from (locked here), or null. */
  lockedBy?: string | null;
  onSave: (c: PhoneConfig) => void;
  onCancel: () => void;
  router: boolean;
  uplinks: RouterUplink[];
  esp: EspContext | null;
}) {
  const noun = router ? "router" : "phone";
  const [g, setG] = useState<PhoneGroup>(initial);
  const [useExit, setUseExit] = useState(initial.exitNodeIp.trim() !== "");
  const [problems, setProblems] = useState<string[]>([]);
  const set = (patch: Partial<PhoneGroup>) => setG((x) => ({ ...x, ...patch }));
  const others = config.groups.filter((x) => x.id !== initial.id);
  const links = config.usbLinks;
  const cidr = networkCidr(g.gateway, g.prefix);
  const reachedFrom = [...others.filter((o) => o.canReach.includes(initial.id)).map((o) => o.name), ...links.filter((l) => l.canReach.includes(initial.id)).map((l) => l.name)];

  // ESP32 0.3: its radios and ports
  const carriers = esp?.board.carriers ?? false;
  const on = carriersOf(g);
  const place = (c: PhoneConfig, to: PhoneGroup): PhoneConfig =>
    carriersOf(to).filter((x) => isNew || !carriersOf(initial).includes(x)).filter((x) => !(x === "radio0" && esp?.board.multinet))
      .reduce((acc, x) => setCarrier(acc, x, to.id), c);
  // its devices can be kept apart only where the radio or port can do it
  const shared = esp ? on.filter((x) => x.includes(":") || (x === "radio0" && !esp.board.multinet)) : [];

  const build = (): PhoneGroup => ({
    ...g,
    name: g.name.trim(),
    gateway: g.gateway.trim(),
    dhcpStart: g.dhcpStart.trim(),
    dhcpEnd: g.dhcpEnd.trim(),
    dns1: g.dns1.trim(),
    dns2: g.dns2.trim(),
    // Keep the order of networks; drop ones deleted meanwhile.
    canReach: [...config.groups.map((x) => x.id), ...config.usbLinks.map((l) => l.id)].filter((id) => g.canReach.includes(id) && id !== initial.id),
    exitNodeIp: useExit ? g.exitNodeIp.trim() : "",
    exitNodeName: useExit ? g.exitNodeName.trim() : "",
    ...(router && g.uplink !== undefined ? { uplink: g.uplink.trim() } : {}),
    ...(carriers && g.ssid !== undefined ? { ssid: g.ssid } : {}),
  });
  const candidateOf = (built: PhoneGroup): PhoneConfig => {
    const next = { ...config, groups: isNew ? [...config.groups, built] : config.groups.map((x) => (x.id === built.id ? built : x)) };
    return carriers ? place(next, built) : next;
  };

  const warnings = useMemo(() => {
    const draft = build();
    if (esp) {
      const next = candidateOf(draft);
      const security = readEsp32(next).security;
      return [
        isNew ? null : movesAddresses(config, next, draft.id), spreadWarning(carriersOf(draft)),
        security !== "wpa2" && carriersOf(draft).some((x) => x.startsWith("wifi:")) ? "HaLow boards do WPA2 only: on their Wi-Fi this network has no WPA3." : null,
        ...(carriers ? esp32Warnings({ groups: [draft], usbLinks: next.usbLinks }).map((w) => `${w.replace(/^.*? is on no/, "It is on no")}.`) : []),
      ].filter((x): x is string => !!x);
    }
    return usbWarnings({ ...config, groups: [...others, draft] })
      .filter((w) => w.startsWith(`${draft.name}: `))
      .map((w) => w.slice(draft.name.length + 2));
  }, [g, useExit]);

  const save = () => {
    if (useExit && g.exitNodeIp.trim() === "") {
      setProblems(['Enter the exit node\'s Tailscale address, or turn off "Use a Tailscale exit node"']);
      return;
    }
    const built = build();
    const candidate = candidateOf(built);
    const p = groupSaveProblems(config, candidate, built, router, esp);
    setProblems(p);
    if (p.length === 0) onSave(candidate);
  };

  const onAddressing = (patch: Partial<PhoneGroup>) => {
    const next = { ...g, ...patch };
    setG({ ...next, ...syncDhcpRange(next.gateway, next.prefix, next.dhcpStart, next.dhcpEnd) });
  };

  return (
    <Stack gap="sm">
      {lockedBy && (
        <Text size="sm" c="dimmed">
          This network comes from the config set {lockedBy}: it is locked here. Change it in the set (Global config); the device keeps its subnet.
        </Text>
      )}
      <Problems problems={problems} />
      {warnings.length > 0 && (
        <Text size="sm" c="orange">
          {warnings.join(" ")}
        </Text>
      )}
      <TextInput label={router ? "Name" : "Name (only shown in the app)"} value={g.name} onChange={(e) => set({ name: e.currentTarget.value })} readOnly={readOnly} />
      <SecretInput
        label="Wi-Fi password for this network"
        description="Devices that join with this password land in this network. 8-63 characters, unique per network."
        value={g.password}
        onChange={(v) => set({ password: v })}
        readOnly={readOnly}
        withGenerate
      />
      <SwitchRow
        label="Switched on"
        description="Off: its password doesn't work and it isn't set up at all (kept for switching back on)."
        checked={g.enabled}
        onChange={(v) => set({ enabled: v })}
        disabled={readOnly}
      />

      {esp && carriers && (
        <>
          <TextInput label="Wi-Fi name" value={g.ssid ?? ""} onChange={(e) => set({ ssid: e.currentTarget.value })} readOnly={readOnly} maxLength={32}
            placeholder={wifiNames({ ...candidateOf({ ...build(), ssid: "" }) }).get(initial.id) ?? config.ssid}
            description="Empty: the hotspot profile's name. A second network on another radio needs a name of its own; SegAP makes one when this stays empty." />
          <SectionLabel>Radios and ports</SectionLabel>
          <Hint>A radio or port that you choose here leaves the network it carries now. None chosen: the network is kept, but nobody can join it.</Hint>
          <Group gap={6}>
            {carrierChoices(config, esp).map((x) => {
              const now = networkOn(config, x.name);
              const checked = on.includes(x.name);
              const other = now && now.id !== initial.id && !(x.name === "radio0" && esp.board.multinet) ? ` (now: ${now.name})` : "";
              return (
                <Tooltip key={x.name} label={x.why} disabled={!x.why} withArrow>
                  <span>
                    <Chip size="sm" checked={checked} disabled={readOnly || (!!x.why && !checked)}
                      onChange={(v) => set({ on: v ? [...on, x.name] : on.filter((y) => y !== x.name) })}>
                      {x.label}{other}
                    </Chip>
                  </span>
                </Tooltip>
              );
            })}
          </Group>
          {!isNew && segmentsOf(esp.tel, initial.id).map((x) => (
            <Group key={x.on} gap={6}>
              <Text size="xs" fw={500}>{radioLabel(config, x.on)}</Text>
              <SegmentLine s={x} />
            </Group>
          ))}
        </>
      )}

      <SectionLabel>{router ? "Addressing" : "Addressing (root engine)"}</SectionLabel>
      <Group grow align="flex-start">
        <TextInput label={`Gateway (${noun}) IP`} value={g.gateway} onChange={(e) => onAddressing({ gateway: e.currentTarget.value })} readOnly={readOnly} />
        <NumberInput
          label="Prefix /"
          value={g.prefix}
          min={16}
          max={30}
          allowDecimal={false}
          onChange={(v) => onAddressing({ prefix: typeof v === "number" ? v : Number(v) || 0 })}
          readOnly={readOnly}
          maw={110}
        />
      </Group>
      {cidr && <Hint>Subnet {cidr} · mask {netmaskText(g.prefix)}</Hint>}
      <Group grow>
        <TextInput label="DHCP from" value={g.dhcpStart} onChange={(e) => set({ dhcpStart: e.currentTarget.value })} readOnly={readOnly} />
        <TextInput label="DHCP to" value={g.dhcpEnd} onChange={(e) => set({ dhcpEnd: e.currentTarget.value })} readOnly={readOnly} />
      </Group>
      <NumberInput
        label="Lease time (hours)"
        value={g.leaseHours}
        min={1}
        max={168}
        allowDecimal={false}
        onChange={(v) => set({ leaseHours: typeof v === "number" ? v : Number(v) || 0 })}
        readOnly={readOnly}
        maw={200}
      />
      <Group grow>
        <TextInput label="DNS 1" value={g.dns1} onChange={(e) => set({ dns1: e.currentTarget.value })} readOnly={readOnly} />
        <TextInput label="DNS 2 (optional)" value={g.dns2} onChange={(e) => set({ dns2: e.currentTarget.value })} readOnly={readOnly} />
      </Group>

      <SectionLabel>Access</SectionLabel>
      <SwitchRow label="Internet access" description={`Off = devices only reach the ${noun} (LAN-only network, e.g. for IoT).`} checked={g.internet} onChange={(v) => set({ internet: v })} disabled={readOnly} />
      {router && g.internet && <UplinkChoice config={config} g={g} uplinks={uplinks} readOnly={readOnly} onChange={set} esp={esp} />}
      <SwitchRow
        label="Devices can see each other"
        description={shared.length > 0
          ? `Devices on ${shared.map((x) => radioLabel(config, x)).join(", ")} can always reach each other.${esp?.board.carriers ? " It can be switched off on Ethernet and USB ports, and on SegAP's own radio from version 0.3.1 on." : ""}`
          : "Off = every device is isolated from the others in this network (recommended for guests)."}
        checked={g.devicesSeeEachOther}
        onChange={(v) => set({ devicesSeeEachOther: v })}
        disabled={readOnly || (shared.length > 0 && g.devicesSeeEachOther)}
      />
      {!config.strictIsolation && !esp && (
        <Text size="xs" c="red">
          Strict isolation is OFF in the hotspot profile: all devices on all passwords can reach each other directly, and this switch has no effect.
        </Text>
      )}
      <SwitchRow
        label="Access to Tailscale network"
        description={
          router
            ? "Devices can reach your tailnet (100.x addresses and its subnet routes) through the router's own Tailscale, which must be connected."
            : "Devices can reach your tailnet (100.x addresses and its subnet routes) through this phone. Requires the Tailscale app on the phone to be connected."
        }
        checked={g.tailscale}
        onChange={(v) => set({ tailscale: v })}
        disabled={readOnly}
      />
      {g.tailscale && g.dns1 !== MAGIC_DNS && !readOnly && (
        <Button variant="subtle" size="compact-sm" w="fit-content" onClick={() => set({ dns2: g.dns1, dns1: MAGIC_DNS })}>
          Use Tailscale DNS (MagicDNS) so tailnet names resolve
        </Button>
      )}

      <SectionLabel>Tailscale exit node and sharing</SectionLabel>
      <SwitchRow
        label="Use a Tailscale exit node"
        description={esp ? "This device can't use an exit node: a phone or an OpenWrt router can." : "This network's internet goes out through a device in your tailnet (SegAP runs a Tailscale instance for it). While the node is unreachable the network uses the normal internet."}
        checked={useExit}
        onChange={setUseExit}
        disabled={readOnly || (!!esp && !useExit)}
      />
      {useExit && (
        <Group grow>
          <TextInput label="Exit node address (100.x)" value={g.exitNodeIp} onChange={(e) => set({ exitNodeIp: e.currentTarget.value })} readOnly={readOnly} />
          <TextInput label="Exit node name (display only)" value={g.exitNodeName} onChange={(e) => set({ exitNodeName: e.currentTarget.value })} readOnly={readOnly} />
        </Group>
      )}
      <SwitchRow
        label="Share this network with your tailnet"
        description={!esp ? "Its Tailscale instance advertises this network's subnet, so tailnet devices reach its devices (once the route is approved)."
          : esp.board.routes ? "Its devices are reachable from the tailnet on all their radios, through SegAP's own machine (once the routes are approved)."
          : "Needs SegAP 0.3 on this device: update it on its Overview."}
        checked={g.shareSubnet}
        onChange={(v) => set({ shareSubnet: v })}
        disabled={readOnly || (!!esp && !esp.board.routes && !g.shareSubnet)}
      />

      <SectionLabel>Access to other networks</SectionLabel>
      {others.length === 0 && links.length === 0 ? (
        <Hint>Add another network to allow access between them.</Hint>
      ) : (
        <>
          <Hint>Devices in this network can open connections to devices in the selected networks. One-way: those devices can only answer.</Hint>
          <Chip.Group multiple value={g.canReach} onChange={(v) => !readOnly && set({ canReach: v })}>
            <Group gap={6}>
              {others.map((o) => (
                <Chip key={o.id} value={o.id} size="sm" disabled={readOnly}>
                  {o.name} · {networkCidr(o.gateway, o.prefix) || "?"}
                </Chip>
              ))}
              {links.map((l) => (
                <Chip key={l.id} value={l.id} size="sm" disabled={readOnly} icon={<IconUsb size={12} />}>
                  {l.name}
                  {l.mode === "PHONE_ROUTER" && linkCidr(l) ? ` · ${linkCidr(l)}` : ""}
                </Chip>
              ))}
            </Group>
          </Chip.Group>
          {reachedFrom.length > 0 && <Hint>Can be reached from: {reachedFrom.join(", ")}</Hint>}
        </>
      )}

      {!readOnly && (
        <Group justify="flex-end" mt="md">
          <Button variant="default" onClick={onCancel}>
            Cancel
          </Button>
          <Button onClick={save}>{isNew ? "Add network" : "Apply"}</Button>
        </Group>
      )}
      <Hint>Changes go into the draft; send them to the {noun} with "Save to {noun}".</Hint>
    </Stack>
  );
}

/** Router: which uplink the network's internet uses, and whether it may fall back to the router's main route. */
function UplinkChoice({ config, g, uplinks, readOnly, onChange, esp }: { config: PhoneConfig; g: PhoneGroup; uplinks: RouterUplink[]; readOnly: boolean; esp: EspContext | null;
  onChange: (patch: Partial<PhoneGroup>) => void }) {
  const value = g.uplink && g.uplink !== "" ? (esp ? g.uplink.replace(/^usb\./, "usb:") : g.uplink) : "auto";
  // one network per uplink name is a setting from 0.3 on
  if (esp && !esp.board.carriers) return null;
  const order = esp ? readEsp32(config).uplinks : [];
  const boards = order.includes("usb") ? config.usbLinks.filter((l) => l.internetSource && l.mode !== "PHONE_ROUTER").map((l) => `usb:${l.id}`) : [];
  const data = esp ? [
    { value: "auto", label: "Automatic: the best one that works" },
    ...[...new Set([...order.filter((n) => n !== "usb"), ...boards])].map((n) => {
      const up = uplinks.find((u) => u.name.replace(/^usb\./, "usb:") === n);
      return { value: n, label: `${uplinkLabel(config, n)}${up && !up.up ? " · down" : ""}` };
    }),
  ] : [
    { value: "auto", label: "Automatic (the router's main route)" },
    ...uplinks.map((u) => ({ value: u.name, label: `${u.name}${u.device ? ` (${u.device})` : ""}${u.up ? "" : " · down"}` })),
    ...usbUplinks(config),
  ];
  // a choice the router no longer reports stays selectable
  if (!data.some((d) => d.value === value)) data.push({ value, label: esp ? `${uplinkLabel(config, value)} (no uplink now)` : `${value} (not reported now)` });
  return (
    <Stack gap={6}>
      <Select
        label="Uplink"
        description={esp ? "Where this network's internet goes out. The order of all uplinks is under Hardware."
          : "Where this network's internet goes out. A Wi-Fi, USB-tethering or modem uplink, or an RC32 whose link is an internet source."}
        data={data}
        value={value}
        onChange={(v) => onChange(v === "auto" ? { uplink: "auto", uplinkStrict: undefined } : { uplink: v ?? "auto" })}
        allowDeselect={false}
        readOnly={readOnly}
        maw={420}
      />
      {value !== "auto" && (
        <SwitchRow
          label="Only this uplink"
          description={`On: no internet while it is down. Off: ${esp ? "the other uplinks are its backup" : "the router's main route meanwhile"}.`}
          checked={g.uplinkStrict === true}
          onChange={(v) => onChange({ uplinkStrict: v })}
          disabled={readOnly}
        />
      )}
    </Stack>
  );
}

export function NetworksEditor({ config, onChange, readOnly, router = false, uplinks = [], managed, esp = null }: EditorProps) {
  const carriers = esp?.board.carriers ?? false;
  const names = carriers ? wifiNames(config) : null;
  /** A new network takes the own radio when that is free; on a device that has one network on it, it starts on none (before 0.3: switched off). */
  const suggest = (): PhoneGroup => {
    const g = suggestNewGroup(config, `Network ${config.groups.length + 1}`);
    if (!esp || esp.board.multinet || !networkOn(config, "radio0")) return g;
    return carriers ? { ...g, on: [] } : { ...g, enabled: false };
  };
  const [editing, setEditing] = useState<{ group: PhoneGroup; isNew: boolean } | null>(null);
  // a network of a config set: locked here, changed in the set
  const locked = (g: PhoneGroup) => !!managed?.networks.has(g.id);
  const leases = new Map<string, number>();
  for (const l of config.staticLeases) leases.set(l.groupId, (leases.get(l.groupId) ?? 0) + 1);

  const remove = (g: PhoneGroup) =>
    modals.openConfirmModal({
      title: `Delete ${g.name}?`,
      children: <Text size="sm">Its password stops working and its fixed IPs are removed, as is access to it from other networks.</Text>,
      labels: { confirm: "Delete network", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => onChange(withoutGroup(config, g.id)),
    });

  return (
    <Stack gap="sm">
      {esp && carriers && <RadioTable config={config} onChange={onChange} readOnly={readOnly} esp={esp} />}
      <Group justify="space-between">
        <Text size="sm" c="dimmed">
          {esp && !esp.board.multinet
            ? `SegAP's own radio carries one network; several on it, a password each, come with version 0.3.1. ${carriers ? "More networks go on HaLow boards and ports" : "More are kept switched off"}. At most ${MAX_GROUPS}.`
            : `Each network is one password on the shared Wi-Fi name, with its own subnet and access rules. At most ${MAX_GROUPS}.`}
        </Text>
        {!readOnly && (
          <Button
            size="xs"
            leftSection={<IconPlus size={14} />}
            disabled={config.groups.length >= MAX_GROUPS}
            onClick={() => setEditing({ group: suggest(), isNew: true })}
          >
            Add network
          </Button>
        )}
      </Group>
      <DataTable
        data={config.groups}
        rowKey={(g) => g.id}
        minWidth={820}
        onRowClick={(g) => setEditing({ group: g, isNew: false })}
        empty={<Empty title="No networks">The hotspot needs at least one network.</Empty>}
        columns={[
          {
            key: "on",
            header: "On",
            render: (g) => {
              const why = esp && !g.enabled ? enableConflict(config, g, esp.board.multinet) : null;
              return (
                <Tooltip label={why} disabled={!why} multiline maw={300} withArrow>
                  <span>
                    <Switch
                      size="sm"
                      checked={g.enabled}
                      disabled={readOnly || locked(g) || !!why}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => onChange({ ...config, groups: config.groups.map((x) => (x.id === g.id ? { ...x, enabled: e.currentTarget.checked } : x)) })}
                      aria-label={`Switch ${g.name}`}
                    />
                  </span>
                </Tooltip>
              );
            },
          },
          {
            key: "name",
            header: "Network",
            render: (g) => (
              <Stack gap={0}>
                <Group gap={6} wrap="nowrap">
                  <Text size="sm" fw={500}>
                    {g.name}
                  </Text>
                  {locked(g) && managed && <FromSetBadge setId={managed.setId} setName={managed.setName} />}
                </Group>
                <Text size="xs" c="dimmed">
                  {names ? `Wi-Fi name ${names.get(g.id) ?? "?"}` : g.id} · password {isMasked(g.password) ? "hidden" : `${g.password.length} chars`}
                </Text>
              </Stack>
            ),
            sort: (g) => g.name,
          },
          { key: "subnet", header: "Subnet", render: (g) => <Mono>{networkCidr(g.gateway, g.prefix) || DASH}</Mono> },
          ...(carriers ? [{
            key: "radios",
            header: "Radios and ports",
            render: (g: PhoneGroup) => <Text size="sm" c={carriersOf(g).length ? undefined : "orange"}>{carriersOf(g).map((x) => radioLabel(config, x)).join(", ") || "on no radio"}</Text>,
          }] : []),
          { key: "dhcp", header: "DHCP", render: (g) => <Text size="sm">{g.dhcpStart} – {g.dhcpEnd}</Text>, wide: true },
          {
            key: "access",
            header: "Access",
            render: (g) => <AccessBadges g={g} full router={router} />,
            width: 220,
          },
          { key: "leases", header: "Fixed IPs", render: (g) => leases.get(g.id) ?? 0, align: "right", wide: true },
          {
            key: "actions",
            header: "",
            align: "right",
            render: (g) => (
              <Group gap={4} justify="flex-end" wrap="nowrap" onClick={(e) => e.stopPropagation()}>
                <Tooltip label={readOnly || locked(g) ? "View" : "Edit"} withArrow>
                  <ActionIcon variant="subtle" onClick={() => setEditing({ group: g, isNew: false })} aria-label="Edit">
                    <IconPencil size={16} />
                  </ActionIcon>
                </Tooltip>
                {!readOnly && !locked(g) && config.groups.length > 1 && (
                  <Tooltip label="Delete" withArrow>
                    <ActionIcon variant="subtle" color="red" onClick={() => remove(g)} aria-label="Delete">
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
        title={editing ? (editing.isNew ? "New network" : `${readOnly || locked(editing.group) ? "" : "Edit "}${editing.group.name}`) : ""}
      >
        {editing && (
          <GroupForm
            key={editing.group.id + String(editing.isNew)}
            config={config}
            initial={editing.group}
            isNew={editing.isNew}
            readOnly={readOnly || (!editing.isNew && locked(editing.group))}
            lockedBy={!editing.isNew && locked(editing.group) ? managed?.setName ?? null : null}
            router={router}
            uplinks={uplinks}
            esp={esp}
            onCancel={() => setEditing(null)}
            onSave={(c) => {
              onChange(c);
              setEditing(null);
            }}
          />
        )}
      </Drawer>
    </Stack>
  );
}
