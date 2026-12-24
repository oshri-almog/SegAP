/*
 * A device's share of the fleet-wide access policy (GET /devices/:id/acl): how many rules concern it and which
 * revision of them, what the server sent and when (or why it couldn't), and what the device reported it applied
 * (rules it skipped, an error). A device whose SegAP doesn't enforce access rules says so.
 */
import { Alert, Anchor, Button, Collapse, Group, List, Stack, Table, Text } from "@mantine/core";
import { IconAlertTriangle, IconShieldLock } from "@tabler/icons-react";
import type { AclSelector, AclShare } from "@segap/shared";
import { useState } from "react";
import { Link } from "react-router";
import { useDeviceAcl } from "../../api/hooks";
import { InfoAlert, KeyValue, Mono, QueryView, RelativeTime, SectionCard } from "../../components/common";
import type { PhoneConfig } from "../../lib/phoneConfig";
import { reportedText } from "../policy/CheckResult";

/** A selector of the share in this device's words ("Crew", "printer on Crew", "the internet"). */
export function selectorText(s: AclSelector, config: PhoneConfig | null): string {
  const groupName = (id: string) => config?.groups.find((g) => g.id === id)?.name ?? id;
  const linkName = (id: string) => {
    const l = config?.usbLinks.find((x) => x.id === id);
    return l ? String(l["name"] ?? id) : id;
  };
  if (s.group !== undefined) return s.mac ? `${s.mac} on ${groupName(s.group)}` : groupName(s.group);
  if (s.link !== undefined) return s.cidr ? `${s.cidr} behind ${linkName(s.link)}` : `USB link ${linkName(s.link)}`;
  if (s.self) return "this device";
  if (s.internet) return "the internet";
  if (s.tailnet !== undefined) return s.tailnet === "100.64.0.0/10" ? "the tailnet" : `tailnet ${s.tailnet}`;
  if (s.cidr !== undefined) return s.cidr;
  return "?";
}

function protoText(r: AclShare["rules"][number]): string {
  if (r.proto === "any") return "everything";
  if (r.proto === "icmp") return "ping (ICMP)";
  const proto = r.proto === "tcp udp" ? "TCP and UDP" : r.proto.toUpperCase();
  return r.ports.length ? `${proto} ${r.ports.join(", ")}` : `all ${proto}`;
}

function ShareRules({ share, config }: { share: AclShare; config: PhoneConfig | null }) {
  return (
    <Table.ScrollContainer minWidth={560}>
      <Table verticalSpacing={4} horizontalSpacing="xs" striped>
        <Table.Thead>
          <Table.Tr>
            <Table.Th>Rule</Table.Th>
            <Table.Th>From</Table.Th>
            <Table.Th>To</Table.Th>
            <Table.Th>Ports</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {share.rules.map((r) => (
            <Table.Tr key={r.id}>
              <Table.Td>
                <Text size="sm" c={r.action === "allow" ? "teal" : "red"}>
                  {r.action} <Mono size="xs">{r.id}</Mono>
                </Text>
              </Table.Td>
              <Table.Td>
                <Text size="sm">{r.src.map((s) => selectorText(s, config)).join(", ")}</Text>
              </Table.Td>
              <Table.Td>
                <Text size="sm">{r.dst.map((s) => selectorText(s, config)).join(", ")}</Text>
              </Table.Td>
              <Table.Td>
                <Text size="sm">{protoText(r)}</Text>
              </Table.Td>
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  );
}

export function DeviceAclCard({ deviceId, noun, config }: { deviceId: string; noun: "phone" | "router"; config: PhoneConfig | null }) {
  const q = useDeviceAcl(deviceId);
  const [open, setOpen] = useState(false);
  return (
    <SectionCard
      title="Access policy"
      actions={
        <Anchor component={Link} to="/policy" size="sm">
          <Group gap={4} component="span">
            <IconShieldLock size={14} /> Open the access policy
          </Group>
        </Anchor>
      }
    >
      <QueryView query={q} loadingLabel="Loading…">
        {(a) => {
          const reported = reportedText(a.status);
          const waiting = a.share !== null && a.pushedRev !== a.share.rev;
          return (
            <Stack gap="sm">
              {!a.capable && (
                <InfoAlert color="gray" title={`This ${noun} doesn't enforce access rules yet`}>
                  Its SegAP doesn't announce access rules, so the server doesn't send it its share. Once it is updated, it gets its rules when it connects.
                </InfoAlert>
              )}
              <KeyValue
                labelWidth={150}
                items={[
                  [
                    "Rules for it",
                    a.share ? (
                      <Text size="sm">
                        {a.share.rules.length} rule{a.share.rules.length === 1 ? "" : "s"}, revision <Mono>{a.share.rev.slice(0, 12)}</Mono>
                      </Text>
                    ) : (
                      <Text size="sm" c="dimmed">
                        none: no rule of the applied policy concerns this {noun}
                      </Text>
                    ),
                  ],
                  [
                    "Sent",
                    a.pushedAt ? (
                      <Text size="sm">
                        {a.pushedRev ? <Mono>{a.pushedRev.slice(0, 12)}</Mono> : "no rules"}, <RelativeTime value={a.pushedAt} />
                        {waiting ? " (a newer share waits to be sent)" : ""}
                      </Text>
                    ) : (
                      <Text size="sm" c="dimmed">
                        {waiting ? (a.capable ? `not yet: the ${noun} gets it when it connects` : "not sent") : "nothing sent"}
                      </Text>
                    ),
                  ],
                  [
                    `What the ${noun} reported`,
                    <Text key="r" size="sm" c={reported.color}>
                      {reported.text}
                      {a.status && a.statusAt ? (
                        <Text span c="dimmed" inherit>
                          {" "}
                          (<RelativeTime value={a.statusAt} />)
                        </Text>
                      ) : null}
                    </Text>,
                  ],
                ]}
              />
              {a.pushError && (
                <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="The last send failed">
                  {a.pushError}
                </Alert>
              )}
              {a.status && a.status.skipped.length > 0 && (
                <Stack gap={2}>
                  <Text size="sm" fw={500}>
                    Rules it skipped
                  </Text>
                  <List size="sm" spacing={2}>
                    {a.status.skipped.map((s, i) => (
                      <List.Item key={i}>{s}</List.Item>
                    ))}
                  </List>
                </Stack>
              )}
              {a.share && a.share.rules.length > 0 && (
                <>
                  <Group>
                    <Button size="compact-sm" variant="subtle" onClick={() => setOpen((o) => !o)}>
                      {open ? "Hide its rules" : "Show its rules"}
                    </Button>
                  </Group>
                  <Collapse expanded={open}>
                    <ShareRules share={a.share} config={config} />
                  </Collapse>
                </>
              )}
            </Stack>
          );
        }}
      </QueryView>
    </SectionCard>
  );
}
