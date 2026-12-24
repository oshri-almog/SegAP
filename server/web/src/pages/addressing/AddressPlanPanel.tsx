/*
 * The address plan (ADDRESS-PLAN.md): every SegAP network gets a subnet no other SegAP network uses, from the
 * server's pool, a /21 block per device. The plan (on or off, the pool) with what turning it on does; what the
 * last change or renumbering moved, device by device; and each device's block and networks with what is wrong with
 * them, with "Renumber now". Admins change it (GET /addressing for everyone; PUT /addressing and POST
 * /addressing/renumber for admins); it sits in Admin → Settings and, read-only for the others, at /address-plan.
 */
import { Alert, Anchor, Badge, Button, Group, List, Stack, Table, Text, TextInput, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle, IconArrowsShuffle, IconCircleCheck, IconInfoCircle, IconX } from "@tabler/icons-react";
import { addressPlanPutSchema, DEFAULT_ADDRESS_POOL, type AddressPlanDevice, type AddressPlanView, type RenumberResult } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { api } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { qk, useAddressPlan } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { InfoAlert, KeyValue, Mono, QueryView, SectionCard } from "../../components/common";
import { moveText } from "../../lib/addressPlan";

/** What turning the plan on does, in plain words (the confirm dialog and the card say it). */
export function WhatTurningOnDoes({ pool }: { pool: string }) {
  return (
    <List size="sm" spacing={4}>
      <List.Item>Each SegAP phone and router gets a block of eight /24 subnets from {pool}.</List.Item>
      <List.Item>Every connected device's networks move into its block now: the devices on them reconnect with new addresses.</List.Item>
      <List.Item>A phone's hotspot restarts to use its new subnets; a router applies them at once.</List.Item>
      <List.Item>Devices that are offline move when they connect.</List.Item>
      <List.Item>
        A network shared into the tailnet advertises its new subnet: approve it in the Tailscale admin console (Machines → the network's node → Edit
        route settings).
      </List.Item>
      <List.Item>An access policy that is applied is applied again, since its rules name subnets.</List.Item>
      <List.Item>New networks take the next free subnet of their device's block.</List.Item>
    </List>
  );
}

const RESULT_WORDS: Record<RenumberResult["devices"][number]["result"], { text: string; color: string }> = {
  renumbered: { text: "moved", color: "teal" },
  unchanged: { text: "no change", color: "gray" },
  pending: { text: "moves when it connects", color: "blue" },
  failed: { text: "failed", color: "red" },
};

export function RenumberResultView({ result }: { result: RenumberResult }) {
  const moved = result.devices.some((d) => d.result === "renumbered" && d.moves.length > 0);
  if (result.devices.length === 0) {
    return (
      <Text size="sm" c="dimmed">
        Nothing moved: the address plan is off.
      </Text>
    );
  }
  return (
    <Stack gap="sm">
      <Table.ScrollContainer minWidth={640}>
        <Table verticalSpacing={6} horizontalSpacing="xs" striped>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Device</Table.Th>
              <Table.Th>Result</Table.Th>
              <Table.Th>Networks</Table.Th>
              <Table.Th>Details</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {result.devices.map((d) => {
              const w = RESULT_WORDS[d.result];
              return (
                <Table.Tr key={d.deviceId}>
                  <Table.Td>
                    <Text size="sm">{d.name}</Text>
                  </Table.Td>
                  <Table.Td>
                    <Badge size="sm" variant="light" color={w.color} tt="none">
                      {w.text}
                    </Badge>
                  </Table.Td>
                  <Table.Td>
                    {d.moves.length === 0 ? (
                      <Text size="sm" c="dimmed">
                        none moved
                      </Text>
                    ) : (
                      <Stack gap={0}>
                        {d.moves.map((m) => (
                          <Text key={m.groupId} size="sm" ff="monospace">
                            {moveText(m)}
                          </Text>
                        ))}
                      </Stack>
                    )}
                  </Table.Td>
                  <Table.Td>
                    <Text size="sm" c={d.result === "failed" ? "red" : "dimmed"}>
                      {d.message ?? ""}
                    </Text>
                  </Table.Td>
                </Table.Tr>
              );
            })}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
      {moved && (
        <Text size="sm">
          {result.policyReapplied
            ? "The access policy was applied again with the new subnets."
            : "The access policy wasn't applied again (no revision of it is applied)."}{" "}
          A network shared into the tailnet needs its new route approved in the Tailscale admin console.
        </Text>
      )}
    </Stack>
  );
}

