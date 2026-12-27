/*
 * A mesh's radio and addressing: region with a channel and width from the region's table, the mesh ID, the password
 * (keep, a new random one the server makes, typed, or an open mesh), the /24 with each gateway's address and pool,
 * a TX power limit and whether members peer only with chosen peers.
 */
import { Group, PasswordInput, SegmentedControl, Select, SimpleGrid, Stack, Table, Text, TextInput } from "@mantine/core";
import { HALOW_REGIONS, MESH_MAX_GATEWAYS, MESH_TX_POWERS } from "@segap/shared";
import { useState } from "react";
import { Hint, SectionCard } from "../../../components/common";
import { type MeshDraft, type PassMode, firstChannel, gatewayIp, gatewayPoolText, meshChannelOptions, passModeOf, privateSubnet24, withPassMode } from "../../../lib/meshes";
import { SwitchRow } from "../../devices/config/shared";

export function MeshSettings({ draft, onChange, canEdit, hasStored }: { draft: MeshDraft; onChange: (d: MeshDraft) => void; canEdit: boolean; hasStored: boolean }) {
  const mode = passModeOf(draft);
  const [typed, setTyped] = useState(typeof draft.pass === "string" && mode === "set" ? draft.pass : "");
  const readOnly = !canEdit;
  const passModes: { value: PassMode; label: string }[] = [
    ...(hasStored ? [{ value: "keep" as const, label: "Keep the current one" }] : []),
    { value: "generate", label: "New random one" },
    { value: "set", label: "Type one" },
    { value: "open", label: "Open (no password)" },
  ];
  return (
    <Stack gap="md">
      <SectionCard title="Radio">
        <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md" verticalSpacing="sm">
          <Select
            label="Region"
            description="Must match your country's sub-GHz rules."
            data={HALOW_REGIONS}
            value={draft.region}
            onChange={(r) => r && onChange({ ...draft, region: r, ...firstChannel(r, draft.bw) })}
            allowDeselect={false}
            readOnly={readOnly}
          />
          <Select
            label="Channel and width"
            description={`From region ${draft.region}'s channel table.`}
            data={meshChannelOptions(draft.region)}
            value={`${draft.channel}:${draft.bw}`}
            onChange={(v) => {
              if (!v) return;
              const [ch, bw] = v.split(":").map(Number);
              onChange({ ...draft, channel: ch!, bw: bw as MeshDraft["bw"] });
            }}
            allowDeselect={false}
            searchable
            readOnly={readOnly}
          />
          <TextInput
            label="Mesh ID"
            description="The HaLow SSID of every member."
            value={draft.ssid}
            onChange={(e) => onChange({ ...draft, ssid: e.currentTarget.value })}
            maxLength={32}
            readOnly={readOnly}
          />
          <Select
            label="TX power limit"
            description="On every member; lower it for short links."
            data={[{ value: "", label: "Each unit's own" }, ...MESH_TX_POWERS.map((p) => ({ value: String(p), label: p === 0 ? "Regulatory maximum" : `${p} dBm` }))]}
            value={draft.txPower === undefined ? "" : String(draft.txPower)}
            onChange={(v) => {
              const next = { ...draft };
              if (!v) delete next.txPower;
              else next.txPower = Number(v);
              onChange(next);
            }}
            allowDeselect={false}
            readOnly={readOnly}
          />
        </SimpleGrid>
      </SectionCard>

      <SectionCard title="Password">
        <Stack gap="sm">
          <SegmentedControl
            value={mode}
            onChange={(v) => onChange(withPassMode(draft, v as PassMode, typed))}
            data={passModes}
            disabled={readOnly}
            w="fit-content"
          />
          {mode === "set" && (
            <PasswordInput
              label="Mesh password"
              description="WPA3-SAE, 8-63 characters."
              value={typed}
              onChange={(e) => {
                setTyped(e.currentTarget.value);
                onChange(withPassMode(draft, "set", e.currentTarget.value));
              }}
              readOnly={readOnly}
              autoComplete="new-password"
              maw={360}
            />
          )}
          <Hint>
            {mode === "keep"
              ? "The members keep the password they have."
              : mode === "generate"
                ? "The server makes a random password at save; every member gets it with the next Apply."
                : mode === "open"
                  ? "Anyone with the mesh ID may join: use this only for tests."
                  : "Every member gets this password with the next Apply."}
          </Hint>
        </Stack>
      </SectionCard>

      <SectionCard title="Addressing">
        <Stack gap="sm">
          <TextInput
            label="Subnet"
            description="The mesh's /24: gateway k is .k and hands out .100+25(k-1) to .124+25(k-1)."
            value={draft.subnet}
            onChange={(e) => onChange({ ...draft, subnet: e.currentTarget.value })}
            error={!privateSubnet24(draft.subnet) ? "A private /24, such as 192.168.160.0/24" : undefined}
            ff="monospace"
            readOnly={readOnly}
            maw={320}
          />
          {privateSubnet24(draft.subnet) && (
            <Table withTableBorder verticalSpacing={4} fz="sm" maw={520}>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Gateway</Table.Th>
                  <Table.Th>Router address</Table.Th>
                  <Table.Th>DHCP pool</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {Array.from({ length: MESH_MAX_GATEWAYS }, (_, i) => i + 1).map((k) => (
                  <Table.Tr key={k}>
                    <Table.Td>{k}</Table.Td>
                    <Table.Td ff="monospace">{gatewayIp(draft.subnet, k)}</Table.Td>
                    <Table.Td ff="monospace">{gatewayPoolText(draft.subnet, k)}</Table.Td>
                  </Table.Tr>
                ))}
              </Table.Tbody>
            </Table>
          )}
          <SwitchRow
            label="Restrict peers"
            description="On: each member peers only with the members chosen for it (at most 4, on the Members tab). Off: with any unit that has the mesh ID and password."
            checked={draft.restrictPeers}
            onChange={(v) => onChange({ ...draft, restrictPeers: v })}
            disabled={readOnly}
          />
          <Group>
            <Text size="xs" c="dimmed">
              Gateways run NAT, DHCP and the DNS proxy; points run the DNS proxy unless their gateway choice is Off.
            </Text>
          </Group>
        </Stack>
      </SectionCard>
    </Stack>
  );
}
