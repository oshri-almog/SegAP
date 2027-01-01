/*
 * USB links: RC32 (HaLowRouter) boards on the phone's USB port (root only), the app's UsbLinkEditScreen. The
 * direction can only be changed in the app (SegAP changes the RC32 over its USB console at the same time). A device's
 * own page (ownPage) uses the form alone (LinkForm), in plainer words, and lets the direction of a new link be chosen.
 * On an ESP32 device (0.3) each board has the form "What is this board for?" (BoardJob.tsx) in the place of the
 * direction; the list shows what it does, its login and what it refused, and new boards ask for their job.
 */
import { ActionIcon, Alert, Anchor, Badge, Button, Chip, Collapse, Drawer, Group, Modal, NumberInput, Radio, Stack, Switch, Text, TextInput, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconInfoCircle, IconPencil, IconPlus, IconTrash, IconX } from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import { Empty, Hint, Mono } from "../../../components/basics";
import { DASH } from "../../../lib/format";
import { netmaskText, networkCidr, normalizeSerial } from "../../../lib/ipv4";
import {
  MAX_USB_LINKS,
  type PhoneConfig,
  type UsbLink,
  allProblems,
  linkCidr,
  linkLabel,
  suggestUsbLink,
  validateRemoteSubnet,
  validateUsbLinks,
  withoutLink,
} from "../../../lib/phoneConfig";
import { type EspContext, JOBS, boardOf, formOf, formProblems, jobOf, jobText, pluggedIn, readEsp32, replaceBoard, setEsp32, setJob } from "../../../lib/esp32";
import { jsonEqual } from "../../../lib/json";
import { type Rc32Link, ROUTER_USB_MODE_LABELS, USB_MODE_LABELS } from "../../../lib/telemetry";
import { EspAction } from "../EspAction";
import { BoardJobFields } from "./BoardJob";
import { EditorTable } from "./EditorTable";
import { type EditorProps, Problems, SectionLabel, SwitchRow, nounOf } from "./shared";

/** Problems of `link` in `c` (UsbOps.linkErrors): its own, and pair problems that name it. */
function linkProblems(c: PhoneConfig, link: UsbLink): string[] {
  const label = linkLabel(link);
  return validateUsbLinks(c).filter((p) => p.startsWith(`${label}: `) || p.includes(label) || !p.includes(": "));
}

const LOGIN_TEXT: Record<string, string> = {
  unknown: "Its login isn't known yet", refused: "It refuses the stored login", asked: "This server was asked for its login (see the Overview)", locked: "Too many wrong logins: it accepts none for a while",
};

