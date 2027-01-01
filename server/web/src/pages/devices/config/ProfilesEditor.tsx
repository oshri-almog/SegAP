/*
 * Hotspot profiles (the app's Hotspot tab): Wi-Fi name, channel, radio and engine per profile. The profile in
 * use is chosen on the Overview tab (as in the app's Status tab); editing it here changes the settings in effect.
 * On a router: bands (2.4, 5 or both), the 5 GHz channel and width instead of the phone's interface, Wi-Fi mode,
 * MAC address and engine. On an ESP32 device: the bands its own radio has, one at a time, and a row for each HaLow
 * board's Wi-Fi (ProfileRadios.tsx). The settings alone are ProfileForm: a device's own page (ownPage) uses it in
 * plainer words.
 */
import { Badge, Button, Chip, Group, Menu, Modal, NumberInput, Paper, Radio, SegmentedControl, Select, Stack, Text, TextInput } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconCopy, IconDots, IconPencil, IconRefresh, IconTrash } from "@tabler/icons-react";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { randomLocalMac } from "../../../lib/ipv4";
import {
  CHANNELS_24GHZ,
  CHANNELS_5GHZ,
  ENGINE_MODES,
  type EngineMode,
  type HotspotProfile,
  type HotspotSettings,
  MAX_CLIENTS,
  TX_POWERS,
  addProfile,
  deleteProfile,
  effectiveBands,
  isUsbIface,
  saveProfile,
  ssidBytes,
  syncedProfiles,
  validateProfileName,
  validateSsid,
} from "../../../lib/phoneConfig";
import { Hint } from "../../../components/basics";
import { type EditorProps, SectionLabel, SwitchRow, nounOf } from "./shared";
import { channels5g, readEsp32 } from "@segap/shared";
import type { EspContext } from "../../../lib/esp32";
import { FromSetBadge } from "../../config/FromSetBadge";
import { BoardRadios, MeasureChannels } from "./ProfileRadios";

function channelFrequency(ch: number): number {
  return ch === 14 ? 2484 : 2407 + 5 * ch;
}

export function NameModal({
  opened,
  title,
  initial,
  others,
  onClose,
  onSubmit,
  note,
}: {
  opened: boolean;
  title: string;
  initial: string;
  others: string[];
  onClose: () => void;
  onSubmit: (name: string) => void;
  note?: string;
}) {
  const [name, setName] = useState(initial);
  const error = validateProfileName(name, others);
  return (
    <Modal opened={opened} onClose={onClose} title={title}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!error) onSubmit(name.trim());
        }}
      >
        <Stack gap="sm">
          {note && <Text size="sm" c="dimmed">{note}</Text>}
          <TextInput label="Name" value={name} onChange={(e) => setName(e.currentTarget.value)} error={name ? error : undefined} data-autofocus maxLength={60} />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!!error}>
              OK
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

const BAND_CHOICES = [
  { value: "2g", label: "2.4 GHz" },
  { value: "5g", label: "5 GHz" },
  { value: "both", label: "Both" },
];
const WIDTH_CHOICES = [
  { value: "", label: "As the radio is set" },
  { value: "20", label: "20 MHz" },
  { value: "40", label: "40 MHz" },
  { value: "80", label: "80 MHz" },
];

/** Channels to offer: those the radio may use now, and the one that is set. */
const channelChoices = (all: readonly number[], usable: readonly number[] | undefined, set: number) =>
  all.filter((c) => !usable || usable.length === 0 || usable.includes(c) || c === set).map((c) => ({ value: String(c), label: String(c) }));

/** Widths to offer: those the radio has, and the one that is set. */
const widthChoices = (usable: readonly number[] | undefined, set: number | undefined) =>
  WIDTH_CHOICES.slice(1).filter((c) => !usable || usable.includes(Number(c.value)) || Number(c.value) === set);

