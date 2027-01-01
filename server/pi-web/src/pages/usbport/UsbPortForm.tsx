/* The settings of the USB port: the three roles, and what belongs to the chosen one. */
import { Chip, Group, NumberInput, Radio, SegmentedControl, Stack, Text, TextInput } from "@mantine/core";
import { Hint } from "@web/components/basics";
import { networkCidr } from "@web/lib/ipv4";
import { SectionLabel, SwitchRow } from "@web/pages/devices/config/shared";
import { type Field, type Network, RESCUE_ADDRESS, type UsbPortConfig, isRole } from "./usbPort";

const ROLES = [
  { role: "lan", label: "LAN: give the connected device internet", description: "The board serves the computer, phone or router on the cable." },
  { role: "wan", label: "WAN: get internet from the connected device", description: "The board gets its internet from the computer, phone or router. That device must share its connection." },
  { role: "off", label: "Off: only for managing this board", description: `SSH and the console, at ${RESCUE_ADDRESS}. Nothing behind the board can be reached.` },
] as const;

/** For the typed address only, not its label. */
const MONO = { input: { fontFamily: "var(--mantine-font-family-monospace)" } };

interface Props {
  config: UsbPortConfig;
  onChange: (c: UsbPortConfig) => void;
  readOnly: boolean;
  /** The SegAP networks; null when they could not be loaded. */
  networks: Network[] | null;
  problems: Partial<Record<Field, string>>;
}

