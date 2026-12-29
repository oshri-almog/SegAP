/*
 * USB links: RC32 (HaLowRouter) boards on the phone's USB port (root only), the app's UsbLinkEditScreen. The
 * direction can only be changed in the app (SegAP changes the RC32 over its USB console at the same time).
 */
import { ActionIcon, Alert, Badge, Button, Chip, Drawer, Group, Modal, NumberInput, Stack, Switch, Text, TextInput, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconInfoCircle, IconPencil, IconPlus, IconTrash, IconX } from "@tabler/icons-react";
import { useState } from "react";
import { Empty, Hint, Mono } from "../../../components/basics";
import { DASH } from "../../../lib/format";
import { netmaskText, networkCidr, normalizeSerial } from "../../../lib/ipv4";
import {
  MAX_USB_LINKS,
  type PhoneConfig,
  type UsbLink,
  linkCidr,
  linkLabel,
  suggestUsbLink,
  validateRemoteSubnet,
  validateUsbLinks,
  withoutLink,
} from "../../../lib/phoneConfig";
import { ROUTER_USB_MODE_LABELS, USB_MODE_LABELS } from "../../../lib/telemetry";
import { EditorTable } from "./EditorTable";
import { type EditorProps, Problems, SectionLabel, SwitchRow, nounOf } from "./shared";

/** Problems of `link` in `c` (UsbOps.linkErrors): its own, and pair problems that name it. */
function linkProblems(c: PhoneConfig, link: UsbLink): string[] {
  const label = linkLabel(link);
  return validateUsbLinks(c).filter((p) => p.startsWith(`${label}: `) || p.includes(label) || !p.includes(": "));
}

