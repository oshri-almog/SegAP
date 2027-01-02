/*
 * An ESP32 device's own parts (the tab "Hardware"), under the headings of its setup page: the internet sources, the
 * Wi-Fi networks to join, Ethernet, the USB adapter, the main USB-C port, its radio, its place and GPS, the SD card, MQTT
 * and Home Assistant (with the rtl433 receivers' part), and who installs new firmware.
 * A port is LAN when a network names it and WAN when the uplinks do: the pages show that as one choice. Absent keys stay
 * absent (the device's defaults), so nothing is stored that nobody chose. A device from before 0.3 has only the parts it knows.
 */
import { ActionIcon, Alert, Anchor, Button, Collapse, Group, NumberInput, Paper, SegmentedControl, Select, Stack, Text, TextInput } from "@mantine/core";
import { IconArrowDown, IconArrowUp, IconPlus, IconTrash } from "@tabler/icons-react";
import {
  ESP32_TEXTS, ETH_MODULES, MAX_ESP32_UPLINKS, MAX_ESP32_WIFI, esp32MqttProblems, esp32UpdateProblems, type Esp32Port, type Esp32Settings, type PortAddress,
  type PortLookResult, type PortRole, type UpdateAuto,
} from "@segap/shared";
import { type ReactNode, lazy, useState } from "react";
import { Hint } from "../../../components/common";
import { type EspContext, PORT_LABELS, networkOn, noEthernet, pinnedTo, readEsp32, roleOf, setEsp32, setPort, setUplinks, uplinkChoices, uplinkLabel } from "../../../lib/esp32";
import { isMasked } from "../../../lib/phoneConfig";
import type { NetPort } from "../../../lib/telemetry";
import { EspAction } from "../EspAction";
import { LocationFields } from "./LocationFields";
import { type EditorProps, SecretInput, SwitchRow } from "./shared";

// MapLibre loads only when the picker opens.
const LocationPicker = lazy(() => import("./LocationPicker"));

/** What every part below gets: the settings with the defaults filled in, and `set` for one key of `esp32`. */
interface Part extends EditorProps {
  esp: EspContext;
  e: Esp32Settings;
  set: (path: string, value: unknown) => void;
}

function Section({ title, children, hint }: { title: string; children: ReactNode; hint?: ReactNode }) {
  return (
    <Paper withBorder radius="md" p="md" component="section" aria-label={title}>
      <Stack gap="sm">
        <Text fw={600}>{title}</Text>
        {hint && <Hint>{hint}</Hint>}
        {children}
      </Stack>
    </Paper>
  );
}

function Fold({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Stack gap="xs">
      <Anchor component="button" type="button" size="sm" w="fit-content" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? "▾" : "▸"} {label}
      </Anchor>
      <Collapse expanded={open}>
        <Stack gap="sm">{children}</Stack>
      </Collapse>
    </Stack>
  );
}

/** A whole number; emptied: the device's default. */
function Num({ p, path, label, value, min, max, description, w = 170 }: { p: Part; path: string; label: string; value: number; min: number; max: number; description?: string; w?: number }) {
  return (
    <NumberInput label={label} description={description} value={value} min={min} max={max} allowDecimal={false} w={w} readOnly={p.readOnly}
      onChange={(v) => p.set(path, v === "" ? undefined : Number(v))} />
  );
}

function Flag({ p, path, label, value, description }: { p: Part; path: string; label: string; value: boolean; description?: string }) {
  return <SwitchRow label={label} description={description} checked={value} onChange={(v) => p.set(path, v)} disabled={p.readOnly} />;
}

/** One line on a port as the device reports it. */
export function portText(p: NetPort | undefined): { text: string; bad: boolean } {
  if (!p) return { text: "Not switched on", bad: false };
  const parts = [p.model, p.error ?? (!p.present ? "not found" : p.up ? "connected" : p.up === false ? "no cable" : null), p.mbit ? `${p.mbit} Mbit/s` : null];
  return { text: parts.filter(Boolean).join(", ") || "Not switched on", bad: !!p.error };
}
function PortState({ esp, port }: { esp: EspContext; port: Esp32Port }) {
  const s = portText(esp.tel.router?.ports.find((x) => x.name === port));
  return <Text size="sm" c={s.bad ? "red" : "dimmed"}>Now: {s.text}</Text>;
}

/* ---------------------------------------------------------------- WAN / Uplinks */