export function UsbPortForm({ config, onChange, readOnly, networks, problems }: Props) {
  const { role, lan, wan } = config;
  const setLan = (patch: Partial<UsbPortConfig["lan"]>) => onChange({ ...config, lan: { ...lan, ...patch } });
  const setWan = (patch: Partial<UsbPortConfig["wan"]>) => onChange({ ...config, wan: { ...wan, ...patch } });
  const address = (field: "ip" | "gateway" | "dns1" | "dns2", label: string) => (
    <TextInput label={label} value={wan[field]} onChange={(e) => setWan({ [field]: e.currentTarget.value })} error={problems[`wan.${field}`]} readOnly={readOnly} styles={MONO} />
  );

  return (
    <Stack gap="sm">
      <Radio.Group value={role} onChange={(v) => isRole(v) && onChange({ ...config, role: v })} aria-label="Role of the USB port">
        <Stack gap="xs">
          {ROLES.map((r) => (
            <Radio.Card
              key={r.role}
              value={r.role}
              p="sm"
              disabled={readOnly}
              aria-label={r.label}
              style={{ borderColor: role === r.role ? "var(--mantine-primary-color-filled)" : undefined, cursor: readOnly ? "not-allowed" : undefined }}
            >
              <Group wrap="nowrap" align="flex-start" gap="sm">
                <Radio.Indicator disabled={readOnly} />
                <div>
                  <Text size="sm" fw={600}>
                    {r.label}
                  </Text>
                  <Hint>{r.description}</Hint>
                </div>
              </Group>
            </Radio.Card>
          ))}
        </Stack>
      </Radio.Group>

      {role === "lan" && (
        <>
          <SectionLabel>Address</SectionLabel>
          <TextInput
            label="Board's address"
            description="Empty: the board picks a free one. Set it if the connected device already uses that network elsewhere. The mask is always /24."
            placeholder="Automatic"
            value={lan.ip}
            onChange={(e) => setLan({ ip: e.currentTarget.value })}
            error={problems["lan.ip"]}
            readOnly={readOnly}
            maw={420}
            styles={MONO}
          />

          <SectionLabel>Access of the connected device</SectionLabel>
          <SwitchRow
            label="Offer the board as gateway"
            description="Off: the device gets an address, but keeps its own way to the internet. On: Windows uses the board only while it has no other internet; another system may prefer the cable to its own."
            checked={lan.offerGateway}
            onChange={(v) => setLan({ offerGateway: v })}
            disabled={readOnly}
          />
          <SwitchRow label="Internet access" description="Through the board's own connection." checked={lan.internet} onChange={(v) => setLan({ internet: v })} disabled={readOnly} />
          <SwitchRow
            label="May reach the home network"
            description="The devices on the network the board itself is connected to, such as a printer or the home router's page."
            checked={lan.homeNetwork}
            onChange={(v) => setLan({ homeNetwork: v })}
            disabled={readOnly}
          />
          {lan.offerGateway && !lan.internet && lan.homeNetwork && (
            <SwitchRow
              label="Tell it the way to the home network"
              description="Without internet access the device gets no gateway, so it needs this to find the home network. Leave it off if the device is in the home network itself: it would then reach its own router through this cable."
              checked={lan.homeRoute}
              onChange={(v) => setLan({ homeRoute: v })}
              disabled={readOnly}
            />
          )}
          <Stack gap={6}>
            <Text size="sm" fw={500}>
              SegAP networks it may reach
            </Text>
            {networks === null ? (
              <Hint>The networks can't be loaded; the choice stays as it is.</Hint>
            ) : networks.length === 0 ? (
              <Hint>There are no networks.</Hint>
            ) : (
              <>
                <Hint>One-way: devices in these networks can only answer.</Hint>
                <Chip.Group multiple value={lan.canReach} onChange={(v) => !readOnly && setLan({ canReach: v })}>
                  <Group gap={6}>
                    {networks.map((n) => (
                      <Chip key={n.id} value={n.id} size="sm" disabled={readOnly}>
                        {n.name} · {networkCidr(n.gateway, n.prefix) || "?"}
                      </Chip>
                    ))}
                  </Group>
                </Chip.Group>
              </>
            )}
          </Stack>
        </>
      )}

      {role === "wan" && (
        <>
          <SectionLabel>Address</SectionLabel>
          <SegmentedControl
            data={[
              { value: "dhcp", label: "Automatic (DHCP)" },
              { value: "fixed", label: "Fixed address" },
            ]}
            value={wan.dhcp ? "dhcp" : "fixed"}
            onChange={(v) => setWan({ dhcp: v === "dhcp" })}
            disabled={readOnly}
            aria-label="Address"
            style={{ alignSelf: "flex-start" }}
          />
          {wan.dhcp ? (
            <Hint>The connected device gives the board its address.</Hint>
          ) : (
            <>
              <Group grow align="flex-start">
                {address("ip", "Board's address")}
                <NumberInput
                  label="Prefix /"
                  value={wan.prefix}
                  min={16}
                  max={30}
                  allowDecimal={false}
                  onChange={(v) => setWan({ prefix: typeof v === "number" ? v : Number(v) || 0 })}
                  error={problems["wan.prefix"]}
                  readOnly={readOnly}
                  maw={110}
                />
              </Group>
              {address("gateway", "Gateway (the connected device)")}
              <Group grow align="flex-start">
                {address("dns1", "DNS 1 (optional)")}
                {address("dns2", "DNS 2 (optional)")}
              </Group>
            </>
          )}

          <SectionLabel>Priority</SectionLabel>
          <SegmentedControl
            data={[
              { value: "last", label: "Use USB last" },
              { value: "first", label: "Use USB first" },
            ]}
            value={wan.prefer}
            onChange={(v) => setWan({ prefer: v === "first" ? "first" : "last" })}
            disabled={readOnly}
            aria-label="Priority"
            style={{ alignSelf: "flex-start" }}
          />
          <Hint>{wan.prefer === "first" ? "The board uses USB even while its cable or Wi-Fi connection works." : "The board uses USB only while it has no other connection."}</Hint>
        </>
      )}

      <SectionLabel>Management</SectionLabel>
      {role !== "off" && (
        <SwitchRow
          label="Allow management over USB"
          description={`${role === "wan" ? "The connected device itself" : "The connected device"} can open SSH and this page. The console on the cable always works, with the board's login.`}
          checked={config.manage}
          onChange={(v) => onChange({ ...config, manage: v })}
          disabled={readOnly}
        />
      )}
      <SwitchRow
        label="The connected device may switch the role"
        description="SegAP on a connected phone or router can change it without a password: the cable is the proof."
        checked={config.hostMaySwitch}
        onChange={(v) => onChange({ ...config, hostMaySwitch: v })}
        disabled={readOnly}
      />
    </Stack>
  );
}