/** A network and what is wrong with it. */
function NetworkLine({ n }: { n: AddressPlanDevice["networks"][number] }) {
  return (
    <Stack gap={0}>
      <Group gap={6} wrap="nowrap">
        <Text size="sm" c={n.enabled ? undefined : "dimmed"}>
          {n.name}
        </Text>
        <Text size="sm" ff="monospace" c={n.issues.length ? "red" : "dimmed"}>
          {n.cidr ?? "no subnet"}
        </Text>
        {!n.enabled && (
          <Text size="xs" c="dimmed">
            (off)
          </Text>
        )}
      </Group>
      {n.issues.map((i) => (
        <Text key={i} size="xs" c="red">
          {i}
        </Text>
      ))}
    </Stack>
  );
}

export function IssuesBadge({ count, tip }: { count: number; tip?: ReactNode }) {
  const badge = (
    <Badge size="sm" variant="light" color={count ? "red" : "teal"} tt="none" leftSection={count ? <IconAlertTriangle size={12} /> : <IconCircleCheck size={12} />}>
      {count ? `${count} issue${count === 1 ? "" : "s"}` : "no issues"}
    </Badge>
  );
  return tip && count ? (
    <Tooltip label={tip} withArrow multiline maw={480} style={{ whiteSpace: "pre-line" }}>
      {badge}
    </Tooltip>
  ) : (
    badge
  );
}

function PlanCard({ view, isAdmin, onResult }: { view: AddressPlanView; isAdmin: boolean; onResult: (title: string, r: RenumberResult) => void }) {
  const qc = useQueryClient();
  const st = view.settings;
  const [pool, setPool] = useState(st.pool || DEFAULT_ADDRESS_POOL);
  useEffect(() => setPool(st.pool || DEFAULT_ADDRESS_POOL), [st.pool]);
  const parsed = addressPlanPutSchema.safeParse({ enabled: true, pool: pool.trim() });
  const poolError = parsed.success ? null : (parsed.error.issues[0]?.message ?? "a pool like 10.192.0.0/12");
  const withBlock = view.devices.filter((d) => d.block).length;

  const put = useMutation({
    mutationFn: (b: { enabled: boolean; pool: string }) => api.put<{ result: RenumberResult; view: AddressPlanView }>("/addressing", b),
    onSuccess: (r, b) => {
      qc.setQueryData(qk.addressing, r.view);
      void qc.invalidateQueries({ queryKey: ["devices"] });
      void qc.invalidateQueries({ queryKey: qk.policyAll });
      if (!b.enabled) notifySuccess("The address plan is off. Networks keep the subnets they have.");
      else onResult(st.enabled ? `The pool is now ${b.pool}: what moved` : "The address plan is on: what moved", r.result);
    },
  });

  const confirmOn = (changing: boolean) =>
    modals.openConfirmModal({
      title: changing ? `Change the pool to ${pool.trim()}?` : "Turn on the address plan?",
      size: "lg",
      children: (
        <Stack gap="sm">
          {changing && (
            <Text size="sm">
              Every device gets a new block from {pool.trim()}, so the networks of every connected device move again.
            </Text>
          )}
          <WhatTurningOnDoes pool={pool.trim()} />
        </Stack>
      ),
      labels: { confirm: changing ? "Change the pool" : "Turn on", cancel: "Cancel" },
      confirmProps: { color: "orange" },
      onConfirm: () => put.mutate({ enabled: true, pool: pool.trim() }),
    });
  const confirmOff = () =>
    modals.openConfirmModal({
      title: "Turn off the address plan?",
      children: (
        <Text size="sm">
          Nothing moves: every network keeps the subnet it has now. The server stops giving out blocks and moving networks, and the networks are no
          longer checked against their blocks.
        </Text>
      ),
      labels: { confirm: "Turn off", cancel: "Cancel" },
      onConfirm: () => put.mutate({ enabled: false, pool: st.pool }),
    });

  return (
    <SectionCard
      title="Address plan"
      actions={
        <Badge variant={st.enabled ? "filled" : "light"} color={st.enabled ? "teal" : "gray"}>
          {st.enabled ? "on" : "off"}
        </Badge>
      }
    >
      <Stack gap="sm">
        <Text size="sm">
          With the address plan on, every SegAP network on every phone and router gets a subnet that no other SegAP network uses, so networks can be
          shared into the tailnet and named by access-policy rules without colliding (the app's own subnets, 192.168.10.0/24 and on, are the same on every
          device).
        </Text>
        <KeyValue
          labelWidth={170}
          items={[
            ["Pool", <Mono key="p">{st.pool}</Mono>],
            ["Each device's block", `a /${st.blockPrefix}: ${2 ** (24 - st.blockPrefix)} networks of /24`],
            st.enabled && ["Devices with a block", `${withBlock} of ${view.devices.length}`],
            ["Networks with a problem", <IssuesBadge key="i" count={view.issues} />],
          ]}
        />
        {!st.enabled && (
          <Stack gap={4}>
            <Text size="sm" fw={500}>
              Turning it on:
            </Text>
            <WhatTurningOnDoes pool={pool.trim() || st.pool} />
          </Stack>
        )}
        {isAdmin ? (
          <Group gap="sm" align="flex-end" wrap="wrap">
            <TextInput
              label="Pool"
              description="A private range from a /8 to a /21; each device takes a block of it"
              value={pool}
              onChange={(e) => setPool(e.currentTarget.value)}
              error={pool.trim() ? poolError : "a pool like 10.192.0.0/12"}
              w={260}
              styles={{ input: { fontFamily: "var(--mantine-font-family-monospace)" } }}
            />
            {st.enabled ? (
              <>
                <Button variant="default" onClick={() => confirmOn(true)} disabled={!parsed.success || pool.trim() === st.pool} loading={put.isPending}>
                  Change the pool…
                </Button>
                <Button variant="outline" color="red" onClick={confirmOff} loading={put.isPending}>
                  Turn off…
                </Button>
              </>
            ) : (
              <Button color="orange" onClick={() => confirmOn(false)} disabled={!parsed.success} loading={put.isPending}>
                Turn on…
              </Button>
            )}
          </Group>
        ) : (
          <Text size="xs" c="dimmed">
            Admins turn the address plan on and change its pool.
          </Text>
        )}
      </Stack>
    </SectionCard>
  );
}

