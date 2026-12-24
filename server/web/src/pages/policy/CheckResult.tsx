/*
 * What a check of the policy found (POST /policy/check): the problems (which stop an apply), the warnings, what
 * each SegAP device would get and whether it enforces it, and the tailnet policy file's SegAP block as it would be
 * written, with the difference from the block there now and what Tailscale said about it.
 */
import { Alert, Anchor, Badge, Box, Group, List, Stack, Text, Tooltip } from "@mantine/core";
import { IconAlertTriangle, IconCircleCheck, IconInfoCircle } from "@tabler/icons-react";
import type { AclStatus, Policy, PolicyCheckResult, PolicyDeviceShare } from "@segap/shared";
import { Link } from "react-router";
import { DataTable } from "../../components/DataTable";
import { TextDiffView } from "../../components/DiffView";
import { CopyIcon, Mono, TextBlock } from "../../components/common";
import { ENFORCEMENT_WORDS, problemPlace, unindent } from "../../lib/policy";

/** What a device said about its share, in words. */
export function reportedText(s: AclStatus | null): { text: string; color?: string } {
  if (!s) return { text: "nothing reported yet", color: "dimmed" };
  if (s.error) return { text: `not applied: ${s.error}`, color: "red" };
  if (!s.applied) return { text: "not applied", color: "orange" };
  const skipped = s.skipped.length ? `, ${s.skipped.length} skipped` : "";
  return { text: `applied ${s.rules} rule${s.rules === 1 ? "" : "s"}${s.rev ? ` (${s.rev.slice(0, 8)})` : ""}${skipped}`, color: s.skipped.length ? "orange" : undefined };
}

export function EnforcementBadge({ value }: { value: PolicyDeviceShare["enforcement"] }) {
  const w = ENFORCEMENT_WORDS[value];
  return (
    <Tooltip label={w.tip} withArrow multiline maw={320}>
      <Badge size="sm" variant="light" color={w.color} tt="none">
        {w.text}
      </Badge>
    </Tooltip>
  );
}

export function DevicesTable({ devices }: { devices: PolicyDeviceShare[] }) {
  return (
    <DataTable
      data={devices}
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
            <Anchor component={Link} to={`/devices/${d.deviceId}`} size="sm">
              {d.name}
            </Anchor>
          ),
        },
        { key: "type", header: "Type", sort: (d) => d.platform, render: (d) => <Text size="sm">{d.platform === "openwrt" ? "router" : "phone"}</Text>, filter: (d) => (d.platform === "openwrt" ? "router" : "phone") },
        {
          key: "online",
          header: "Online",
          sort: (d) => (d.online ? 0 : 1),
          render: (d) => <Text size="sm" c={d.online ? undefined : "dimmed"}>{d.online ? "online" : "offline"}</Text>,
          filter: (d) => (d.online ? "online" : "offline"),
        },
        {
          key: "enforced",
          header: "Enforced",
          sort: (d) => d.enforcement,
          render: (d) => <EnforcementBadge value={d.enforcement} />,
          filter: (d) => ENFORCEMENT_WORDS[d.enforcement].text,
        },
        {
          key: "changed",
          header: "Changes",
          sort: (d) => (d.changed ? 0 : 1),
          render: (d) => (d.changed ? <Badge size="sm" variant="light" color="blue" tt="none">gets new rules</Badge> : <Text size="sm" c="dimmed">no change</Text>),
          filter: (d) => (d.changed ? "gets new rules" : "no change"),
        },
        { key: "rules", header: "Rules", align: "right", sort: (d) => d.share?.rules.length ?? 0, render: (d) => <Text size="sm">{d.share?.rules.length ?? 0}</Text> },
        {
          key: "reported",
          header: "What it reported",
          render: (d) => {
            const r = reportedText(d.status);
            return (
              <Tooltip label={d.status?.skipped.join("\n") ?? ""} disabled={!d.status?.skipped.length} withArrow multiline maw={480} style={{ whiteSpace: "pre-line" }}>
                <Text size="sm" c={r.color}>
                  {r.text}
                </Text>
              </Tooltip>
            );
          },
        },
      ]}
    />
  );
}

