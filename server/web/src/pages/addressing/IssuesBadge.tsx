/* A count of networks with a problem in the address plan (the device's page loads it without the plan's panel). */
import { Badge, Tooltip } from "@mantine/core";
import { IconAlertTriangle, IconCircleCheck } from "@tabler/icons-react";
import type { ReactNode } from "react";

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
