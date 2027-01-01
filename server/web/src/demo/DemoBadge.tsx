/* The demo's mark in the header: what this is, and a link to the project. Rendered only in the demo build. */
import { ActionIcon, Anchor, Badge, Group, Popover, Stack, Text, Tooltip } from "@mantine/core";
import { IconBrandGithub, IconFlask } from "@tabler/icons-react";
import { DEMO_P4_URL, DEMO_PI_URL, DEMO_REPO_URL } from "./flag";

export function DemoBadge() {
  return (
    <Group gap={4} wrap="nowrap">
      <DemoInfo />
      <Tooltip label="SegAP on GitHub" withArrow>
        <ActionIcon component="a" href={DEMO_REPO_URL} target="_blank" rel="noopener noreferrer" variant="subtle" color="gray" size="md" aria-label="SegAP on GitHub">
          <IconBrandGithub size={18} />
        </ActionIcon>
      </Tooltip>
    </Group>
  );
}

function DemoInfo() {
  return (
    <Popover width={300} position="bottom-start" withArrow shadow="md">
      <Popover.Target>
        <Badge
          component="button"
          type="button"
          color="grape"
          variant="light"
          leftSection={<IconFlask size={12} />}
          style={{ cursor: "pointer", textTransform: "none" }}
          aria-label="About this demo"
        >
          <Text span inherit visibleFrom="md">
            Demo — fictional data, changes stay in this browser
          </Text>
          <Text span inherit hiddenFrom="md">
            Demo
          </Text>
        </Badge>
      </Popover.Target>
      <Popover.Dropdown>
        <Stack gap={6}>
          <Text size="sm" fw={600}>
            SegAP management server — live demo
          </Text>
          <Text size="sm">
            The real web UI with a simulated server inside this page. The phones, HaLow units, people and places are made up, and
            they move a little every few seconds.
          </Text>
          <Text size="sm" c="dimmed">
            Nothing you do here is sent anywhere: changes stay in this browser until you reload the page. Restarts, firmware and a
            few other actions are not available.
          </Text>
          <Anchor href={DEMO_P4_URL} size="sm">
            Live demo of the ESP32-P4 setup page
          </Anchor>
          <Anchor href={DEMO_PI_URL} size="sm">
            Live demo of the Raspberry Pi page
          </Anchor>
          <Anchor href={DEMO_REPO_URL} target="_blank" rel="noopener noreferrer" size="sm">
            <IconBrandGithub size={14} style={{ verticalAlign: "-2px", marginRight: 4 }} />
            Source and documentation on GitHub
          </Anchor>
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}
