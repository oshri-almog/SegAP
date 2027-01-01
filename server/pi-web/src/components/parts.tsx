/* Pieces that several pages use. */
import { Alert, Badge, Group, type MantineColor, Stack, Text, Title } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle } from "@tabler/icons-react";
import { type UseMutationResult, useMutation } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { plain } from "../lib/words";
import { useRefresh } from "../status";

export function PageTitle({ children, text }: { children: string; text?: string }) {
  return (
    <Stack gap={4}>
      <Title order={2} fz={{ base: "h3", sm: "h2" }}>
        {children}
      </Title>
      {text && (
        <Text size="sm" c="dimmed">
          {text}
        </Text>
      )}
    </Stack>
  );
}

export function StateBadge({ color, children }: { color: MantineColor; children: ReactNode }) {
  return (
    <Badge color={color} variant="light" tt="none" size="lg" fw={600} style={{ flexShrink: 0 }}>
      {children}
    </Badge>
  );
}

/** Something the Pi refused or that went wrong; [title] says what was tried. */
export function Failed({ title, error }: { title: string; error: Error | string | null | undefined }) {
  if (!error) return null;
  return (
    <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title={title} role="alert">
      <Text size="sm">{plain(typeof error === "string" ? error : error.message)}</Text>
    </Alert>
  );
}

export function Warnings({ title, texts }: { title: string; texts: readonly string[] }) {
  if (texts.length === 0) return null;
  return (
    <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title={title}>
      <Stack gap="xs">
        {texts.map((t) => (
          <Text key={t} size="sm">
            {t}
          </Text>
        ))}
      </Stack>
    </Alert>
  );
}

/** Asks before something that cuts a connection or can't be taken back. */
export function ask({ title, text, yes, danger = false, onYes }: { title: string; text: ReactNode; yes: string; danger?: boolean; onYes: () => void }): void {
  modals.openConfirmModal({
    title,
    children: typeof text === "string" ? <Text size="sm">{text}</Text> : text,
    labels: { confirm: yes, cancel: "Cancel" },
    confirmProps: danger ? { color: "red" } : {},
    onConfirm: onYes,
  });
}

/** A call that does something: afterwards the pages read the Pi again. */
export function useAction<A = void, R = unknown>(run: (args: A) => Promise<R>, onSuccess?: (r: R, args: A) => void): UseMutationResult<R, Error, A> {
  const refresh = useRefresh();
  return useMutation({ mutationFn: run, onSuccess, onSettled: () => void refresh() });
}

/** Buttons beside each other, below each other where there is no room. */
export const Actions = ({ children }: { children: ReactNode }) => (
  <Group gap="xs" wrap="wrap">
    {children}
  </Group>
);

/** A link the Pi got from somewhere else: only a web address is followed. */
export function webLink(url: string | undefined): string | null {
  try {
    const u = new URL(url ?? "");
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}