function Uplinks(p: Part) {
  const { config, onChange, esp, e, readOnly } = p;
  const order = e.uplinks;
  const left = uplinkChoices(config, esp).filter((n) => !order.includes(n));
  const change = (next: string[]) => onChange(setUplinks(config, next));
  const swap = (i: number, d: number) => {
    const next = [...order];
    [next[i], next[i + d]] = [next[i + d]!, next[i]!];
    change(next);
  };
  const v3 = esp.board.carriers;
  return (
    <Section title="WAN / Uplinks" hint="Where SegAP gets its internet. The first one that works is used; when it fails, the next one takes over.">
      <Stack gap={6}>
        {order.map((n, i) => {
          const label = uplinkLabel(config, n);
          const users = pinnedTo(config, n);
          return (
            <Group key={n} gap="xs" wrap="wrap" justify="space-between" data-uplink={n}>
              <Text size="sm" fw={500} style={{ flex: 1, minWidth: 160 }}>
                {i + 1}. {label}
                {users.length > 0 && <Text span size="xs" c="dimmed"> · {users.join(", ")} uses it by name</Text>}
              </Text>
              <Group gap={6} wrap="nowrap">
                {v3 && (
                  <Select size="xs" w={200} aria-label={`Check of ${label}`} allowDeselect={false} readOnly={readOnly} value={e.uplinkCheck[n] ?? "internet"}
                    data={[{ value: "internet", label: "The internet must answer" }, { value: "gateway", label: "Its gateway must answer" }]}
                    onChange={(v) => {
                      const next: Record<string, unknown> = { ...e.uplinkCheck, [n]: v };
                      if (v !== "gateway") delete next[n];
                      p.set("uplinkCheck", next);
                    }} />
                )}
                <ActionIcon variant="subtle" aria-label={`${label} up`} disabled={readOnly || i === 0} onClick={() => swap(i, -1)}><IconArrowUp size={16} /></ActionIcon>
                <ActionIcon variant="subtle" aria-label={`${label} down`} disabled={readOnly || i === order.length - 1} onClick={() => swap(i, 1)}><IconArrowDown size={16} /></ActionIcon>
                <ActionIcon variant="subtle" color="red" aria-label={`Remove ${label}`} disabled={readOnly || order.length === 1} onClick={() => change(order.filter((x) => x !== n))}><IconTrash size={16} /></ActionIcon>
              </Group>
            </Group>
          );
        })}
      </Stack>
      {!readOnly && left.length > 0 && order.length < MAX_ESP32_UPLINKS && (
        <Select size="xs" w={280} placeholder="Add an uplink…" aria-label="Add an uplink" value={null} data={left.map((n) => ({ value: n, label: uplinkLabel(config, n) }))}
          onChange={(v) => v && change([...order, v])} />
      )}
      {v3 && (
        <>
          <Num p={p} path="uplinkFailbackS" label="Go back after (seconds)" value={e.uplinkFailbackS} min={0} max={3600} w={260}
            description="How long a better uplink must work before it is used again. 0: never by itself." />
          <Fold label="Health check">
            <Hint>SegAP pings these two addresses through every uplink. For a network that blocks pings, choose "Its gateway must answer" above.</Hint>
            <Group gap="sm" align="flex-end">
              {[0, 1].map((i) => (
                <TextInput key={i} label={`Address ${i + 1}`} w={170} readOnly={readOnly} value={e.uplinkProbe.hosts[i] ?? ""}
                  onChange={(x) => {
                    const hosts = [e.uplinkProbe.hosts[0] ?? "", e.uplinkProbe.hosts[1] ?? ""];
                    hosts[i] = x.currentTarget.value.trim();
                    p.set("uplinkProbe.hosts", hosts[1] === "" ? hosts.slice(0, 1).filter(Boolean) : hosts);
                  }} />
              ))}
              <Num p={p} path="uplinkProbe.everyS" label="Every (seconds)" value={e.uplinkProbe.everyS} min={2} max={10} />
              <Num p={p} path="uplinkProbe.failN" label="Failed after (rounds)" value={e.uplinkProbe.failN} min={1} max={10} />
              <Num p={p} path="uplinkProbe.okN" label="Works again after (rounds)" value={e.uplinkProbe.okN} min={1} max={10} w={200} />
            </Group>
          </Fold>
        </>
      )}
    </Section>
  );
}

