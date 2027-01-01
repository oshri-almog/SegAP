/*
 * One device's place in the address plan, in a line: its block and its networks' issues (the device's page), or
 * the block its new networks come from (the Networks editor). Nothing while the plan is off and the configuration
 * names no block.
 */
import { Anchor, Group, Stack, Text } from "@mantine/core";
import { IconTopologyRing3 } from "@tabler/icons-react";
import { Link } from "react-router";
import { useAddressPlan } from "../../api/hooks";
import { Mono } from "../../components/common";
import { addressingBlock, nextFreeSubnet } from "../../lib/addressPlan";
import type { PhoneConfig } from "../../lib/phoneConfig";
import { IssuesBadge } from "./IssuesBadge";

export function AddressPlanLine({ deviceId, config, editor = false }: { deviceId: string; config?: PhoneConfig | null; editor?: boolean }) {
  const plan = useAddressPlan();
  const view = plan.data;
  const dev = view?.devices.find((d) => d.deviceId === deviceId) ?? null;
  const fromConfig = config ? addressingBlock(config) : null;
  const on = !!view?.settings.enabled;
  if (!on && !fromConfig) return null;
  const block = fromConfig ?? dev?.block ?? null;
  const issues = [...(dev?.networks ?? []).flatMap((n) => n.issues), ...(dev?.issues ?? [])];
  const bad = (dev?.networks ?? []).filter((n) => n.issues.length).length + (dev?.issues?.length ?? 0);
  const next = editor && config && fromConfig ? nextFreeSubnet(config, fromConfig) : null;
  return (
    <Stack gap={2}>
      <Group gap={6} wrap="wrap">
        <IconTopologyRing3 size={16} color="var(--mantine-color-dimmed)" />
        <Text size="sm" c="dimmed">
          Address plan:
        </Text>
        {block ? <Mono>{block}</Mono> : <Text size="sm">no block yet (given when it connects)</Text>}
        {on && <IssuesBadge count={bad} tip={issues.join("\n")} />}
        <Anchor component={Link} to="/address-plan" size="sm">
          Open the address plan
        </Anchor>
      </Group>
      {editor && fromConfig && (
        <Text size="xs" c="dimmed">
          {next
            ? `A new network takes the next free /24 of the block: ${next}.`
            : "The block is full: a new network takes the app's own subnets, outside the block."}
        </Text>
      )}
      {editor && !fromConfig && block && (
        <Text size="xs" c="dimmed">
          This device's SegAP doesn't number its networks from the block itself: the server moves a network that is outside it when the device
          connects, or with Renumber now.
        </Text>
      )}
      {editor &&
        issues.map((i) => (
          <Text key={i} size="xs" c="red">
            {i}
          </Text>
        ))}
    </Stack>
  );
}
