/*
 * The server's plan of a mesh (MeshPlan: the saved one with the mesh, or POST /meshes/:id/plan for a draft): each
 * unit's role, gateway number, router address and DHCP pool, the settings that change on it, and the problems
 * (nothing is applied while there is one) and warnings.
 */
import { Alert, Anchor, Badge, Group, Stack, Text, Tooltip } from "@mantine/core";
import { IconAlertTriangle, IconCircleCheck } from "@tabler/icons-react";
import type { MeshPlan, MeshPlanUnit } from "@segap/shared";
import { Link } from "react-router";
import { DataTable } from "../../../components/DataTable";
import { Mono } from "../../../components/common";
import { FULL_BADGE, ProblemList } from "../parts";

export function MeshPlanView({ plan }: { plan: MeshPlan }) {
  const changing = plan.units.filter((u) => u.changes.length > 0).length;
  return (
    <Stack gap="sm">
      {plan.problems.length > 0 ? (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title="The mesh can't be applied like this">
          <ProblemList items={plan.problems} />
        </Alert>
      ) : (
        <Alert color="teal" variant="light" icon={<IconCircleCheck size={18} />} title="The plan works">
          <Text size="sm">
            {changing === 0 ? "Every member already has these settings: Apply changes nothing." : `${changing} unit${changing === 1 ? "" : "s"} change; the others keep what they have.`}
          </Text>
        </Alert>
      )}
      {plan.warnings.length > 0 && (
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="Warnings">
          <ProblemList items={plan.warnings} color="orange" />
        </Alert>
      )}
      <DataTable<MeshPlanUnit>
        data={plan.units}
        rowKey={(u) => u.nodeId}
        itemsName="units"
        minWidth={900}
        initialSort={{ key: "role", dir: "asc" }}
        empty={<Text size="sm" c="dimmed" p="sm">No members yet.</Text>}
        columns={[
          { key: "name", header: "Unit", sort: (u) => u.name.toLowerCase(), render: (u) => <Anchor component={Link} to={`/nodes/${u.nodeId}`} size="sm">{u.name}</Anchor> },
          {
            key: "role",
            header: "Role",
            sort: (u) => (u.role === "gateway" ? `0${u.gw ?? 9}` : "1"),
            render: (u) => (
              <Badge size="sm" variant="light" color={u.role === "gateway" ? "blue" : "gray"} tt="none" styles={FULL_BADGE}>
                {u.role === "gateway" ? `gateway ${u.gw ?? "?"}` : "point"}
              </Badge>
            ),
          },
          { key: "ip", header: "Router address", render: (u) => (u.ip ? <Mono>{u.ip}</Mono> : <Text size="sm" c="dimmed">—</Text>) },
          { key: "pool", header: "DHCP pool", render: (u) => (u.pool ? <Mono>{u.pool[0]} – {u.pool[1]}</Mono> : <Text size="sm" c="dimmed">—</Text>) },
          {
            key: "changes",
            header: "Changes",
            sort: (u) => u.changes.length,
            render: (u) =>
              u.changes.length === 0 ? (
                <Text size="sm" c="dimmed">
                  unchanged
                </Text>
              ) : (
                <Tooltip label={u.changes.join("\n")} multiline maw={360} withArrow style={{ whiteSpace: "pre-line" }}>
                  <Group gap={4}>
                    {u.changes.slice(0, 4).map((p) => (
                      <Badge key={p} size="xs" variant="light" color="gray" ff="monospace" tt="none">
                        {p}
                      </Badge>
                    ))}
                    {u.changes.length > 4 && (
                      <Text size="xs" c="dimmed">
                        +{u.changes.length - 4}
                      </Text>
                    )}
                  </Group>
                </Tooltip>
              ),
          },
          {
            key: "problems",
            header: "Problems",
            render: (u) =>
              u.problems.length || u.warnings.length ? (
                <Stack gap={2}>
                  <ProblemList items={u.problems} />
                  <ProblemList items={u.warnings} color="orange" />
                </Stack>
              ) : (
                <Text size="sm" c="dimmed">—</Text>
              ),
          },
        ]}
      />
    </Stack>
  );
}