function WifiToJoin(p: Part) {
  const { e, set, readOnly } = p;
  const list = e.wifi;
  return (
    <Section title="Wi-Fi to join" hint={`Tried in this order; one without internet is left after 2 minutes. At most ${MAX_ESP32_WIFI}. SegAP's own hotspot uses the same channel meanwhile.`}>
      {list.length === 0 && <Text size="sm" c="dimmed">None yet.</Text>}
      {list.map((w, i) => {
        const edit = (patch: Partial<typeof w>) => set("wifi", list.map((x, k) => (k === i ? { ...x, ...patch } : x)));
        return (
          <Group key={i} gap="xs" align="flex-end" wrap="wrap">
            {/* the hidden password belongs to the name it was stored with */}
            <TextInput label="Network name" aria-label={`Wi-Fi network ${i + 1}: name`} value={w.ssid} maxLength={32} readOnly={readOnly} style={{ flex: 1, minWidth: 180 }}
              onChange={(x) => edit({ ssid: x.currentTarget.value, ...(isMasked(w.password) ? { password: "" } : {}) })} />
            <div style={{ flex: 1, minWidth: 220 }}>
              <SecretInput label="Password (empty: an open network)" value={w.password ?? ""} onChange={(v) => edit({ password: v })} readOnly={readOnly} />
            </div>
            {!readOnly && (
              <>
                <ActionIcon variant="subtle" size={36} aria-label={`${w.ssid} up`} disabled={i === 0} onClick={() => set("wifi", [...list.slice(0, i - 1), w, list[i - 1]!, ...list.slice(i + 1)])}><IconArrowUp size={16} /></ActionIcon>
                <ActionIcon variant="subtle" color="red" size={36} aria-label={`Forget ${w.ssid}`} onClick={() => set("wifi", list.filter((_, k) => k !== i))}><IconTrash size={16} /></ActionIcon>
              </>
            )}
          </Group>
        );
      })}
      {!readOnly && (
        <Button size="xs" variant="default" w="fit-content" leftSection={<IconPlus size={14} />} disabled={list.length >= MAX_ESP32_WIFI || list.some((w) => w.ssid === "")}
          onClick={() => set("wifi", [...list, { ssid: "", password: "" }])}>
          Add a Wi-Fi network
        </Button>
      )}
    </Section>
  );
}

/* ---------------------------------------------------------------- ports */

const NEW_ADDRESS: PortAddress = { ip: "", prefix: 24, gateway: "", dns1: "1.1.1.1", dns2: "" };

function AddressFields({ p, path, value, port }: { p: Part; path: string; value: PortAddress | null; port: string }) {
  const edit = (patch: Partial<PortAddress>) => p.set(path, { ...(value ?? NEW_ADDRESS), ...patch });
  const text = (key: "ip" | "gateway" | "dns1" | "dns2", label: string) => (
    <TextInput label={label} value={value?.[key] ?? ""} onChange={(x) => edit({ [key]: x.currentTarget.value.trim() })} readOnly={p.readOnly} w={170} />
  );
  return (
    <Stack gap="xs">
      <Text size="sm" fw={500}>Its address</Text>
      <SegmentedControl w="fit-content" size="xs" aria-label={`Address of ${port}`} disabled={p.readOnly} value={value ? "fixed" : "dhcp"}
        data={[{ value: "dhcp", label: "From the network (DHCP)" }, { value: "fixed", label: "Fixed" }]} onChange={(v) => p.set(path, v === "fixed" ? NEW_ADDRESS : undefined)} />
      {value && (
        <Group gap="sm" align="flex-end">
          {text("ip", "Address")}
          <NumberInput label="Prefix /" value={value.prefix} min={1} max={30} allowDecimal={false} w={100} readOnly={p.readOnly} onChange={(v) => edit({ prefix: Number(v) || 0 })} />
          {text("gateway", "Gateway")}
          {text("dns1", "DNS 1")}
          {text("dns2", "DNS 2 (optional)")}
        </Group>
      )}
    </Stack>
  );
}

const ROLES: { value: PortRole; label: string }[] = [
  { value: "lan", label: "LAN: give the connected device internet" },
  { value: "wan", label: "WAN: get internet from the connected device" },
  { value: "off", label: "Off" },
];

/**
 * LAN (with its network), WAN or another choice. LAN counts once its network is chosen, since a port without one is off.
 * [value]: the choice as it is stored; [pick]: stores one, `net` for LAN.
 */
function RoleFields<V extends string>({ p, port, label, value, choices, pick, lan, wan }: {
  p: Part; port: Esp32Port; label: string; value: V | "lan" | "wan"; choices: { value: V | "lan" | "wan"; label: string }[];
  pick: (v: V | "lan" | "wan", net: string) => void; lan?: ReactNode; wan: ReactNode;
}) {
  const { config, readOnly } = p;
  // LAN was chosen and its network wasn't yet
  const [waiting, setWaiting] = useState(false);
  const shown = waiting ? "lan" : value;
  const net = networkOn(config, port);
  const users = value === "wan" ? pinnedTo(config, port) : [];
  return (
    <>
      <Select label={label} data={choices} value={shown} allowDeselect={false} readOnly={readOnly} maw={420}
        onChange={(v) => {
          if (v === "lan" && value !== "lan") return setWaiting(true);
          setWaiting(false);
          if (v && v !== value) pick(v as V, "");
        }} />
      {users.length > 0 && <Hint>{users.join(", ")} uses this port for internet by name. Without it as WAN it uses every uplink.</Hint>}
      {shown === "lan" && (
        <Select label="Network" aria-label={`Network on ${PORT_LABELS[port]}`} placeholder="Choose a network" maw={420} allowDeselect={false} readOnly={readOnly}
          description="Its devices get that network's addresses and rules. One radio or port has the network's own addresses; the others get a small range from SegAP."
          error={waiting ? "Choose the network for this port: until then it stays as it was" : undefined}
          data={config.groups.map((g) => ({ value: g.id, label: g.enabled ? g.name : `${g.name} (switched off)` }))} value={waiting ? null : (net?.id ?? null)}
          onChange={(v) => {
            if (!v) return;
            setWaiting(false);
            pick("lan", v);
          }} />
      )}
      {shown === "lan" && lan}
      {shown === "wan" && wan}
    </>
  );
}

