/*
 * "What is this board for?" on an ESP32 device (the same form as on its setup page): one choice per HaLow board, with the
 * networks its radios carry or the HaLow network it joins. Saving makes one change of the link, the networks, the
 * channels and the uplinks (lib/esp32.ts, setJob). Channels and access points come from the board while it is plugged in.
 */
import { Anchor, Button, Checkbox, Collapse, Group, NumberInput, Radio, Select, Stack, Switch, Text, TextInput, Tooltip } from "@mantine/core";
import { BOARD_WIFI_CHANNELS, HALOW_WIDTHS, MAX_HALOW_BASES, type HalowChannels } from "@segap/shared";
import { IconSearch } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api, seg } from "../../../api/client";
import { ErrorAlert, Hint } from "../../../components/common";
import { type BoardJob, type EspContext, JOBS, type JobForm, asksHalow, boardCan, boardOf, jobOf, networkOn, pinnedTo, pluggedIn, radioLabel, radios24, readEsp32 } from "../../../lib/esp32";
import { formatDbm } from "../../../lib/format";
import { arr, isObj, num, str } from "../../../lib/json";
import { type PhoneConfig, type UsbLink, isMasked, linkLabel } from "../../../lib/phoneConfig";
import { SecretInput } from "./shared";

interface Found { ssid: string; bssid: string; channel: number | null; rssi: number | null }

interface Props {
  config: PhoneConfig;
  link: UsbLink;
  form: JobForm;
  onChange: (f: JobForm) => void;
  esp: EspContext;
  readOnly: boolean;
}

/** What the choice means beside the field, before it is saved. */
export function jobWarnings({ config: c, link: l, form: f, esp }: Omit<Props, "onChange" | "readOnly">): string[] {
  const out: string[] = [];
  const board = boardOf(esp.tel, l);
  const name = linkLabel(l);
  const wifi = `wifi:${l.id}`;
  const takes = f.job === "ap" || f.job === "gateway";
  const pinned = takes || f.job === "none" ? pinnedTo(c, `usb:${l.id}`) : [];
  if (pinned.length > 0) out.push(`${pinned.join(", ")} uses this board for internet. It will use every uplink then.`);
  if (takes && board?.factoryLogin) {
    out.push("The board still has HaLowRouter's own password. It gets a new random one, kept on SegAP and given to this server: every device on its Wi-Fi could try the old one.");
  }
  if (takes && !pluggedIn(board)) out.push("The board isn't plugged in: channels are numbers here, and it gets its settings when it comes.");
  if (takes && f.wifiNet) {
    const others = ["radio0", ...c.usbLinks.filter((x) => x.id !== l.id).map((x) => `wifi:${x.id}`)];
    if (others.some((x) => networkOn(c, x)?.id === f.wifiNet)) out.push("Devices on different radios reach each other by address, but don't find each other by themselves (casting, printers).");
    if (f.wifiChannel) {
      for (const x of radios24(c, esp.tel)) {
        if (x.name !== wifi && x.channel && Math.abs(x.channel - f.wifiChannel) < 5) {
          out.push(`${name} (channel ${f.wifiChannel}) and ${radioLabel(c, x.name)} (channel ${x.channel}) disturb each other: use 1, 6 and 11.`);
        }
      }
    }
  }
  const was = jobOf(c, l);
  if ((was === "internet" || was === "point") && f.job && f.job !== was && !esp.tel.uplinks.some((u) => !u.name.endsWith(l.id) && u.up && u.internet)) {
    out.push("SegAP has its internet from this board, and no other uplink works now: it goes offline, and this page loses it.");
  }
  return out;
}