/** The settings of a profile, without its name. */
export function ProfileForm({
  profile,
  edit,
  readOnly,
  router,
  noun,
  auto24,
  bothBands,
  ownPage = false,
  channels = {},
  widths = {},
  esp = null,
  country = "",
  measure,
  boards,
  adapters = [],
}: {
  profile: HotspotSettings;
  edit: (patch: Partial<HotspotProfile>) => void;
  readOnly: boolean;
  router: boolean;
  noun: string;
  auto24: boolean;
  bothBands: boolean;
  ownPage?: boolean;
  /** The channels the radio of a band may use now ("2g", "5g"); absent: all. */
  channels?: Partial<Record<string, number[]>>;
  /** The channel widths in MHz the radio of a band has; absent: not known, so all. */
  widths?: Partial<Record<string, number[]>>;
  /** An ESP32 device, and the country its radio is set to. */
  esp?: EspContext | null;
  country?: string;
  /** An ESP32 device: measuring the channels, and the HaLow boards' Wi-Fi. */
  measure?: ReactNode;
  boards?: ReactNode;
  /** A phone: the specific USB Wi-Fi adapters ("usb:<MAC>") to offer besides the one this profile names. */
  adapters?: string[];
}) {
  const engine: EngineMode = profile.engineMode ?? "AUTO";
  const ssidError = validateSsid(profile.ssid);
  const bands = effectiveBands(profile);
  const on24 = !router ? !profile.band5 : bands.includes("2g");
  const on5 = !router ? profile.band5 : bands.includes("5g");
  const bandValue = bands.includes("2g") && bands.includes("5g") ? "both" : bands.includes("5g") ? "5g" : "2g";
  // the ESP32's radio: 12 and 13 only where a country allows them; a stored channel stays in the list
  const channels24 = CHANNELS_24GHZ.filter((c) => !esp || c <= 11 || !["", "US", "CA"].includes(country) || c === profile.channel);
  const channels5 = esp ? [...new Set([...channels5g(country), ...(profile.channel5 ? [profile.channel5] : [])])] : CHANNELS_5GHZ;
  const offerBoth = bothBands || bandValue === "both";
  // "as the radio is set" means nothing on a device whose radios only SegAP sets
  const ap = ownPage ? "Wi-Fi" : "hotspot";
  const keep24 = !ownPage || profile.keepWidth24 === true;
  const set24 = profile.keepWidth24 ? undefined : profile.bandwidth40 ? 40 : 20;
  const tooWide = [on5 ? [widths["5g"], profile.width5] as const : null, on24 ? [widths["2g"], set24] as const : null].find((x) => x?.[0] && x[1] !== undefined && !x[0].includes(x[1]));
  return (
    <>
      <TextInput
        label={ownPage ? "Wi-Fi name" : "Wi-Fi name (SSID)"}
        description={`${ssidBytes(profile.ssid)}/32 bytes · shared by all networks`}
        value={profile.ssid}
        onChange={(e) => edit({ ssid: e.currentTarget.value })}
        error={ssidError}
        readOnly={readOnly}
      />
      <SwitchRow
        label={ownPage ? "Hide the Wi-Fi name" : "Hidden network"}
        description={ownPage ? "Devices don't show it in their list: the name has to be typed in. This is no protection." : "Don't broadcast the name; devices must type it in."}
        checked={profile.hidden}
        onChange={(v) => edit({ hidden: v })}
        disabled={readOnly}
      />

      <SectionLabel>{esp ? "SegAP's own radio" : "Band"}</SectionLabel>
      {esp ? (
        <>
          <SegmentedControl value={on5 ? "5g" : "2g"} onChange={(v) => edit({ bands: [v], band5: v === "5g" })} disabled={readOnly} w="fit-content" aria-label="Band"
            data={[{ value: "2g", label: "2.4 GHz" }, { value: "5g", label: "5 GHz", disabled: !esp.board.bands.includes("5g") && !on5 }]} />
          <Hint>
            {esp.board.bands.includes("5g")
              ? `The own radio (${esp.board.chip ?? "ESP32-C5"}) serves one band at a time.${country ? "" : " Channels 149 to 165 (5.8 GHz) need a country: choose it under Hardware, Radio."} 52 to 144 are for radar and never offered.`
              : `The own radio (${esp.board.chip ?? "not read yet"}) has 2.4 GHz only.`}
          </Hint>
        </>
      ) : router ? (
        <>
          <SegmentedControl
            value={bandValue}
            onChange={(v) => edit({ bands: v === "both" ? ["2g", "5g"] : [v] })}
            data={BAND_CHOICES.filter((b) => b.value !== "both" || offerBoth)}
            disabled={readOnly}
            w="fit-content"
            aria-label="Bands"
          />
          {ownPage && <Hint>2.4 GHz reaches further, and every device knows it. 5 GHz is faster and has less interference, but old and simple devices don't find it.</Hint>}
          <Hint>{offerBoth ? `The ${noun} runs the Wi-Fi name on the bands chosen (Both: one radio each, the same networks and passwords).` : `Both bands at once need a second radio on the ${noun}.`}</Hint>
        </>
      ) : (
        <>
          <SegmentedControl
            value={profile.band5 ? "5" : "2.4"}
            onChange={(v) => edit({ band5: v === "5" })}
            data={[
              { value: "2.4", label: "2.4 GHz" },
              { value: "5", label: "5 GHz (Shizuku only)" },
            ]}
            disabled={readOnly}
            w="fit-content"
          />
          <Hint>
            Only the phone's own hotspot (Shizuku engine) can use 5 GHz, where the phone allows it. SegAP's own access point
            (root) is 2.4 GHz only.
          </Hint>
        </>
      )}

      {on5 ? (
        <Group gap="md" align="flex-end">
          <Select
            label="Channel (5 GHz)"
            data={[{ value: "0", label: "Auto" }, ...channelChoices(channels5, channels["5g"], profile.channel5).map((c) => (esp && Number(c.value) >= 149 ? { ...c, label: `${c.label} (5.8 GHz)` } : c))]}
            value={String(profile.channel5)}
            onChange={(v) => edit({ channel5: Number(v ?? 0) })}
            allowDeselect={false}
            w={200}
            readOnly={readOnly}
          />
          {router && (
            <Select
              label="Channel width (5 GHz)"
              data={esp ? WIDTH_CHOICES.filter((w) => w.value !== "80" && (w.value !== "" || profile.width5 === undefined)).map((w) => (w.value === "" ? { ...w, label: "20 MHz (default)" } : w))
                : ownPage ? [{ value: "", label: "As wide as possible" }, ...widthChoices(widths["5g"], profile.width5)] : WIDTH_CHOICES}
              value={profile.width5 !== undefined ? String(profile.width5) : ""}
              onChange={(v) => edit({ width5: v ? Number(v) : undefined })}
              allowDeselect={false}
              w={200}
              readOnly={readOnly}
            />
          )}
        </Group>
      ) : null}
      {on24 && (
        <Stack gap={4}>
          <Group gap="md" align="flex-end">
            <Select
              label="Channel (2.4 GHz)"
              data={[{ value: "0", label: "Auto", disabled: !auto24 }, ...channelChoices(channels24, channels["2g"], profile.channel)]}
              value={String(profile.channel)}
              onChange={(v) => edit({ channel: Number(v ?? 0) })}
              allowDeselect={false}
              w={200}
              readOnly={readOnly}
            />
            <Select
              label={router ? "Channel width (2.4 GHz)" : "Channel width (2.4 GHz, root engine)"}
              data={[...(keep24 ? [{ value: "radio", label: "As the radio is set", disabled: !auto24 }] : []), ...widthChoices(widths["2g"] ?? [20, 40], set24)]}
              value={profile.keepWidth24 ? "radio" : profile.bandwidth40 ? "40" : "20"}
              onChange={(v) => edit({ bandwidth40: v === "40", keepWidth24: v === "radio" ? true : undefined })}
              allowDeselect={false}
              w={260}
              readOnly={readOnly}
            />
          </Group>
          <Hint>
            {profile.channel === 0
              ? `Auto: the ${noun} picks a quiet channel when the ${ap} starts.`
              : `Channel ${profile.channel} · ${channelFrequency(profile.channel)} MHz. 1, 6 and 11 don't overlap each other.`}{" "}
            {profile.keepWidth24
              ? router ? `The radio keeps the width the ${noun} is set to.` : "The phone uses its usual 20 MHz."
              : profile.bandwidth40
                ? `40 MHz: up to twice as fast, but only where no neighbouring network overlaps it; otherwise the ${ap} uses 20 MHz.`
                : "20 MHz: the most reliable choice on the crowded 2.4 GHz band."}
            {auto24 ? "" : ` Auto and "As the radio is set" need a newer SegAP on this ${noun}.`}
          </Hint>
        </Stack>
      )}

      {tooWide && <Hint>This Wi-Fi can't run {tooWide[1]} MHz wide here: it takes a narrower channel.</Hint>}

      {measure}

      {!esp && <SectionLabel>{ownPage ? "Power and number of devices" : router ? "Radio" : "Radio (root engine)"}</SectionLabel>}
      <Group gap="md" align="flex-start" wrap="wrap">
        <Select
          label="Transmit power"
          data={[{ value: "0", label: "Maximum" }, ...TX_POWERS.map((p) => ({ value: String(p), label: `${p} dBm` }))]}
          value={String(profile.txPower)}
          onChange={(v) => edit({ txPower: Number(v ?? 0) })}
          allowDeselect={false}
          w={160}
          readOnly={readOnly}
        />
        <NumberInput
          label={ownPage ? "Devices at most" : "Max devices"}
          min={1}
          max={MAX_CLIENTS}
          value={profile.maxClients}
          onChange={(v) => edit({ maxClients: typeof v === "number" ? v : Number(v) || 1 })}
          w={130}
          clampBehavior="strict"
          allowDecimal={false}
          readOnly={readOnly}
        />
      </Group>
      <Hint>
        Lower transmit power: shorter range and less interference; it limits the whole Wi-Fi radio while {ownPage ? "SegAP" : "the hotspot"} runs.
      </Hint>

      {boards}

      {!router && (
      <>
      <SectionLabel>Phone's own Wi-Fi while the hotspot runs</SectionLabel>
      <Radio.Group value={profile.wifiMode} onChange={(v) => edit({ wifiMode: v === "OFF" ? "OFF" : "KEEP" })}>
        <Stack gap={6}>
          <Radio value="KEEP" label="Keep as is" description="If the phone is on Wi-Fi, the hotspot shares that connection (repeater). Otherwise mobile data." disabled={readOnly || profile.iface === "wlan0"} />
          <Radio value="OFF" label="Turn Wi-Fi off" description="Always share mobile data. Wi-Fi is turned back on when the hotspot stops." disabled={readOnly} />
        </Stack>
      </Radio.Group>
      </>
      )}

      {!esp && (
      <>
      <SectionLabel>{ownPage ? "Separation" : "Isolation"}</SectionLabel>
      <SwitchRow
        label={ownPage ? "Keep networks apart (recommended)" : "Strict isolation (recommended)"}
        description={`On: all traffic between devices passes through the ${noun}'s firewall, so networks stay separated. Off: all devices on all passwords can reach each other directly over Wi-Fi (needed for casting / discovery).`}
        checked={profile.strictIsolation}
        onChange={(v) => edit({ strictIsolation: v })}
        disabled={readOnly}
      />
      </>
      )}

      {!router && (
      <>
      <SectionLabel>Access point MAC address (BSSID)</SectionLabel>
      <Radio.Group value={profile.macMode} onChange={(v) => edit({ macMode: v === "HARDWARE" ? "HARDWARE" : "RANDOM" })}>
        <Stack gap={6}>
          <Radio value="RANDOM" label="Random" description="A made-up address SegAP keeps, so the phone's real one isn't broadcast." disabled={readOnly} />
          {profile.macMode === "RANDOM" && (
            <Group gap="xs" pl={32}>
              <Text ff="monospace" size="sm">
                {profile.bssid || "—"}
              </Text>
              {!readOnly && (
                <Button size="compact-xs" variant="default" leftSection={<IconRefresh size={12} />} onClick={() => edit({ bssid: randomLocalMac() })}>
                  New random address
                </Button>
              )}
            </Group>
          )}
          <Radio value="HARDWARE" label="Hardware" description="The address the Wi-Fi chip itself gives the hotspot. SegAP learns it at the first start after the phone restarts." disabled={readOnly} />
        </Stack>
      </Radio.Group>

      <SectionLabel>Wi-Fi adapter for the hotspot</SectionLabel>
      <Radio.Group
        value={profile.iface}
        onChange={(v) => edit({ iface: v, wifiMode: v === "wlan0" ? "OFF" : profile.iface === "wlan0" ? "KEEP" : profile.wifiMode })}
      >
        <Stack gap={6}>
          <Radio value="swlan0" label="Built-in Wi-Fi" description="On most phones it works alongside the phone's own Wi-Fi connection; on the others Wi-Fi is off meanwhile." disabled={readOnly} />
          {[...new Set([...adapters, profile.iface])].filter((a) => a !== "usb" && isUsbIface(a)).map((a) => (
            <Radio key={a} value={a} label={`USB Wi-Fi adapter ${a.slice(4)}`} description="Only this adapter." disabled={readOnly} />
          ))}
          <Radio value="usb" label="Any USB Wi-Fi adapter" description="Whichever one is plugged in when the hotspot starts. The phone's own Wi-Fi can stay connected." disabled={readOnly} />
          <Radio value="wlan0" label="wlan0 (not recommended)" description="Uses the phone's own Wi-Fi interface, so the phone's Wi-Fi is off meanwhile." disabled={readOnly} />
        </Stack>
      </Radio.Group>

      <SectionLabel>Engine</SectionLabel>
      <Radio.Group value={engine} onChange={(v) => edit({ engineMode: v as EngineMode })}>
        <Stack gap={6}>
          {ENGINE_MODES.map((m) => (
            <Radio key={m.value} value={m.value} label={m.label} description={m.description} disabled={readOnly} />
          ))}
        </Stack>
      </Radio.Group>
      </>
      )}
    </>
  );
}

export function ProfilesEditor({ config, onChange, readOnly: readOnlyAll, router = false, auto24 = true, bothBands = true, managed, ownPage = false, esp = null, ...p }: EditorProps & {
  auto24?: boolean;
  /** Router: it has a radio for each band. Without, "Both" is offered only where a profile has it already. */
  bothBands?: boolean;
}) {
  const synced = useMemo(() => syncedProfiles(config), [config]);
  const [selected, setSelected] = useState<string>(synced.activeProfile);
  const [naming, setNaming] = useState<null | "new" | "rename">(null);
  const profile = synced.profiles.find((p) => p.id === selected) ?? synced.profiles.find((p) => p.id === synced.activeProfile) ?? synced.profiles[0]!;
  // a profile of a config set: locked here, changed in the set
  const locked = !!managed?.profiles.has(profile.id);
  const readOnly = readOnlyAll || locked;
  const inUse = profile.id === synced.activeProfile;
  const edit = (patch: Partial<HotspotProfile>) => onChange(saveProfile(config, { ...profile, ...patch }));
  const noun = nounOf({ router, ...p });
  // the specific USB adapters the profiles name; one stays a choice after another is picked, until the page is left
  const adapters = useRef(new Set<string>());
  for (const q of synced.profiles) if (q.iface !== "usb" && isUsbIface(q.iface)) adapters.current.add(q.iface);

  const remove = () =>
    modals.openConfirmModal({
      title: `Delete "${profile.name}"?`,
      children: <Text size="sm">Its settings (Wi-Fi name "{profile.ssid}", channel, radio) are removed. The networks aren't affected.</Text>,
      labels: { confirm: "Delete", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => {
        onChange(deleteProfile(synced, profile.id));
        setSelected(synced.activeProfile);
      },
    });

  return (
    <Stack gap="md">
      <Paper withBorder p="sm" radius="md">
        <Group justify="space-between" align="flex-start" wrap="nowrap">
          <Stack gap={6}>
            <Text size="sm" fw={600}>
              Profiles
            </Text>
            <Chip.Group value={profile.id} onChange={(v) => setSelected(v as string)}>
              <Group gap={6}>
                {synced.profiles.map((p) => (
                  <Chip key={p.id} value={p.id} size="sm">
                    {p.name}
                    {p.id === synced.activeProfile ? " · in use" : ""}
                    {managed?.profiles.has(p.id) ? " · from set" : ""}
                  </Chip>
                ))}
              </Group>
            </Chip.Group>
          </Stack>
          {!readOnlyAll && (
            <Menu position="bottom-end" withArrow>
              <Menu.Target>
                <Button variant="default" size="xs" rightSection={<IconDots size={14} />}>
                  Profile
                </Button>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Item leftSection={<IconCopy size={14} />} onClick={() => setNaming("new")}>
                  New profile from "{profile.name}"
                </Menu.Item>
                <Menu.Item leftSection={<IconPencil size={14} />} disabled={locked} onClick={() => setNaming("rename")}>
                  Rename "{profile.name}"
                </Menu.Item>
                <Menu.Item leftSection={<IconTrash size={14} />} color="red" disabled={inUse || locked} onClick={remove}>
                  Delete "{profile.name}"
                </Menu.Item>
              </Menu.Dropdown>
            </Menu>
          )}
        </Group>
        <Hint>
          A profile holds the hotspot settings below: Wi-Fi name, {router ? "bands, channels" : "channel"}, max devices, radio settings
          {router ? "" : " and engine"}. The networks and their passwords are shared by all profiles.
          {ownPage ? "" : " The profile in use is chosen on the Overview tab."}
        </Hint>
      </Paper>

      <Group gap="xs">
        <Text fw={600}>{profile.name}</Text>
        {inUse ? <Badge variant="light">in use</Badge> : <Badge variant="light" color="gray">not in use: saving changes nothing now</Badge>}
        {locked && managed && <FromSetBadge setId={managed.setId} setName={managed.setName} />}
      </Group>
      {locked && !readOnlyAll && (
        <Text size="xs" c="dimmed">
          This profile comes from the config set {managed?.setName}: it is locked here. Change it in the set{ownPage ? " on the management server." : " (Global config); the profile in use is still chosen on the Overview tab."}
        </Text>
      )}

      <ProfileForm profile={profile} edit={edit} readOnly={readOnly} router={router} noun={noun} auto24={auto24} bothBands={bothBands} adapters={[...adapters.current]}
        esp={esp}
        country={esp ? readEsp32(config).country : ""}
        measure={esp && <MeasureChannels esp={esp} band={(router ? effectiveBands(profile).includes("5g") : profile.band5) ? "5g" : "2g"} readOnly={readOnlyAll} />}
        boards={esp?.board.carriers && <BoardRadios config={synced} profile={profile} onChange={(radios) => edit({ radios })} readOnly={readOnly} esp={esp} />}
      />
      <Hint>
        {inUse
          ? `"${profile.name}" is the profile in use: saved settings take effect like "Apply changes" in the ${router ? noun : "app"} (a running hotspot restarts when needed).`
          : `"${profile.name}" isn't in use: saving changes nothing now.`}
      </Hint>

      {naming && (
        <NameModal
          opened
          title={naming === "new" ? "New profile" : "Rename profile"}
          initial={naming === "new" ? `Profile ${synced.profiles.length + 1}` : profile.name}
          others={synced.profiles.filter((p) => naming === "new" || p.id !== profile.id).map((p) => p.name)}
          note={naming === "new" ? `Starts as a copy of "${profile.name}". It isn't put in use${ownPage ? "" : ": choose that on the Overview tab"}.` : undefined}
          onClose={() => setNaming(null)}
          onSubmit={(name) => {
            if (naming === "new") {
              const r = addProfile(config, name, profile.id);
              onChange(r.config);
              setSelected(r.id);
            } else {
              onChange(saveProfile(config, { ...profile, name }));
            }
            setNaming(null);
          }}
        />
      )}
    </Stack>
  );
}