const MODULE_LABELS: Record<(typeof ETH_MODULES)[number], string> = {
  none: "None", auto: "Find it by itself", w5500: "W5500", w6100: "W6100", ch390: "CH390", dm9051: "DM9051", ksz8851snl: "KSZ8851SNL", rmii: "The device's own connector",
};
/** Default wiring of a module on the FireBeetle's header P2. */
const PINS = [["sclk", "SCLK", 20], ["mosi", "MOSI", 21], ["miso", "MISO", 22], ["cs", "CS", 23], ["int", "INT", 51], ["rst", "RST", -1]] as const;

function Ethernet(p: Part) {
  const { config, onChange, esp, e, set, readOnly } = p;
  const module = e.eth.module;
  const none = noEthernet(config, esp.tel);
  const role = roleOf(config, "eth");
  return (
    <Section title="Ethernet" hint="A module on the pin header over SPI (W5500, W6100, CH390, DM9051, KSZ8851SNL), or the device's own connector if it has one.">
      <PortState esp={esp} port="eth" />
      <RoleFields<"off"> p={p} port="eth" label="Ethernet is" value={none && role === "wan" ? "off" : role} choices={ROLES as never}
        pick={(v, net) => {
          const next = setPort(config, "eth", v, net);
          // switched on where no connector is known: look for a module
          onChange(v !== "off" && none ? setEsp32(next, "eth.module", "auto") : next);
        }}
        wan={<AddressFields p={p} path="eth.address" value={e.eth.address} port="Ethernet" />} />
      <Select label="Module" maw={420} readOnly={readOnly} allowDeselect={false} value={module ?? ""}
        data={[{ value: "", label: "The device's own connector, if it has one" }, ...ETH_MODULES.map((m) => ({ value: m, label: MODULE_LABELS[m] }))]} onChange={(v) => set("eth.module", v || undefined)} />
      <EspAction<PortLookResult> deviceId={esp.deviceId} online={esp.online} path="/port/look" disabled={readOnly} w="fit-content"
        done={(r) => (r.state === "OFF" ? "Ethernet is off: choose LAN or WAN above, or its module, and save. SegAP then looks for it." : r.error ? `SegAP looked again: ${r.error}` : r.model ? `SegAP found ${r.model}.` : "SegAP looks for the module; the result shows above.")}>
        Look again
      </EspAction>
      <Fold label="Hardware (advanced)">
        <Hint>
          Wiring of a module on the FireBeetle's header P2: SCLK 20, MOSI 21, MISO 22, CS 23, INT 51, 3V3 and GND; the module's RST to 3V3. Count against the printed names
          first. Cables under 10 cm. INT and RST: -1 = not wired.
        </Hint>
        <Group gap="sm">
          {PINS.map(([k, label, def]) => <Num key={k} p={p} path={`eth.pins.${k}`} label={`GPIO of ${label}`} value={e.eth.pins[k] ?? def} min={-1} max={54} w={130} />)}
        </Group>
      </Fold>
    </Section>
  );
}

function UsbEthernet(p: Part) {
  const { config, onChange, esp, e, set, readOnly } = p;
  return (
    <Section title="USB Ethernet" hint="An adapter on the USB port or the hub, also a phone with USB tethering. It works when it offers CDC-NCM or CDC-ECM: RTL8153, RTL8152B, RTL8156, AX88179A, AX88772D, AQC111U. Older AX88772 and AX88179 don't.">
      <PortState esp={esp} port="usbeth" />
      <RoleFields<"off"> p={p} port="usbeth" label="USB Ethernet is" value={roleOf(config, "usbeth")} choices={ROLES as never}
        pick={(v, net) => onChange(setPort(config, "usbeth", v, net))} wan={<AddressFields p={p} path="usbeth.address" value={e.usbeth.address} port="USB Ethernet" />} />
      <TextInput label="Only the adapter with this MAC address" placeholder="the first one found" value={e.usbeth.mac} maxLength={17} readOnly={readOnly} maw={420} styles={{ input: { fontFamily: "var(--mantine-font-family-monospace)" } }}
        onChange={(x) => set("usbeth.mac", x.currentTarget.value.trim() || undefined)} />
    </Section>
  );
}