function AccessPoints({ form, onChange, esp, link, readOnly }: Props) {
  const [name, setName] = useState<string | null>(null);
  const scan = useMutation({
    mutationFn: () => api.post<unknown>(`/devices/${seg(esp.deviceId)}/boards/${seg(link.serial)}/halow-scan`),
    meta: { silent: true },
  });
  const r = scan.data;
  const found: Found[] = (Array.isArray(r) ? r : arr(r, "results")).filter(isObj).map((n) => ({ ssid: str(n, "ssid") ?? "", bssid: str(n, "bssid") ?? "", channel: num(n, "channel"), rssi: num(n, "rssi") }));
  const names = [...new Set(found.map((x) => x.ssid).filter(Boolean))];
  const bases = form.halow.bases ?? [];
  const has = (b: string) => bases.some((x) => x.toUpperCase() === b.toUpperCase());
  const points = [...found.filter((x) => x.ssid === (name ?? form.halow.ssid) && x.bssid), ...bases.filter((b) => !found.some((x) => x.bssid.toUpperCase() === b.toUpperCase())).map((b) => ({ bssid: b, channel: null, rssi: null }))];
  const board = boardOf(esp.tel, link);
  const error = str(r, "error");
  const cant = !esp.online ? "SegAP is offline" : !pluggedIn(board) ? "The board isn't plugged in" : !board.up ? `The board can't be asked now: ${board.error ?? "it doesn't answer"}` : null;
  return (
    <Stack gap="xs">
      {!readOnly && (
        <Tooltip label={cant} disabled={!cant} withArrow>
          <Button size="xs" variant="default" w="fit-content" leftSection={<IconSearch size={14} />} loading={scan.isPending} disabled={!!cant} onClick={() => scan.mutate()}>
            Search for HaLow networks
          </Button>
        </Tooltip>
      )}
      {scan.isPending && <Hint>The board searches. This takes up to a minute.</Hint>}
      {scan.error && <ErrorAlert error={scan.error} title="The board couldn't search" />}
      {error && <Text size="sm" c="red">The board says: {error}</Text>}
      {scan.isSuccess && !error && names.length === 0 && <Text size="sm" c="dimmed">No HaLow network found.</Text>}
      {names.map((n) => {
        const all = found.filter((x) => x.ssid === n);
        const best = Math.max(...all.map((x) => x.rssi ?? -200));
        return (
          <Group key={n} gap="xs" justify="space-between">
            <Text size="sm">{n} <Text span size="xs" c="dimmed">{all.length} access point{all.length === 1 ? "" : "s"}, {best > -200 ? formatDbm(best) : "no signal value"}</Text></Text>
            <Button size="compact-xs" variant="light" aria-label={`Choose ${n}`} onClick={() => {
              setName(n);
              const same = n === form.halow.ssid;
              onChange({ ...form, halow: { ...form.halow, ssid: n, bases: same ? bases : [], ...(same ? {} : { password: "" }) } });
            }}>Choose</Button>
          </Group>
        );
      })}
      {points.length > 0 && (
        <Checkbox.Group label="Only these access points" description={`None ticked: any with this name. At most ${MAX_HALOW_BASES}.`} value={points.filter((p) => has(p.bssid)).map((p) => p.bssid)}
          onChange={(v) => !readOnly && onChange({ ...form, halow: { ...form.halow, bases: v.slice(0, MAX_HALOW_BASES) } })}>
          <Stack gap={4} mt={4}>
            {points.map((p) => <Checkbox key={p.bssid} value={p.bssid} disabled={readOnly} label={`${p.bssid}${p.channel ? ` · channel ${p.channel}` : ""}${p.rssi !== null ? ` · ${formatDbm(p.rssi)}` : ""}`} />)}
          </Stack>
        </Checkbox.Group>
      )}
    </Stack>
  );
}