function DevicesCard({ view, isAdmin, onResult }: { view: AddressPlanView; isAdmin: boolean; onResult: (title: string, r: RenumberResult) => void }) {
  const qc = useQueryClient();
  const on = view.settings.enabled;
  const renumber = useMutation({
    mutationFn: (deviceId: string | null) => api.post<{ result: RenumberResult; view: AddressPlanView }>("/addressing/renumber", deviceId ? { deviceId } : {}),
    onSuccess: (r, deviceId) => {
      qc.setQueryData(qk.addressing, r.view);
      void qc.invalidateQueries({ queryKey: ["devices"] });
      void qc.invalidateQueries({ queryKey: qk.policyAll });
      const name = deviceId ? view.devices.find((d) => d.deviceId === deviceId)?.name : null;
      onResult(name ? `Renumbered ${name}` : "Renumbered every device", r.result);
    },
  });
  const confirm = (d: AddressPlanDevice | null) =>
    modals.openConfirmModal({
      title: d ? `Renumber ${d.name} now?` : "Renumber every device now?",
      children: (
        <Text size="sm">
          {d ? `${d.name}'s networks` : "The networks of every connected device"} that are outside {d ? "its" : "their"} block move into it: the devices
          on them reconnect with new addresses, and a phone's hotspot restarts. Networks already in place don't change. Offline devices move when they
          connect.
        </Text>
      ),
      labels: { confirm: "Renumber now", cancel: "Cancel" },
      confirmProps: { color: "orange" },
      onConfirm: () => renumber.mutate(d?.deviceId ?? null),
    });

  return (
    <SectionCard
      title={`SegAP phones and routers (${view.devices.length})`}
      actions={
        isAdmin &&
        on && (
          <Button size="xs" variant="light" color="orange" leftSection={<IconArrowsShuffle size={14} />} onClick={() => confirm(null)} loading={renumber.isPending && renumber.variables === null}>
            Renumber all now…
          </Button>
        )
      }
    >
      <DataTable
        data={view.devices}
        rowKey={(d) => d.deviceId}
        itemsName="devices"
        minWidth={820}
        initialSort={{ key: "name", dir: "asc" }}
        empty={<Text size="sm" c="dimmed" p="sm">No SegAP phones or routers yet.</Text>}
        columns={[
          {
            key: "name",
            header: "Device",
            sort: (d) => d.name.toLowerCase(),
            render: (d) => (
              <Stack gap={0}>
                <Anchor component={Link} to={`/devices/${d.deviceId}`} size="sm">
                  {d.name}
                </Anchor>
                <Text size="xs" c="dimmed">
                  {d.platform === "openwrt" ? "router" : "phone"} · {d.online ? "online" : "offline"}
                </Text>
              </Stack>
            ),
          },
          {
            key: "block",
            header: "Block",
            sort: (d) => d.block ?? "",
            render: (d) => (
              <Stack gap={0}>
                {d.block ? <Mono>{d.block}</Mono> : <Text size="sm" c="dimmed">{on ? "none yet" : "—"}</Text>}
                {on && (
                  <Text size="xs" c="dimmed">
                    {d.managesItself ? "takes new networks from it" : "older SegAP: the server moves its networks"}
                  </Text>
                )}
              </Stack>
            ),
          },
          {
            key: "networks",
            header: "Networks",
            render: (d) =>
              d.networks.length === 0 ? (
                <Text size="sm" c="dimmed">
                  none
                </Text>
              ) : (
                <Stack gap={4}>
                  {d.networks.map((n) => (
                    <NetworkLine key={n.id} n={n} />
                  ))}
                </Stack>
              ),
          },
          {
            key: "issues",
            header: "Issues",
            sort: (d) => d.networks.filter((n) => n.issues.length).length,
            render: (d) => <IssuesBadge count={d.networks.filter((n) => n.issues.length).length} />,
            filter: (d) => (d.networks.some((n) => n.issues.length) ? "with issues" : "no issues"),
          },
          ...(isAdmin && on
            ? [
                {
                  key: "actions",
                  header: "",
                  align: "right" as const,
                  render: (d: AddressPlanDevice) => (
                    <Button
                      size="compact-xs"
                      variant="subtle"
                      color="orange"
                      onClick={() => confirm(d)}
                      loading={renumber.isPending && renumber.variables === d.deviceId}
                      aria-label={`Renumber ${d.name} now`}
                    >
                      Renumber now
                    </Button>
                  ),
                },
              ]
            : []),
        ]}
      />
    </SectionCard>
  );
}