const MAIN_CHOICES = [
  { value: "boards", label: "HaLow board" },
  { value: "lan", label: ROLES[0]!.label },
  { value: "wan", label: ROLES[1]!.label },
  { value: "console", label: "Console and flashing only" },
] as const;

function MainPort(p: Part) {
  const { config, onChange, e, esp } = p;
  const use = e.usbPort.use;
  const role = roleOf(config, "usbport");
  const value = use !== "network" ? use : role === "off" ? "console" : role;
  const main = esp.tel.router?.ports.find((x) => x.name === "usbport");
  return (
    <Section title="Main USB port" hint="The USB-C port that is the console and flashing port as it comes. A change restarts SegAP, about 30 seconds. About 5 Mbit/s as a network port.">
      <Text size="sm" c={main?.error ? "red" : "dimmed"}>Now: {main?.error ?? ({ console: "console and flashing", boards: "takes HaLow boards", network: "a network adapter for the other side" }[main?.use ?? ""] ?? "not reported")}</Text>
      <RoleFields<"boards" | "console"> p={p} port="usbport" label="What is this port for?" value={value} choices={[...MAIN_CHOICES]}
        pick={(v, net) => {
          const port = v === "lan" || v === "wan";
          onChange(setEsp32(setPort(config, "usbport", port ? v : "off", net), "usbPort.use", port ? "network" : v));
        }}
        lan={<Flag p={p} path="usbPort.offerGateway" label="The connected device uses this internet" value={e.usbPort.offerGateway} description="Off: a computer keeps its own internet and only reaches SegAP." />}
        wan={
          <>
            <Hint>Switch internet sharing on for the adapter "SegAP" on the computer or phone. An iPhone can't do that.</Hint>
            <AddressFields p={p} path="usbPort.address" value={e.usbPort.address} port="the main USB port" />
          </>
        } />
      <Hint>A HaLow board and the network adapter can't share the port: unplug the board first. To flash with a cable in any of these, plug the computer in and press RST.</Hint>
    </Section>
  );
}

/* ---------------------------------------------------------------- radio, place, card */

function RadioPart(p: Part) {
  const { config, e, set, readOnly, esp } = p;
  const radio = esp.tel.router?.radios.find((r) => r.name === "radio0");
  const onBoards = config.groups.some((g) => g.on?.some((x) => x.startsWith("wifi:")));
  return (
    <Section title="Radio" hint={`SegAP's own radio: ${esp.board.chip ?? "not read yet"}, ${esp.board.bands.includes("5g") ? "2.4 and 5 GHz, one band at a time" : "2.4 GHz only"}${radio?.fw ? `, firmware ${radio.fw}` : ""}. Channels are in the hotspot profiles.`}>
      <TextInput label="Country" description="Two letters, like DE. Without it: channels 1 to 11, and no 5.8 GHz." placeholder="none" value={e.country} maxLength={2} readOnly={readOnly} w={300}
        onChange={(x) => set("country", x.currentTarget.value.trim().toUpperCase() || undefined)} />
      <Select label="Security" value={e.security} allowDeselect={false} readOnly={readOnly} maw={300}
        data={[{ value: "wpa2", label: "WPA2" }, { value: "wpa2wpa3", label: "WPA2 and WPA3" }, { value: "wpa3", label: "WPA3 only" }]} onChange={(v) => set("security", v)}
        description={onBoards ? "HaLow boards do WPA2 only: with \"WPA3 only\" no network can be on their Wi-Fi." : "WPA3 only: older devices can't join."} />
      <Flag p={p} path="hotspotFallback" label="Own hotspot only while SegAP is offline" value={e.hotspotFallback}
        description="It starts after 2 minutes without internet and stops 5 minutes after it is back, when nobody is on it." />
    </Section>
  );
}