function LinkForm({
  config,
  initial,
  isNew,
  readOnly,
  onSave,
  onCancel,
  router,
  noun,
  ownPage,
}: {
  config: PhoneConfig;
  initial: UsbLink;
  isNew: boolean;
  readOnly: boolean;
  onSave: (c: PhoneConfig) => void;
  onCancel: () => void;
  router: boolean;
  noun: string;
  ownPage: boolean;
}) {
  const modeLabels = router ? ROUTER_USB_MODE_LABELS : USB_MODE_LABELS;
  const [l, setL] = useState<UsbLink>(initial);
  // Which Wi-Fi networks may reach this link's side: their canReach lists hold the link's id.
  const [reachedBy, setReachedBy] = useState<string[]>(config.groups.filter((g) => g.canReach.includes(initial.id)).map((g) => g.id));
  const [newSubnet, setNewSubnet] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const set = (patch: Partial<UsbLink>) => setL((x) => ({ ...x, ...patch }));
  const phoneRouter = l.mode === "PHONE_ROUTER";
  const groups = config.groups;
  const otherLinks = config.usbLinks.filter((x) => x.id !== initial.id);
  const subnetError = newSubnet.trim() === "" ? null : validateRemoteSubnet(newSubnet.trim());

  const save = () => {
    const built: UsbLink = {
      ...l,
      name: l.name.trim(),
      serial: normalizeSerial(l.serial) ?? l.serial.trim().toUpperCase(),
      gateway: l.gateway.trim(),
      peerIp: l.peerIp.trim(),
      dns1: l.dns1.trim(),
      dns2: l.dns2.trim(),
      canReach: [...groups.map((g) => g.id), ...otherLinks.map((x) => x.id)].filter((id) => l.canReach.includes(id)),
    };
    const candidate: PhoneConfig = {
      ...config,
      usbLinks: isNew ? [...config.usbLinks, built] : config.usbLinks.map((x) => (x.id === built.id ? built : x)),
      groups: config.groups.map((g) => {
        const has = g.canReach.includes(built.id);
        const want = reachedBy.includes(g.id);
        if (has === want) return g;
        return { ...g, canReach: want ? [...g.canReach, built.id] : g.canReach.filter((x) => x !== built.id) };
      }),
    };
    const p = linkProblems(candidate, built);
    setProblems(p);
    if (p.length === 0) onSave(candidate);
  };

  return (
    <Stack gap="sm">
      <Problems problems={problems} />
      <TextInput label={ownPage ? "Name" : "Name (only shown in the app)"} value={l.name} onChange={(e) => set({ name: e.currentTarget.value })} readOnly={readOnly} />
      <TextInput
        label="RC32 serial"
        description="The board's factory MAC as 12 hex digits (its USB serial number)."
        value={l.serial}
        onChange={(e) => set({ serial: e.currentTarget.value })}
        readOnly={readOnly || !isNew}
        ff="monospace"
      />
      <SwitchRow label="Switched on" description="Off: SegAP leaves this RC32 alone." checked={l.enabled} onChange={(v) => set({ enabled: v })} disabled={readOnly} />

      <SectionLabel>Direction</SectionLabel>
      <Group gap="xs">
        <Badge variant="light" size="lg" radius="sm" style={{ textTransform: "none" }}>
          {modeLabels[l.mode] ?? l.mode}
        </Badge>
      </Group>
      <Alert variant="light" color="gray" icon={<IconInfoCircle size={16} />} p="xs">
        <Text size="xs">
          Change the direction {ownPage ? "on the HaLow boards page" : "in the app"} with the RC32 plugged in: SegAP changes the RC32 and the link together. The
          addressing below is kept for both directions.
        </Text>
      </Alert>

      <SectionLabel>Addressing{phoneRouter ? "" : ` (used when the ${noun} is the router)`}</SectionLabel>
      <Group grow align="flex-start">
        <TextInput label={`${noun.charAt(0).toUpperCase()}${noun.slice(1)}'s address`} value={l.gateway} onChange={(e) => set({ gateway: e.currentTarget.value })} readOnly={readOnly} />
        <NumberInput
          label="Prefix /"
          value={l.prefix}
          min={16}
          max={30}
          allowDecimal={false}
          onChange={(v) => set({ prefix: typeof v === "number" ? v : Number(v) || 0 })}
          readOnly={readOnly}
          maw={110}
        />
      </Group>
      {networkCidr(l.gateway, l.prefix) && (
        <Hint>
          Subnet {networkCidr(l.gateway, l.prefix)} · mask {netmaskText(l.prefix)}
        </Hint>
      )}
      <TextInput label="RC32 address" value={l.peerIp} onChange={(e) => set({ peerIp: e.currentTarget.value })} readOnly={readOnly} />
      <Group grow>
        <TextInput label="DNS 1 for the RC32" value={l.dns1} onChange={(e) => set({ dns1: e.currentTarget.value })} readOnly={readOnly} />
        <TextInput label="DNS 2 (optional)" value={l.dns2} onChange={(e) => set({ dns2: e.currentTarget.value })} readOnly={readOnly} />
      </Group>
      {phoneRouter && <Hint>SegAP writes these into the RC32 when saved (it restarts). The {noun} runs no DHCP server here: the RC32's address is fixed.</Hint>}

      {phoneRouter ? (
        <>
          <SectionLabel>Access</SectionLabel>
          <SwitchRow label="Internet access" description={`The RC32 side uses the ${noun}'s internet connection.`} checked={l.internet} onChange={(v) => set({ internet: v })} disabled={readOnly} />
          <SwitchRow
            label={ownPage ? "Reach your tailnet" : "Reach your tailnet (Tailscale app)"}
            description={`Devices on the RC32 side reach your tailnet (100.x) through the ${noun}.`}
            checked={l.tailscale}
            onChange={(v) => set({ tailscale: v })}
            disabled={readOnly}
          />
        </>
      ) : (
        <>
          <SectionLabel>Internet</SectionLabel>
          <SwitchRow
            label="Use as internet source for the hotspot"
            description={router
              ? `When the RC32 has internet, networks can pick it as their uplink (usb:…), and the ${noun} may use it (only the internet, not the RC32's own networks).`
              : "When the RC32 has internet, the hotspot's devices use it (only the internet, not the RC32's own networks). Otherwise the phone's own connection."}
            checked={l.internetSource}
            onChange={(v) => set({ internetSource: v })}
            disabled={readOnly}
          />
        </>
      )}

      <SectionLabel>Access to other networks</SectionLabel>
      {groups.length === 0 && otherLinks.length === 0 ? (
        <Hint>There are no other networks.</Hint>
      ) : (
        <>
          <Hint>Devices on the RC32 side can open connections to devices in the selected networks. One-way: those can only answer.</Hint>
          <Chip.Group multiple value={l.canReach} onChange={(v) => !readOnly && set({ canReach: v })}>
            <Group gap={6}>
              {groups.map((g) => (
                <Chip key={g.id} value={g.id} size="sm" disabled={readOnly}>
                  {g.name} · {networkCidr(g.gateway, g.prefix) || "?"}
                </Chip>
              ))}
              {otherLinks.map((x) => (
                <Chip key={x.id} value={x.id} size="sm" disabled={readOnly}>
                  {x.name}
                  {x.mode === "PHONE_ROUTER" && linkCidr(x) ? ` · ${linkCidr(x)}` : ""}
                </Chip>
              ))}
            </Group>
          </Chip.Group>
        </>
      )}

      <SectionLabel>Which Wi-Fi networks may reach the RC32 side</SectionLabel>
      {groups.length === 0 ? (
        <Hint>There are no Wi-Fi networks.</Hint>
      ) : (
        <>
          <Hint>Their devices can open connections to the RC32 and the networks behind it (its HaLow network…). One-way.</Hint>
          <Chip.Group multiple value={reachedBy} onChange={(v) => !readOnly && setReachedBy(v)}>
            <Group gap={6}>
              {groups.map((g) => (
                <Chip key={g.id} value={g.id} size="sm" disabled={readOnly}>
                  {g.name}
                </Chip>
              ))}
            </Group>
          </Chip.Group>
        </>
      )}

      <SectionLabel>Networks behind the RC32 (optional)</SectionLabel>
      <Hint>Subnets the RC32 serves itself (its HaLow or Wi-Fi network), so the {noun}'s networks can reach them through it. Like 192.168.150.0/24.</Hint>
      <Group gap={6}>
        {l.remoteSubnets.length === 0 && <Text size="sm" c="dimmed">None.</Text>}
        {l.remoteSubnets.map((s) => (
          <Badge
            key={s}
            variant="light"
            size="lg"
            radius="sm"
            style={{ textTransform: "none" }}
            rightSection={
              !readOnly && (
                <ActionIcon size="xs" variant="transparent" onClick={() => set({ remoteSubnets: l.remoteSubnets.filter((x) => x !== s) })} aria-label={`Remove ${s}`}>
                  <IconX size={12} />
                </ActionIcon>
              )
            }
          >
            {s}
          </Badge>
        ))}
      </Group>
      {!readOnly && (
        <Group align="flex-start" gap="xs">
          <TextInput placeholder="192.168.150.0/24" value={newSubnet} onChange={(e) => setNewSubnet(e.currentTarget.value.trim())} error={subnetError} w={220} ff="monospace" />
          <Button
            variant="default"
            disabled={newSubnet === "" || !!subnetError || l.remoteSubnets.includes(newSubnet)}
            onClick={() => {
              set({ remoteSubnets: [...l.remoteSubnets, newSubnet] });
              setNewSubnet("");
            }}
          >
            Add
          </Button>
        </Group>
      )}

      <SectionLabel>The RC32's pages</SectionLabel>
      <SwitchRow
        label={`Let other apps on this ${noun} reach the RC32`}
        description="Off: only SegAP (and its built-in web page) can open the RC32's pages."
        checked={l.otherAppsMayReach}
        onChange={(v) => set({ otherAppsMayReach: v })}
        disabled={readOnly}
      />
      <Hint>The RC32 login SegAP uses is kept on the {noun}, apart from these settings; set it on {ownPage ? "the HaLow boards page" : "the unit's page (admins)"}.</Hint>

      {!readOnly && (
        <Group justify="flex-end" mt="md">
          <Button variant="default" onClick={onCancel}>
            Cancel
          </Button>
          <Button onClick={save}>{isNew ? "Add USB link" : "Apply"}</Button>
        </Group>
      )}
    </Stack>
  );
}

function AddLinkModal({ config, ownPage, noun, onClose, onNext }: { config: PhoneConfig; ownPage: boolean; noun: string; onClose: () => void; onNext: (l: UsbLink) => void }) {
  const [serial, setSerial] = useState("");
  const [name, setName] = useState("");
  const n = normalizeSerial(serial);
  const taken = n !== null && config.usbLinks.some((l) => l.serial === n);
  const error = serial === "" ? null : n === null ? "12 hex digits, like 0E5EA100DD60" : taken ? "This RC32 already has a USB link" : null;
  return (
    <Modal opened onClose={onClose} title="New USB link">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (n && !taken) onNext(suggestUsbLink(config, n, name.trim() || `RC32 ${n.slice(-4)}`));
        }}
      >
        <Stack gap="sm">
          <Text size="sm" c="dimmed">
            {ownPage
              ? `Add a link here to prepare the ${noun} before the board arrives.`
              : "Usually the app adds the link when an RC32 is plugged in. Add one here to prepare a phone before the board arrives."}
          </Text>
          <TextInput label="RC32 serial" placeholder="0E5EA100DD60" value={serial} onChange={(e) => setSerial(e.currentTarget.value)} error={error} data-autofocus ff="monospace" />
          <TextInput label="Name" placeholder={n ? `RC32 ${n.slice(-4)}` : "RC32"} value={name} onChange={(e) => setName(e.currentTarget.value)} />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!n || taken}>
              Next
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