/** HaLow channel and width: the board's own list for its region, else numbers. 0 / 0: chosen by SegAP. */
function HalowChannel({ config, link, form, onChange, esp, readOnly }: Props) {
  const region = form.halow.region || readEsp32(config).halowRegion;
  const plugged = esp.online && !!boardOf(esp.tel, link)?.nodeId;
  const list = useQuery({
    queryKey: ["devices", "halow-channels", esp.deviceId, link.serial, region],
    queryFn: () => api.get<HalowChannels>(`/devices/${seg(esp.deviceId)}/boards/${seg(link.serial)}/halow-channels`, { region }),
    enabled: plugged && /^[A-Z]{2}$/.test(region), staleTime: 10 * 60_000, retry: false, meta: { silent: true },
  });
  const ch = form.halow.channel ?? 0;
  const bw = form.halow.bw ?? 0;
  const set = (channel: number, width: number) => onChange({ ...form, halow: { ...form.halow, channel, bw: width as typeof form.halow.bw } });
  const now = `${ch}/${bw}`;
  const offered = (list.data?.channels ?? []).map((c) => ({ value: `${c.ch}/${c.bw}`, label: `Channel ${c.ch}, ${c.bw} MHz wide${c.freqKhz ? `, ${(c.freqKhz / 1000).toFixed(1)} MHz` : ""}` }));
  if (offered.length > 0) {
    const data = [{ value: "0/0", label: "Automatic: chosen by SegAP" }, ...offered];
    if (!data.some((d) => d.value === now)) data.push({ value: now, label: `Channel ${ch || "automatic"}, ${bw || "automatic"} MHz (as it is set)` });
    return (
      <Select label="HaLow channel" description={`What ${list.data!.source === "unit" ? "the board" : "its firmware"} allows in ${region}. SegAP chooses channels that don't disturb each other.`} searchable allowDeselect={false} readOnly={readOnly}
        data={data} value={now} onChange={(v) => v && set(...(v.split("/").map(Number) as [number, number]))} />
    );
  }
  return (
    <Stack gap={4}>
      <Group gap="sm" align="flex-end">
        <NumberInput label="HaLow channel (0 = automatic)" value={ch} min={0} max={255} allowDecimal={false} w={230} readOnly={readOnly} onChange={(v) => set(Number(v) || 0, bw)} />
        <Select label="Width" value={String(bw)} allowDeselect={false} w={180} readOnly={readOnly} onChange={(v) => set(ch, Number(v))}
          data={[{ value: "0", label: "Automatic" }, ...HALOW_WIDTHS.map((w) => ({ value: String(w), label: `${w} MHz` }))]} />
      </Group>
      <Hint>{region ? "The board's own list of channels can be read while it is plugged in." : "Choose the HaLow region to see the board's own list of channels."}</Hint>
    </Stack>
  );
}