function LocationPart(p: Part) {
  const { e, set, readOnly, esp } = p;
  const g = esp.tel.router?.gps;
  const loc = esp.tel.location;
  const from = loc?.source === "board" ? `the HaLow board ${esp.tel.rc32.find((b) => b.serial === loc.from)?.name ?? loc.from ?? ""}` : loc?.source === "gps" ? "SegAP's receiver" : "the typed place";
  return (
    <Section title="Location (GPS)">
      <Text size="sm" c="dimmed">Now: {loc ? `a position from ${from}` : "no position"}{g?.error ? `. Receiver: ${g.error}` : ""}</Text>
      {esp.board.gps && (
        <>
          <Flag p={p} path="gps.share" label="Share my position" value={e.gps.share} description="With this server: SegAP's position and those of its HaLow boards. Off: no live position leaves SegAP." />
          <Select label="How exact" w={220} allowDeselect={false} readOnly={readOnly} value={String(e.gps.precisionM)} data={[{ value: "0", label: "Exact" }, { value: "100", label: "About 100 m" }, { value: "1000", label: "About 1 km" }]}
            onChange={(v) => set("gps.precisionM", Number(v))} />
          <Select label="GPS receiver on SegAP" description="An NMEA receiver on the header. Wiring: its TX to GPIO 32, its RX to GPIO 33, 3V3 and GND." maw={420} allowDeselect={false} readOnly={readOnly} value={e.gps.mode}
            data={[{ value: "off", label: "None" }, { value: "auto", label: "Find it by itself" }, { value: "uart", label: "On the pins below" }]} onChange={(v) => set("gps.mode", v)} />
          <EspAction deviceId={esp.deviceId} online={esp.online} path="/gps/look" disabled={readOnly || e.gps.mode === "off"} w="fit-content" done="SegAP looks for the receiver, up to a minute.">Look again</EspAction>
          <Flag p={p} path="gps.useBoards" label="Use the position of HaLow boards" value={e.gps.useBoards} description="While SegAP's own receiver has none, or there is none." />
          <Flag p={p} path="gps.giveBoards" label="Give the position to HaLow boards without GPS" value={e.gps.giveBoards} description="Needs HaLowRouter 1.11 on the board; on this server's map it stands at SegAP's position with any version." />
          <Flag p={p} path="gps.setClock" label="Set the clock from GPS" value={e.gps.setClock} description="Until the internet gives the time." />
          <Select label="What counts" w={320} allowDeselect={false} readOnly={readOnly} value={e.gps.prefer} data={[{ value: "gps", label: "The live position, else the typed one" }, { value: "fixed", label: "Always the typed one" }]}
            onChange={(v) => set("gps.prefer", v)} />
          <Fold label="Hardware (advanced)">
            <Group gap="sm" align="flex-end">
              <Num p={p} path="gps.rx" label="GPIO from the receiver's TX" value={e.gps.rx} min={-1} max={54} w={210} />
              <Num p={p} path="gps.tx" label="GPIO to the receiver's RX" value={e.gps.tx} min={-1} max={54} w={210} />
              <Num p={p} path="gps.baud" label="Bit rate (0 = found)" value={e.gps.baud} min={0} max={921_600} />
            </Group>
            <Hint>-1: not set. "On the pins below" needs the first one.</Hint>
          </Fold>
        </>
      )}
      <Text size="sm" fw={500}>Typed place</Text>
      <LocationFields {...p} picker={LocationPicker} none="No typed place. For a device that stays where it is." />
    </Section>
  );
}

function CardPart(p: Part) {
  const s = p.e.storage;
  const on = s.enabled;
  return (
    <Section title="SD card" hint="Nothing depends on the card. Logs, reports and the track name devices and places, and everybody who takes the card out can read them. Passwords are never on it. Its files: the tab Card of this device.">
      <Flag p={p} path="storage.enabled" label="Use the SD card" value={on} description="FAT32 only. Switched off, SegAP can't notice a card." />
      {on && (
        <>
          <Flag p={p} path="storage.logs" label="Logs" value={s.logs} />
          <Num p={p} path="storage.logDays" label="Keep logs for (days)" value={s.logDays} min={1} max={365} w={200} />
          <Flag p={p} path="storage.reports" label="Reports while this server is away" value={s.reports} description="Up to 14 days; they are sent when it is back." />
          <Flag p={p} path="storage.traffic" label="Traffic counts" value={s.traffic} />
          <Flag p={p} path="storage.backups" label="A copy of the settings after each change" value={s.backups} description="Without passwords." />
          <Flag p={p} path="storage.track" label="Track of the position" value={s.track} />
        </>
      )}
    </Section>
  );
}

/* ---------------------------------------------------------------- MQTT and Home Assistant, updates */

/** The device's own refusals of a part, under it. */
function PartProblems({ problems }: { problems: string[] }) {
  if (!problems.length) return null;
  return (
    <Stack gap={2} role="alert" aria-label="Problems">
      {problems.map((x) => <Text key={x} size="sm" c="red">{x}</Text>)}
    </Stack>
  );
}