export function UsbLinksEditor({ config, onChange, readOnly, router = false, ownPage = false, ...p }: EditorProps) {
  const noun = nounOf({ router, ...p });
  const [editing, setEditing] = useState<{ link: UsbLink; isNew: boolean } | null>(null);
  const [adding, setAdding] = useState(false);

  const remove = (l: UsbLink) =>
    modals.openConfirmModal({
      title: `Delete ${linkLabel(l)}?`,
      children: <Text size="sm">SegAP stops using this RC32 and its USB link goes down. Networks lose their access to it. The RC32 keeps its own settings.</Text>,
      labels: { confirm: "Delete link", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => onChange(withoutLink(config, l.id)),
    });

  return (
    <Stack gap="sm">
      <Group justify="space-between">
        <Text size="sm" c="dimmed">
          RC32 (HaLowRouter) boards on the {noun}'s USB port.{router ? "" : " Root only;"} Saving applies at once without restarting the hotspot. At most {MAX_USB_LINKS}.
        </Text>
        {!readOnly && (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setAdding(true)} disabled={config.usbLinks.length >= MAX_USB_LINKS}>
            Add USB link
          </Button>
        )}
      </Group>
      <EditorTable
        ownPage={ownPage}
        data={config.usbLinks}
        rowKey={(l) => l.id}
        minWidth={720}
        onRowClick={(l) => setEditing({ link: l, isNew: false })}
        empty={<Empty title="No USB links">Plug an RC32 into the {noun}'s USB port{ownPage ? "" : ` and add it in ${router ? "LuCI" : "the app"}`}, or add one here.</Empty>}
        columns={[
          {
            key: "on",
            header: "On",
            render: (l) => (
              <Switch
                size="sm"
                checked={l.enabled}
                disabled={readOnly}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => onChange({ ...config, usbLinks: config.usbLinks.map((x) => (x.id === l.id ? { ...x, enabled: e.currentTarget.checked } : x)) })}
                aria-label={`Switch ${l.name}`}
              />
            ),
          },
          { key: "name", header: "Link", render: (l) => <Text size="sm" fw={500}>{linkLabel(l)}</Text>, sort: (l) => l.name },
          { key: "serial", header: "Serial", render: (l) => <Mono>{l.serial}</Mono> },
          { key: "mode", header: "Direction", render: (l) => (router ? ROUTER_USB_MODE_LABELS : USB_MODE_LABELS)[l.mode] ?? l.mode },
          {
            key: "addr",
            header: "Addressing",
            render: (l) => (l.mode === "PHONE_ROUTER" ? <Mono>{`${linkCidr(l) || DASH} · RC32 ${l.peerIp || DASH}`}</Mono> : <Text size="sm" c="dimmed">from the RC32 (DHCP)</Text>),
          },
          { key: "behind", header: "Behind", render: (l) => (l.remoteSubnets.length ? l.remoteSubnets.join(", ") : DASH), wide: true },
          {
            key: "actions",
            header: "",
            align: "right",
            render: (l) => (
              <Group gap={4} justify="flex-end" wrap="nowrap" onClick={(e) => e.stopPropagation()}>
                <Tooltip label={readOnly ? "View" : "Edit"} withArrow>
                  <ActionIcon variant="subtle" onClick={() => setEditing({ link: l, isNew: false })} aria-label="Edit">
                    <IconPencil size={16} />
                  </ActionIcon>
                </Tooltip>
                {!readOnly && (
                  <ActionIcon variant="subtle" color="red" onClick={() => remove(l)} aria-label="Delete">
                    <IconTrash size={16} />
                  </ActionIcon>
                )}
              </Group>
            ),
          },
        ]}
      />
      {adding && (
        <AddLinkModal
          config={config}
          ownPage={ownPage}
          noun={noun}
          onClose={() => setAdding(false)}
          onNext={(l) => {
            setAdding(false);
            setEditing({ link: l, isNew: true });
          }}
        />
      )}
      <Drawer opened={editing !== null} onClose={() => setEditing(null)} position="right" size="lg" title={editing ? (editing.isNew ? "New USB link" : linkLabel(editing.link)) : ""}>
        {editing && (
          <LinkForm
            key={editing.link.id + String(editing.isNew)}
            config={config}
            initial={editing.link}
            isNew={editing.isNew}
            readOnly={readOnly}
            router={router}
            noun={noun}
            ownPage={ownPage}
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