export function BoardJobFields(p: Props) {
  const { config: c, link: l, form: f, onChange, esp, readOnly } = p;
  const [more, setMore] = useState(false);
  const can = boardCan(esp, l);
  const set = (patch: Partial<JobForm>) => onChange({ ...f, ...patch });
  const halow = (patch: Partial<JobForm["halow"]>) => set({ halow: { ...f.halow, ...patch } });
  const noMesh = can && !can.mesh ? "This board can't be in a mesh" : "";
  const cannot: Record<BoardJob, string> = {
    internet: "", ap: can && !can.halowAp && !can.wifi ? "This board has HaLow client only" : "", gateway: noMesh, point: noMesh, none: "",
  };
  const takes = f.job === "ap" || f.job === "gateway";
  const mesh = f.job === "gateway" || f.job === "point";
  const carriesHalow = takes && f.halowNet !== "" && f.halowNet !== "keep";
  const ownRadio = carriesHalow || f.job === "point" || (f.job === "internet" && f.over === "halow");
  const nets = c.groups.map((g) => ({ value: g.id, label: g.enabled ? g.name : `${g.name} (switched off)` }));
  const keep = !l.halow && !networkOn(c, `halow:${l.id}`);
  const warnings = f.job ? jobWarnings(p) : [];
  return (
    <Stack gap="sm">
      <Radio.Group label="What is this board for?" value={f.job} onChange={(v) => !readOnly && set({ job: v as BoardJob })}
        description={f.job ? undefined : "Choose one. SegAP changes the board's settings for it, and the board restarts, about 15 seconds."}>
        <Stack gap={6} mt={6}>
          {(Object.keys(JOBS) as BoardJob[]).map((k) => <Radio key={k} value={k} label={JOBS[k].label} description={cannot[k] || JOBS[k].line} disabled={readOnly || (!!cannot[k] && f.job !== k)} />)}
        </Stack>
      </Radio.Group>

      {f.job === "internet" && (
        <Select label="Where its internet comes from" allowDeselect={false} readOnly={readOnly} value={f.over} onChange={(v) => set({ over: v as JobForm["over"] })}
          data={[{ value: "halow", label: "HaLow: join an access point" }, { value: "asis", label: "As the board is set up now (HaLow, its Wi-Fi, Ethernet or mesh)" }]} />
      )}
      {takes && can?.wifi !== false && (
        <Group gap="sm" grow align="flex-start">
          <Select label="Network on Wi-Fi 2.4 GHz" allowDeselect={false} readOnly={readOnly} value={f.wifiNet} data={[{ value: "", label: f.halowNet === "keep" ? "None: as the board is set up now" : "None: Wi-Fi off" }, ...nets]} onChange={(v) => set({ wifiNet: v ?? "" })} />
          <Select label="Wi-Fi channel" description="In the hotspot profile in use" allowDeselect={false} readOnly={readOnly || !f.wifiNet} value={String(f.wifiChannel)} onChange={(v) => set({ wifiChannel: Number(v) })}
            inputWrapperOrder={["label", "input", "description"]} data={[{ value: "0", label: "Automatic" }, ...BOARD_WIFI_CHANNELS.map((n) => ({ value: String(n), label: `Channel ${n}` }))]} />
        </Group>
      )}
      {takes && (can?.halowAp !== false || f.job === "gateway") && (
        <Select label={f.job === "gateway" ? "Network in the mesh" : "Network on HaLow"} allowDeselect={false} readOnly={readOnly} value={f.halowNet} onChange={(v) => set({ halowNet: v ?? "" })}
          data={[{ value: "", label: "None: HaLow off" }, ...(keep ? [{ value: "keep", label: "As the board is set up now" }] : []), ...nets]} />
      )}
      {carriesHalow && (
        <Switch label="The network's own name and password" description="The name gets the ending -HaLow. Off: type a name and password for HaLow." checked={f.ownName} disabled={readOnly} onChange={(e) => set({ ownName: e.currentTarget.checked })} />
      )}
      {asksHalow(f) && (
        <>
          <TextInput label={mesh ? "Mesh name" : "HaLow network"} value={f.halow.ssid ?? ""} maxLength={32} readOnly={readOnly}
            onChange={(e) => halow({ ssid: e.currentTarget.value, ...(isMasked(f.halow.password) ? { password: "" } : {}) })} />
          {!f.halow.open && <SecretInput label="HaLow password" value={f.halow.password ?? ""} onChange={(v) => halow({ password: v })} readOnly={readOnly} withGenerate={takes} />}
          <Switch label="Open network, without a password" checked={f.halow.open === true} disabled={readOnly} onChange={(e) => halow({ open: e.currentTarget.checked })} />
        </>
      )}
      {f.job === "internet" && f.over === "halow" && <AccessPoints {...p} />}
      {ownRadio && f.job !== "internet" && <HalowChannel {...p} />}
      {ownRadio && (
        <>
          <Anchor component="button" type="button" size="sm" w="fit-content" aria-expanded={more} onClick={() => setMore((x) => !x)}>More HaLow settings</Anchor>
          <Collapse expanded={more}>
            <Group gap="sm" align="flex-start">
              <TextInput label="HaLow region" description={`Empty: ${readEsp32(c).halowRegion || "as the board has it"}`} value={f.halow.region ?? ""} maxLength={2} w={150} readOnly={readOnly} onChange={(e) => halow({ region: e.currentTarget.value.toUpperCase() })} />
              <NumberInput label="HaLow power (dBm)" description="0: as the board has it" value={f.halow.txPower ?? 0} min={0} max={30} allowDecimal={false} w={180} readOnly={readOnly} onChange={(v) => halow({ txPower: Number(v) || 0 })} />
              {takes && <NumberInput label="HaLow devices at most" description="0: as the board has it" value={f.halow.maxStations ?? 0} min={0} max={8} allowDecimal={false} w={190} readOnly={readOnly} onChange={(v) => halow({ maxStations: Number(v) || 0 })} />}
            </Group>
          </Collapse>
        </>
      )}
      {warnings.map((w) => <Text key={w} size="sm" c="orange">{w}</Text>)}
    </Stack>
  );
}