function MqttPart(p: Part) {
  const { config, e, set, readOnly, esp } = p;
  const m = e.mqtt;
  const r = e.rtl433.mqtt;
  const problems = esp32MqttProblems(config);
  const has = (t: string) => problems.includes(t);
  const text = (path: string, label: string, value: string, max: number, o: { description?: string; placeholder?: string; error?: string | null } = {}) => (
    <TextInput label={label} description={o.description} placeholder={o.placeholder} value={value} maxLength={max} readOnly={readOnly} maw={420} error={o.error ?? undefined}
      onChange={(x) => set(path, x.currentTarget.value.trim())} />
  );
  return (
    <Section title="MQTT / Home Assistant" hint="SegAP sends its state to an MQTT broker, and Home Assistant finds it there by itself (MQTT discovery). Nothing depends on the broker: SegAP works on without it.">
      <Flag p={p} path="mqtt.enabled" label="Connect to a broker" value={m.enabled} />
      {m.enabled && (
        <>
          {/* the hidden password belongs to the broker it was stored with: another one asks for its own */}
          <TextInput label="Broker" description="Its name or address. A machine of this device's tailnet is found by its Tailscale name too." placeholder="192.168.1.20"
            value={m.host} maxLength={64} readOnly={readOnly} maw={420}
            error={has(ESP32_TEXTS.mqttHost()) ? "Type the broker's name or address" : has(ESP32_TEXTS.mqttHostBad(m.host)) ? "Letters, digits, - _ and . only" : undefined}
            onChange={(x) => {
              const next = setEsp32(config, "mqtt.host", x.currentTarget.value.trim());
              p.onChange(isMasked(m.password) ? setEsp32(next, "mqtt.password", "") : next);
            }} />
          <Num p={p} path="mqtt.port" label="Port" value={m.port} min={0} max={65_535} w={150} description={`0: ${m.tls ? 8883 : 1883}`} />
          <Flag p={p} path="mqtt.tls" label="TLS" value={m.tls} description="The broker's certificate must come from a known certificate authority." />
          <Group gap="sm" align="flex-start">
            <TextInput label="User name" value={m.username} maxLength={64} readOnly={readOnly} w={220} onChange={(x) => set("mqtt.username", x.currentTarget.value)} />
            <div style={{ flex: 1, minWidth: 220, maxWidth: 320 }}>
              <SecretInput label="Password" description="Empty: none. SegAP keeps it to itself." value={m.password} onChange={(v) => set("mqtt.password", v)} readOnly={readOnly} />
            </div>
          </Group>
          {text("mqtt.clientId", "Client ID", m.clientId, 64, { description: "Empty: the device's name." })}
          {text("mqtt.topic", "Base topic", m.topic, 64, {
            description: `Its messages: ${m.topic || "segap"}/<device name>/status, /state${esp.board.rtl433 ? ", /rtl433/events" : ""} and so on.`,
            error: has(ESP32_TEXTS.mqttTopic()) ? "1-64 letters, digits, - _ or /, not / at its start or end" : null,
          })}
          <Flag p={p} path="mqtt.discovery" label="Home Assistant discovery" value={m.discovery} description="Home Assistant shows this device and its sensors by itself." />
          {text("mqtt.discoveryPrefix", "Discovery prefix", m.discoveryPrefix, 32, {
            description: "As Home Assistant's MQTT integration has it; homeassistant unless it was changed there.",
            error: has(ESP32_TEXTS.mqttPrefix()) ? "1-32 letters, digits, - _ or /, not / at its start or end" : null,
          })}
          <Flag p={p} path="mqtt.location" label="Position for Home Assistant" value={m.location}
            description="A device tracker, as exact as under Location (GPS). Only while Share my position is on there." />
          {m.location && !e.gps.share && <Hint>Share my position is off under Location (GPS): no position goes to the broker either.</Hint>}
          <Flag p={p} path="mqtt.commands" label="Take commands from the broker" value={m.commands}
            description={`SegAP listens to its command topics below ${m.topic || "segap"}/<device name>/.`} />
          {m.commands && (
            <Alert color="orange" variant="light" p="xs" title="Whoever can write to the broker can act on this device">
              <Text size="sm">Every client of the broker that may publish to these topics can then control SegAP. Switch it on only with a broker that lets trusted clients write there, with logins and, over the internet, TLS.</Text>
            </Alert>
          )}
          {esp.board.rtl433 && (
            <Stack gap="sm">
              <Text size="sm" fw={500}>rtl433 receivers</Text>
              <Flag p={p} path="rtl433.mqtt.events" label="Each decoded message" value={r.events} description="To <base>/<device>/rtl433/events, with the channel, frequency and signal." />
              <Flag p={p} path="rtl433.mqtt.undecoded" label="Also signals that didn't decode" value={r.undecoded} description="A summary without the pulses, to …/rtl433/signals." />
              <Flag p={p} path="rtl433.mqtt.discovery" label="Home Assistant entities for sensors" value={r.discovery}
                description="A device in Home Assistant for each sensor heard, with its temperature, humidity, battery… Buttons of remotes become events." />
              {r.discovery && !m.discovery && <Hint>Home Assistant discovery is off above: no sensor gets entities.</Hint>}
              <Group gap="sm" align="flex-end">
                <Num p={p} path="rtl433.mqtt.minSeen" label="Heard before it shows" value={r.minSeen} min={1} max={10} w={300}
                  description="Times within 30 minutes: keeps passing cars' tyre sensors out." />
                <Num p={p} path="rtl433.mqtt.maxDevices" label="Sensors at most" value={r.maxDevices} min={1} max={200} w={300}
                  description="The one heard longest ago gives way." />
              </Group>
            </Stack>
          )}
        </>
      )}
      <PartProblems problems={problems} />
    </Section>
  );
}