/** What is wrong with a board on an ESP32 device, and what it waits for. */
export function BoardState({ b, esp, canTry }: { b: Rc32Link | undefined; esp: EspContext; canTry: boolean }) {
  if (!pluggedIn(b)) return <Text size="xs" c="dimmed">Not plugged in</Text>;
  const login = b.login && b.login !== "ok" ? LOGIN_TEXT[b.login] : null;
  return (
    <Stack gap={2}>
      {b.error && <Text size="xs" c="red">{b.error}</Text>}
      {login && <Text size="xs" c="orange">{login}</Text>}
      {b.failed && (
        <Group gap={6}>
          <Text size="xs" c="red">Settings not taken: {b.failed}</Text>
          {canTry && b.serial && <EspAction size="compact-xs" deviceId={esp.deviceId} online={esp.online} path="/usb/apply" body={{ serial: b.serial }} done="The settings are sent to the board again.">Try again</EspAction>}
        </Group>
      )}
      {!b.failed && !login && b.pending && <Text size="xs" c="orange">New settings wait to be sent</Text>}
      {b.factoryLogin && <Text size="xs" c="orange">Still has HaLowRouter's own password</Text>}
      {!b.error && !login && !b.failed && !b.pending && !b.factoryLogin && <Text size="xs" c="dimmed">{b.up ? "Ready" : "Link down"}{b.where ? `, ${b.where}` : ""}</Text>}
    </Stack>
  );
}

/** Boards that nobody has given a job, and the region of all of them. */
function EspBoards({ config, onChange, readOnly, esp, onOpen }: EditorProps & { esp: EspContext; onOpen: (l: UsbLink, isNew: boolean) => void }) {
  const gone = config.usbLinks.filter((l) => !pluggedIn(boardOf(esp.tel, l)));
  const fresh = esp.tel.rc32.filter((b) => b.serial && pluggedIn(b)).map((b) => ({ b, l: config.usbLinks.find((x) => x.serial === b.serial) ?? config.usbLinks.find((x) => x.id === b.linkId) })).filter(({ l }) => !l || jobOf(config, l) === "");
  return (
    <>
      <TextInput label="HaLow region of all boards" description="Two letters, like US. Empty: as each board has it. In the EU there are only five channels of 1 MHz for all radios. Boards whose region changes restart." value={readEsp32(config).halowRegion} maxLength={2}
        placeholder="none" readOnly={readOnly} maw={420} onChange={(e) => onChange(setEsp32(config, "halowRegion", e.currentTarget.value.trim().toUpperCase() || undefined))} />
      {fresh.map(({ b, l }) => (
        <Alert key={b.serial} color="blue" variant="light" title={`${b.name ?? b.serial} is new: what is this board for?`}>
          <Group gap="xs">
            {!readOnly && (l || config.usbLinks.length < MAX_USB_LINKS) && (
              <Button size="xs" onClick={() => onOpen(l ?? suggestUsbLink(config, b.serial!, b.name ?? `RC32 ${b.serial!.slice(-4)}`), !l)}>Choose</Button>
            )}
            {!readOnly && gone.filter((x) => x.id !== l?.id).map((x) => (
              <Button key={x.id} size="xs" variant="default" onClick={() => onChange(replaceBoard(config, x.id, b.serial!))}>Use in place of {linkLabel(x)}</Button>
            ))}
            {!l && config.usbLinks.length >= MAX_USB_LINKS && <Text size="sm">{MAX_USB_LINKS} boards are stored, more aren't possible: use it in place of another, or delete one that is gone.</Text>}
            {!l && config.usbLinks.length < MAX_USB_LINKS && b.error && <Text size="sm">{b.error}</Text>}
          </Group>
        </Alert>
      ))}
    </>
  );
}

/** On an ESP32 device the rest of a link is folded away below its job. */
function Rest({ fold, children }: { fold: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (!fold) return <>{children}</>;
  return (
    <>
      <Anchor component="button" type="button" size="sm" w="fit-content" aria-expanded={open} onClick={() => setOpen((x) => !x)}>Access, networks behind it, addresses</Anchor>
      <Collapse expanded={open}><Stack gap="sm">{children}</Stack></Collapse>
    </>
  );
}

export function LinkForm({
  config,
  initial,
  isNew,
  readOnly,
  onSave,
  onCancel,
  router,
  noun,
  ownPage,
  problems: refused = [],
  saving = false,
  boardSubnets = [],
  esp = null,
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
  /** The own page: why the device refused the link, and whether it is being sent. */
  problems?: string[];
  saving?: boolean;
  /** The own page: the subnets the board says it serves. */
  boardSubnets?: readonly string[];
  esp?: EspContext | null;
}) {
  const modeLabels = router ? ROUTER_USB_MODE_LABELS : USB_MODE_LABELS;
  const board = ownPage ? "board" : "RC32";
  const [l, setL] = useState<UsbLink>(initial);
  // Which Wi-Fi networks may reach this link's side: their canReach lists hold the link's id.
  const [reachedBy, setReachedBy] = useState<string[]>(config.groups.filter((g) => g.canReach.includes(initial.id)).map((g) => g.id));
  const [newSubnet, setNewSubnet] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const set = (patch: Partial<UsbLink>) => setL((x) => ({ ...x, ...patch }));
  // an ESP32 device 0.3: the board's job, which decides the direction; untouched it changes nothing
  const v3 = esp?.board.carriers ? esp : null;
  const [was] = useState(() => (v3 ? formOf(config, initial, v3.tel) : null));
  const [job, setJobForm] = useState(was);
  const phoneRouter = job?.job ? job.job === "ap" || job.job === "gateway" || (job.job === "none" && l.mode === "PHONE_ROUTER") : l.mode === "PHONE_ROUTER";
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
    const changed = v3 && job && !jsonEqual(job, was) ? job : null;
    const formErrors = changed ? formProblems(initial, changed) : [];
    if (formErrors.length > 0) return setProblems(formErrors);
    let candidate: PhoneConfig = {
      ...config,
      usbLinks: isNew ? [...config.usbLinks, built] : config.usbLinks.map((x) => (x.id === built.id ? built : x)),
      groups: config.groups.map((g) => {
        const has = g.canReach.includes(built.id);
        const want = reachedBy.includes(g.id);
        if (has === want) return g;
        return { ...g, canReach: want ? [...g.canReach, built.id] : g.canReach.filter((x) => x !== built.id) };
      }),
    };
    if (changed) candidate = setJob(candidate, built.id, changed);
    const old = new Set(v3 ? allProblems(config, "openwrt", v3.facts) : []);
    const p = v3 ? allProblems(candidate, "openwrt", v3.facts).filter((x) => !old.has(x)) : linkProblems(candidate, built);
    setProblems(p);
    if (p.length === 0) onSave(candidate);
  };

  return (
    <Stack gap="sm">
      <Problems problems={[...problems, ...refused].map((x) => (ownPage ? x.replaceAll("RC32", "board") : x))} />
      <TextInput label={ownPage || v3 ? "Name" : "Name (only shown in the app)"} value={l.name} onChange={(e) => set({ name: e.currentTarget.value })} readOnly={readOnly} />
      <TextInput
        label={ownPage ? "Serial number" : "RC32 serial"}
        description="The board's factory MAC as 12 hex digits (its USB serial number)."
        value={l.serial}
        onChange={(e) => set({ serial: e.currentTarget.value })}
        readOnly={readOnly || !isNew}
        styles={{ input: { fontFamily: "var(--mantine-font-family-monospace)" } }}
      />
      <SwitchRow label="Switched on" description={`Off: SegAP leaves this ${board} alone.`} checked={l.enabled} onChange={(v) => set({ enabled: v })} disabled={readOnly} />

      {v3 && job ? (
        <>
          <BoardJobFields config={config} link={l} form={job} onChange={setJobForm} esp={v3} readOnly={readOnly} />
          <SwitchRow label="Reachable from the tailnet" description="The board's own page and API, at its own address. The route has to be approved once (Tailscale admin console → Machines → this device → Edit route settings)."
            checked={l.shareBoard === true} onChange={(v) => set({ shareBoard: v })} disabled={readOnly} />
        </>
      ) : (
      <>
      <SectionLabel>Direction</SectionLabel>
      {ownPage ? (
        <Radio.Group value={l.mode} onChange={(v) => set({ mode: v === "PHONE_ROUTER" ? "PHONE_ROUTER" : "RC32_ROUTER" })}>
          <Stack gap={6}>
            <Radio
              value="RC32_ROUTER"
              label={`The ${noun} joins the board's network`}
              description={`The board gives the ${noun} an address. The networks here can use the board's internet and reach what is behind it.`}
              disabled={readOnly || !isNew}
            />
            <Radio
              value="PHONE_ROUTER"
              label={`The board gets its connection from the ${noun}`}
              description={`The ${noun} gives the board an address and its internet, for the HaLow network behind the board.`}
              disabled={readOnly || !isNew}
            />
          </Stack>
        </Radio.Group>
      ) : (
        <>
          <Group gap="xs">
            <Badge variant="light" size="lg" radius="sm" style={{ textTransform: "none" }}>
              {modeLabels[l.mode] ?? l.mode}
            </Badge>
          </Group>
          <Alert variant="light" color="gray" icon={<IconInfoCircle size={16} />} p="xs">
            <Text size="xs">
              Change the direction in the app with the RC32 plugged in: SegAP changes the RC32 and the link together. The
              addressing below is kept for both directions.
            </Text>
          </Alert>
        </>
      )}
      {ownPage && !isNew && <Hint>To change it, use "Switch direction" in the list: the board is told first.</Hint>}
      </>
      )}

      <Rest fold={!!v3}>
      {(!ownPage || phoneRouter) && (
        <>
          <SectionLabel>Addressing{phoneRouter ? "" : ` (used when the ${noun} is the router)`}</SectionLabel>
          <Group grow align="flex-start">
            <TextInput label={`${noun.charAt(0).toUpperCase()}${noun.slice(1)}'s address`} value={l.gateway} placeholder={v3 ? "chosen by SegAP" : undefined} onChange={(e) => set({ gateway: e.currentTarget.value })} readOnly={readOnly} />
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
          <TextInput label={ownPage ? "Board's address" : "RC32 address"} value={l.peerIp} placeholder={v3 ? "chosen by SegAP" : undefined} onChange={(e) => set({ peerIp: e.currentTarget.value })} readOnly={readOnly} />
          <Group grow>
            <TextInput label={`DNS 1 for the ${board}`} value={l.dns1} onChange={(e) => set({ dns1: e.currentTarget.value })} readOnly={readOnly} />
            <TextInput label="DNS 2 (optional)" value={l.dns2} onChange={(e) => set({ dns2: e.currentTarget.value })} readOnly={readOnly} />
          </Group>
          {phoneRouter && <Hint>SegAP writes these into the {board} when saved (it restarts). The {noun} runs no DHCP server here: the {board}'s address is fixed.</Hint>}
        </>
      )}

      {phoneRouter ? (
        <>
          <SectionLabel>Access</SectionLabel>
          <SwitchRow label="Internet access" description={`${ownPage ? "The board and what is behind it use" : "The RC32 side uses"} the ${noun}'s internet connection.`} checked={l.internet} onChange={(v) => set({ internet: v })} disabled={readOnly} />
          <SwitchRow
            label={v3 ? "May reach the tailnet" : ownPage ? "Reach your tailnet" : "Reach your tailnet (Tailscale app)"}
            description={v3 ? "The board itself and the networks behind it." : `Devices on the ${board} side reach your tailnet (100.x) through the ${noun}.`}
            checked={l.tailscale}
            onChange={(v) => set({ tailscale: v })}
            disabled={readOnly}
          />
        </>
      ) : v3 ? (
        <Hint>Internet access, the tailnet and networks behind it: only while SegAP is its router (access point, mesh gateway).</Hint>
      ) : (
        <>
          <SectionLabel>Internet</SectionLabel>
          <SwitchRow
            label={ownPage ? "Use the board's internet" : "Use as internet source for the hotspot"}
            description={ownPage
              ? "When the board has internet, networks can choose it as their internet connection (Networks page). Only the internet, not the board's own networks."
              : router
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
          <Hint>Devices on the {board} side can open connections to devices in the selected networks. One-way: those can only answer.</Hint>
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

      <SectionLabel>Which Wi-Fi networks may reach the {board} side</SectionLabel>
      {groups.length === 0 ? (
        <Hint>There are no Wi-Fi networks.</Hint>
      ) : (
        <>
          <Hint>Their devices can open connections to the {board} and the networks behind it (its HaLow network…). One-way.</Hint>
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

      <SectionLabel>Networks behind the {board} (optional)</SectionLabel>
      <Hint>Subnets the {board} serves itself (its HaLow or Wi-Fi network), so the {noun}'s networks can reach them through it. Like 192.168.150.0/24.</Hint>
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
          {boardSubnets.some((s) => !l.remoteSubnets.includes(s)) && (
            <Button variant="default" onClick={() => set({ remoteSubnets: [...new Set([...l.remoteSubnets, ...boardSubnets])] })}>
              Fill in from the board
            </Button>
          )}
        </Group>
      )}

      {!ownPage && !v3 && (
        <>
          <SectionLabel>The RC32's pages</SectionLabel>
          <SwitchRow
            label={`Let other apps on this ${noun} reach the RC32`}
            description="Off: only SegAP (and its built-in web page) can open the RC32's pages."
            checked={l.otherAppsMayReach}
            onChange={(v) => set({ otherAppsMayReach: v })}
            disabled={readOnly}
          />
        </>
      )}
      </Rest>
      {!ownPage && <Hint>The RC32 login SegAP uses is kept on {v3 ? "SegAP" : `the ${noun}`}, apart from these settings; set it on the unit's page (admins).</Hint>}

      {!readOnly && (
        <Group justify="flex-end" mt="md">
          <Button variant="default" onClick={onCancel} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={save} loading={saving}>
            {isNew ? (ownPage ? "Add board" : "Add USB link") : ownPage ? "Save" : "Apply"}
          </Button>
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

export function UsbLinksEditor(props: EditorProps) {
  const { config, onChange, readOnly, router = false, ownPage = false, esp = null, ...p } = props;
  const v3 = esp?.board.carriers ? esp : null;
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
          {v3
            ? `HaLow boards (HaLowRouter) on SegAP's USB ports: up to ${MAX_USB_LINKS}, three on a hub and one on the main port. A board whose settings change restarts, about 15 seconds.`
            : `RC32 (HaLowRouter) boards on the ${noun}'s USB port.${router ? "" : " Root only;"} Saving applies at once without restarting the hotspot. At most ${MAX_USB_LINKS}.`}
        </Text>
        {!readOnly && (
          <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setAdding(true)} disabled={config.usbLinks.length >= MAX_USB_LINKS}>
            Add USB link
          </Button>
        )}
      </Group>
      {v3 && <EspBoards {...props} esp={v3} onOpen={(link, isNew) => setEditing({ link, isNew })} />}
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
          v3 ? {
            key: "mode",
            header: "Job",
            render: (l) => {
              const job = jobOf(config, l);
              return (
                <Stack gap={0}>
                  <Text size="sm">{jobText(config, l)}</Text>
                  <Tooltip label={ROUTER_USB_MODE_LABELS[l.mode]} withArrow><Text size="xs" c="dimmed" w="fit-content">{job && job !== "hand" ? JOBS[job].line : ""}</Text></Tooltip>
                </Stack>
              );
            },
          } : { key: "mode", header: "Direction", render: (l) => (router ? ROUTER_USB_MODE_LABELS : USB_MODE_LABELS)[l.mode] ?? l.mode },
          ...(v3 ? [{ key: "state", header: "State", render: (l: UsbLink) => <BoardState b={boardOf(v3.tel, l)} esp={v3} canTry={!readOnly} /> }] : []),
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
      {v3 && !readOnly && config.usbLinks.length > 0 && (
        <Group gap="xs">
          <EspAction deviceId={v3.deviceId} online={v3.online} path="/usb/apply" done="SegAP chooses the channels again and sends its boards what they miss. A board restarts when its settings change.">Choose channels again</EspAction>
          <Hint>SegAP chose the automatic HaLow channels so that they don't disturb each other. Something changed around here?</Hint>
        </Group>
      )}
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
      <Drawer opened={editing !== null} onClose={() => setEditing(null)} position="right" size="lg" title={editing ? (editing.isNew ? (v3 ? `New board: ${linkLabel(editing.link)}` : "New USB link") : linkLabel(editing.link)) : ""}>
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