/** The whole plan: Admin → Settings shows it, and /address-plan (read-only below admin). */
export function AddressPlanPanel() {
  const { isAdmin } = useRole();
  const plan = useAddressPlan();
  const [result, setResult] = useState<{ title: string; result: RenumberResult } | null>(null);
  const onResult = (title: string, r: RenumberResult) => setResult({ title, result: r });
  return (
    <QueryView query={plan} loadingLabel="Loading the address plan…">
      {(view) => (
        <Stack gap="md">
          <PlanCard view={view} isAdmin={isAdmin} onResult={onResult} />
          {result && (
            <SectionCard
              title={result.title}
              actions={
                <Button size="xs" variant="subtle" color="gray" leftSection={<IconX size={14} />} onClick={() => setResult(null)}>
                  Close
                </Button>
              }
            >
              <RenumberResultView result={result.result} />
            </SectionCard>
          )}
          {view.issues > 0 && view.settings.enabled && (
            <Alert color="yellow" variant="light" icon={<IconInfoCircle size={18} />}>
              {view.issues} network{view.issues === 1 ? " has" : "s have"} a problem below.{" "}
              {isAdmin ? "Renumber now moves a connected device's networks into its block; an offline device moves when it connects." : ""}
            </Alert>
          )}
          {!isAdmin && <InfoAlert color="gray">You can look at the address plan; admins change it.</InfoAlert>}
          <DevicesCard view={view} isAdmin={isAdmin} onResult={onResult} />
        </Stack>
      )}
    </QueryView>
  );
}