const AUTO_LABELS: Record<UpdateAuto, string> = {
  off: "No: only when somebody installs one",
  github: "Yes: the device checks GitHub",
  server: "Yes: this server installs them",
};

function UpdatesPart(p: Part) {
  const { config, e, set, readOnly, esp } = p;
  const u = e.update;
  const choices = (["off", "github", "server"] as const).filter((x) => x !== "server" || esp.board.upgrade || u.auto === "server");
  const time = (key: "from" | "to", label: string) => (
    <TextInput label={label} type="time" step={60} w={140} readOnly={readOnly} value={u.window?.[key] ?? ""}
      onChange={(x) => set("update.window", { from: "02:00", to: "05:00", ...u.window, [key]: x.currentTarget.value })} />
  );
  return (
    <Section title="Updates" hint="New firmware from the releases on GitHub. It runs on trial: if it doesn't prove itself, the device goes back to the one before by itself, and that release is never installed by itself again. By hand: the Software card on Overview, or a file under Diagnostics.">
      <Select label="Install new releases by itself" maw={420} allowDeselect={false} readOnly={readOnly} value={u.auto}
        data={choices.map((x) => ({ value: x, label: AUTO_LABELS[x] }))} onChange={(v) => set("update.auto", v ?? undefined)} />
      {!esp.board.upgrade && <Hint>This device's firmware doesn't fetch releases yet, so this server can't install them by itself here.</Hint>}
      {u.auto === "server" && (
        <Hint>This server looks every hour and upgrades one device at a time, each only after the one before has kept its new firmware or gone back.</Hint>
      )}
      {u.auto === "github" && (
        <Num p={p} path="update.checkH" label="Check every (hours)" value={u.checkH} min={1} max={168} w={200}
          description="The first time about 10 minutes after the device starts." />
      )}
      {u.auto !== "off" && (
        <>
          <SegmentedControl w="fit-content" size="xs" aria-label="When an update may start" disabled={readOnly} value={u.window ? "window" : "any"}
            data={[{ value: "any", label: "Any time" }, { value: "window", label: "Only between" }]}
            onChange={(v) => set("update.window", v === "window" ? { from: "02:00", to: "05:00" } : undefined)} />
          {u.window && (
            <Group gap="sm" align="flex-end">
              {time("from", "From")}
              {time("to", "To")}
              <Text size="sm" c="dimmed" pb={8}>UTC: this server doesn't know the device's time zone. Past midnight works too (22:00 to 04:00).</Text>
            </Group>
          )}
          <Flag p={p} path="update.pre" label="Pre-releases too" value={u.pre} description="Also releases that are marked as tests on GitHub." />
        </>
      )}
      <PartProblems problems={esp32UpdateProblems(config)} />
    </Section>
  );
}

export function Esp32Editor(props: EditorProps & { esp: EspContext }) {
  const { config, onChange, esp } = props;
  const p: Part = { ...props, e: readEsp32(config), set: (path, value) => onChange(setEsp32(config, path, value)) };
  const { carriers, storage, mqtt, upgrade } = esp.board;
  return (
    <Stack gap="md">
      <Uplinks {...p} />
      <WifiToJoin {...p} />
      {carriers && (
        <>
          <Ethernet {...p} />
          <UsbEthernet {...p} />
          <MainPort {...p} />
        </>
      )}
      <RadioPart {...p} />
      <LocationPart {...p} />
      {storage && <CardPart {...p} />}
      {mqtt && <MqttPart {...p} />}
      {(carriers || upgrade) && <UpdatesPart {...p} />}
      {!carriers && <Hint>Ethernet modules, USB adapters, the main USB port, GPS and the SD card are set here from SegAP 0.3 on: update this device on its Overview.</Hint>}
    </Stack>
  );
}
