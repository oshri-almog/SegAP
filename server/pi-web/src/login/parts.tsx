/* Small pieces of the login and setup pages. They use nothing of the other pages, so that these two load quickly. */
import { Anchor, Center, Group, Paper, Stack, Text, Title } from "@mantine/core";
import { type ReactNode, useState } from "react";

/** SegAP's sign, drawn here: the icon library comes with the pages. */
export function Logo({ size = 26 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="var(--mantine-color-blue-6)" strokeWidth={2} strokeLinecap="round" aria-hidden>
      <path d="M12 12v.01M14.8 9.2a4 4 0 0 1 0 5.6M17.7 6.3a8 8 0 0 1 0 11.4M9.2 14.8a4 4 0 0 1 0-5.6M6.3 17.7a8 8 0 0 1 0-11.4" />
    </svg>
  );
}

export function Frame({ title, children, version }: { title: string; children: ReactNode; version?: string }) {
  return (
    <Center mih="100%" p="md" component="main">
      <Stack w="100%" maw={400} gap="md">
        <Group gap="xs" justify="center">
          <Logo />
          <Text fw={700} size="xl">
            SegAP
          </Text>
        </Group>
        <Paper withBorder radius="md" p="lg" shadow="sm">
          <Title order={1} size="h3" mb="md">
            {title}
          </Title>
          {children}
        </Paper>
        {version && (
          <Text size="xs" c="dimmed" ta="center">
            Version {version}
          </Text>
        )}
      </Stack>
    </Center>
  );
}

/** A question that opens its answer. */
export function Help({ title, children, opened = false }: { title: string; children: ReactNode; opened?: boolean }) {
  const [open, setOpen] = useState(opened);
  return (
    <Stack gap={6}>
      <Anchor component="button" type="button" size="sm" w="fit-content" py={4} aria-expanded={open} onClick={() => setOpen(!open)}>
        {title}
      </Anchor>
      {open && children}
    </Stack>
  );
}

/** What to type on the Pi. */
export function Command({ children }: { children: string }) {
  return (
    <Text component="code" size="sm" ff="monospace" px="xs" py={6} bg="var(--mantine-color-default-hover)" style={{ borderRadius: 6, wordBreak: "break-word", userSelect: "all" }}>
      {children}
    </Text>
  );
}

/** Password managers want to know whose password it is. */
export function UserName() {
  return <input type="text" name="username" autoComplete="username" value="segapduser" readOnly hidden />;
}