/** The tailnet part of a check: the block, its diff from the one written now, and why it can't be written. */
export function TailnetPreview({ t, isAdmin }: { t: PolicyCheckResult["tailnet"]; isAdmin: boolean }) {
  if (!t.managed) {
    return (
      <Text size="sm" c="dimmed">
        The policy doesn't manage the tailnet policy file: nothing is written there. Turn on "Manage the SegAP block" under Tailnet to grant the rules' tailnet part
        there.
      </Text>
    );
  }
  return (
    <Stack gap="sm">
      {t.error && (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="Tailscale">
          {t.error}
        </Alert>
      )}
      {!t.canWrite && (
        <Alert color="yellow" variant="light" icon={<IconInfoCircle size={18} />} title="The server can't write the tailnet policy file">
          <Text size="sm">
            {t.canRead
              ? "Its Tailscale API access can read the policy file but not change it."
              : "Its Tailscale API access can't read the policy file."}{" "}
            Copy the block below into the "grants" list of the policy file (Tailscale admin console → Access controls), or give the OAuth client the Policy
            File: Write scope{isAdmin ? <> (<Anchor component={Link} to="/admin/tailscale" size="sm">Admin → Tailscale → API access</Anchor>)</> : ""}.
          </Text>
        </Alert>
      )}
      <Group gap="xs">
        <Text size="sm" fw={500}>
          The SegAP block ({t.grants.length} grant{t.grants.length === 1 ? "" : "s"})
        </Text>
        {t.block && <CopyIcon value={t.block} />}
      </Group>
      <TextBlock text={t.block || "(nothing: the policy has problems)"} maxHeight={260} />
      {t.block && (
        <Box>
          <Text size="sm" fw={500} mb={4}>
            Compared with the block in the policy file now
          </Text>
          {t.current === null ? (
            <Text size="sm" c="dimmed">
              {t.canRead ? "There is no SegAP block in the tailnet policy file yet: it is added at the top of its grants." : "Unknown: the server can't read the policy file."}
            </Text>
          ) : (
            <TextDiffView before={unindent(t.current)} after={unindent(t.block)} beforeLabel="in the policy file" afterLabel="after apply" />
          )}
        </Box>
      )}
    </Stack>
  );
}

export function CheckResultView({ result, policy, isAdmin }: { result: PolicyCheckResult; policy: Policy; isAdmin: boolean }) {
  const changed = result.devices.filter((d) => d.changed).length;
  return (
    <Stack gap="md">
      {result.problems.length > 0 ? (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title={`${result.problems.length} problem${result.problems.length === 1 ? "" : "s"}: it can't be applied like this`}>
          <List size="sm" spacing={2}>
            {result.problems.map((p, i) => (
              <List.Item key={i}>
                <Text span size="sm" fw={500}>
                  {problemPlace(p.path, policy)}
                </Text>
                : {p.message}
              </List.Item>
            ))}
          </List>
        </Alert>
      ) : (
        <Alert color="teal" variant="light" icon={<IconCircleCheck size={18} />} title="No problems">
          {changed === 0 ? "No device's rules would change." : `${changed} device${changed === 1 ? "" : "s"} would get new rules.`}
        </Alert>
      )}
      {result.warnings.length > 0 && (
        <Alert color="yellow" variant="light" icon={<IconInfoCircle size={18} />} title={`${result.warnings.length} warning${result.warnings.length === 1 ? "" : "s"}`}>
          <List size="sm" spacing={2}>
            {result.warnings.map((w, i) => (
              <List.Item key={i}>{w.message}</List.Item>
            ))}
          </List>
        </Alert>
      )}
      <Stack gap={4}>
        <Text fw={600} size="sm" tt="uppercase" c="dimmed">
          SegAP phones and routers
        </Text>
        <DevicesTable devices={result.devices} />
      </Stack>
      <Stack gap={4}>
        <Text fw={600} size="sm" tt="uppercase" c="dimmed">
          Tailnet policy file
        </Text>
        <TailnetPreview t={result.tailnet} isAdmin={isAdmin} />
      </Stack>
    </Stack>
  );
}

/** "3f2a9c01" for a share's rev. */
export function ShortRev({ rev }: { rev: string | null | undefined }) {
  return rev ? <Mono>{rev.slice(0, 8)}</Mono> : <Text span size="sm" c="dimmed">none</Text>;
}
