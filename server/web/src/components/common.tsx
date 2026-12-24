/* Small building blocks shared by the pages. */
import {
  ActionIcon,
  Alert,
  Anchor,
  Badge,
  Box,
  Center,
  Code,
  CopyButton,
  Group,
  Loader,
  Paper,
  ScrollArea,
  SimpleGrid,
  Stack,
  Text,
  ThemeIcon,
  Title,
  Tooltip,
  type MantineColor,
} from "@mantine/core";
import { IconAlertTriangle, IconCheck, IconCopy, IconInfoCircle, IconRefresh } from "@tabler/icons-react";
import type { UseQueryResult } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { humanize } from "../api/errors";
import { DASH, formatDateTime, formatRelative } from "../lib/format";
import { type LinkValues, isNoReply, linkLabel, linkQuality, qualityColor } from "../lib/linkQuality";

/** Re-renders every `ms` (relative times stay fresh). */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(t);
  }, [ms]);
  return now;
}

export function RelativeTime({ value, prefix }: { value: string | number | null | undefined; prefix?: string }) {
  const now = useNow();
  if (value === null || value === undefined || value === "") return <Text span c="dimmed">{DASH}</Text>;
  return (
    <Tooltip label={formatDateTime(value)} withArrow openDelay={300}>
      <Text span inherit>
        {prefix}
        {formatRelative(value, now)}
      </Text>
    </Tooltip>
  );
}

export function PageHeader({
  title,
  subtitle,
  actions,
  badges,
  back,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  badges?: ReactNode;
  back?: { to: string; label: string };
}) {
  return (
    <Stack gap={4} mb="md">
      {back && (
        <Anchor component={Link} to={back.to} size="sm" c="dimmed">
          ← {back.label}
        </Anchor>
      )}
      <Group justify="space-between" align="flex-start" wrap="wrap" gap="sm">
        <Stack gap={2}>
          <Group gap="sm" align="center">
            <Title order={2} fz={{ base: "h3", sm: "h2" }}>
              {title}
            </Title>
            {badges}
          </Group>
          {subtitle && (
            <Text c="dimmed" size="sm">
              {subtitle}
            </Text>
          )}
        </Stack>
        {actions && <Group gap="xs">{actions}</Group>}
      </Group>
    </Stack>
  );
}

export function SectionCard({ title, actions, children, p = "md" }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; p?: string }) {
  return (
    <Paper withBorder radius="md" p={p}>
      {(title || actions) && (
        <Group justify="space-between" mb="sm" wrap="nowrap" gap="xs">
          {typeof title === "string" ? (
            <Text fw={600} size="sm" tt="uppercase" c="dimmed" style={{ letterSpacing: 0.4 }}>
              {title}
            </Text>
          ) : (
            title
          )}
          {actions && <Group gap={6}>{actions}</Group>}
        </Group>
      )}
      {children}
    </Paper>
  );
}

export function Empty({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <Center py="xl" px="md">
      <Stack align="center" gap="xs" maw={520}>
        {icon && (
          <ThemeIcon variant="light" size={48} radius="xl" color="gray">
            {icon}
          </ThemeIcon>
        )}
        <Text fw={600} ta="center">
          {title}
        </Text>
        {children && (
          <Text c="dimmed" size="sm" ta="center">
            {children}
          </Text>
        )}
        {action}
      </Stack>
    </Center>
  );
}

export function Loading({ label }: { label?: string }) {
  return (
    <Center py="xl">
      <Group gap="sm">
        <Loader size="sm" />
        {label && <Text c="dimmed" size="sm">{label}</Text>}
      </Group>
    </Center>
  );
}

export function ErrorAlert({ error, onRetry, title }: { error: unknown; onRetry?: () => void; title?: string }) {
  const h = humanize(error);
  return (
    <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title={title ?? h.title}>
      <Stack gap={6}>
        <Text size="sm">{h.message}</Text>
        {h.problems.length > 0 && (
          <Box component="ul" m={0} pl="md">
            {h.problems.map((p, i) => (
              <li key={i}>
                <Text size="sm">{p}</Text>
              </li>
            ))}
          </Box>
        )}
        {onRetry && (
          <Anchor component="button" size="sm" onClick={onRetry}>
            <Group gap={4}>
              <IconRefresh size={14} /> Try again
            </Group>
          </Anchor>
        )}
      </Stack>
    </Alert>
  );
}

/** Renders a query's data, or its loading or error state. */
export function QueryView<T>({ query, children, loadingLabel }: { query: UseQueryResult<T>; children: (data: T) => ReactNode; loadingLabel?: string }) {
  if (query.isPending) return <Loading label={loadingLabel} />;
  if (query.isError) return <ErrorAlert error={query.error} onRetry={() => void query.refetch()} />;
  return <>{children(query.data)}</>;
}

export type KVItem = [label: ReactNode, value: ReactNode] | false | null | undefined;

/** A compact list of label/value pairs; falsy entries are skipped. */
export function KeyValue({ items, cols = 1, labelWidth = 130 }: { items: KVItem[]; cols?: number; labelWidth?: number }) {
  const rows = items.filter((x): x is [ReactNode, ReactNode] => !!x);
  return (
    <SimpleGrid cols={{ base: 1, sm: cols }} spacing="xs" verticalSpacing={6}>
      {rows.map(([label, value], i) => (
        <Group key={i} gap="xs" wrap="nowrap" align="flex-start">
          <Text size="sm" c="dimmed" w={labelWidth} style={{ flexShrink: 0 }}>
            {label}
          </Text>
          <Box style={{ minWidth: 0, flex: 1 }}>
            {typeof value === "string" || typeof value === "number" ? (
              <Text size="sm" style={{ wordBreak: "break-word" }}>
                {value === "" ? DASH : value}
              </Text>
            ) : (
              value ?? <Text size="sm" c="dimmed">{DASH}</Text>
            )}
          </Box>
        </Group>
      ))}
    </SimpleGrid>
  );
}

export function OnlineBadge({ online, lastSeenAt, size = "sm" }: { online: boolean; lastSeenAt?: string | null; size?: string }) {
  const now = useNow();
  if (online) {
    return (
      <Badge color="teal" variant="light" size={size} leftSection={<Dot color="teal" />}>
        online
      </Badge>
    );
  }
  return (
    <Tooltip label={lastSeenAt ? `Last seen ${formatDateTime(lastSeenAt)}` : "Never seen"} withArrow>
      <Badge color="gray" variant="light" size={size} leftSection={<Dot color="gray" />}>
        offline{lastSeenAt ? ` · ${formatRelative(lastSeenAt, now)}` : ""}
      </Badge>
    </Tooltip>
  );
}

export function Dot({ color }: { color: MantineColor }) {
  return (
    <Box
      component="span"
      style={{ display: "inline-block", width: 7, height: 7, borderRadius: 7, background: `var(--mantine-color-${color}-6)` }}
    />
  );
}

const ENGINE_COLORS: Record<string, MantineColor> = {
  RUNNING: "teal",
  STARTING: "blue",
  STOPPED: "gray",
  FAILED: "red",
  UNKNOWN: "gray",
};

export function EngineBadge({ state, size = "sm" }: { state: string | null | undefined; size?: string }) {
  if (!state) return <Text size="sm" c="dimmed">{DASH}</Text>;
  return (
    <Badge color={ENGINE_COLORS[state] ?? "gray"} variant={state === "RUNNING" ? "filled" : "light"} size={size}>
      {state.toLowerCase()}
    </Badge>
  );
}

/** "-61/-58 dBm · 12 ms" coloured by link quality. */
export function LinkText({ link, empty = DASH }: { link: LinkValues | null | undefined; empty?: string }) {
  if (!link) return <Text size="sm" c="dimmed">{empty}</Text>;
  const label = linkLabel(link);
  if (!label) return <Text size="sm" c="dimmed">{empty}</Text>;
  const q = linkQuality(link);
  return (
    <Tooltip
      withArrow
      multiline
      w={260}
      label={`Signal remote/AP (as the unit hears its AP / as the AP hears the unit), ping RTT and loss. Quality: ${q}.`}
    >
      <Badge
        variant="light"
        color={qualityColor(q)}
        size="md"
        radius="sm"
        style={{ textTransform: "none", fontWeight: 500, borderStyle: isNoReply(link.loss) ? "dashed" : undefined }}
      >
        {label}
      </Badge>
    </Tooltip>
  );
}

/** A dBm value coloured by signal quality. */
export function SignalText({ rssi }: { rssi: number | null | undefined }) {
  if (rssi === null || rssi === undefined) return <Text size="sm" c="dimmed">{DASH}</Text>;
  const q = linkQuality({ apRssi: rssi });
  return (
    <Text size="sm" c={q === "unknown" ? undefined : `${qualityColor(q)}.7`} fw={500}>
      {Math.round(rssi)} dBm
    </Text>
  );
}

export function Mono({ children, size = "sm" }: { children: ReactNode; size?: string }) {
  return (
    <Text span ff="monospace" size={size}>
      {children}
    </Text>
  );
}

export function CopyIcon({ value }: { value: string }) {
  return (
    <CopyButton value={value} timeout={1500}>
      {({ copied, copy }) => (
        <Tooltip label={copied ? "Copied" : "Copy"} withArrow>
          <ActionIcon size="sm" variant="subtle" color={copied ? "teal" : "gray"} onClick={copy} aria-label="Copy">
            {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
          </ActionIcon>
        </Tooltip>
      )}
    </CopyButton>
  );
}

export function JsonBlock({ value, maxHeight = 480 }: { value: unknown; maxHeight?: number }) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return (
    <ScrollArea.Autosize mah={maxHeight} type="auto">
      <Code block style={{ whiteSpace: "pre", fontSize: 12 }}>
        {text}
      </Code>
    </ScrollArea.Autosize>
  );
}

export function TextBlock({ text, maxHeight = 520 }: { text: string; maxHeight?: number }) {
  return (
    <ScrollArea.Autosize mah={maxHeight} type="auto">
      <Code block style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: 12 }}>
        {text || "(empty)"}
      </Code>
    </ScrollArea.Autosize>
  );
}

export function Hint({ children }: { children: ReactNode }) {
  return (
    <Text size="xs" c="dimmed">
      {children}
    </Text>
  );
}

export function InfoAlert({ title, children, color = "blue" }: { title?: string; children: ReactNode; color?: MantineColor }) {
  return (
    <Alert variant="light" color={color} icon={<IconInfoCircle size={18} />} title={title}>
      {children}
    </Alert>
  );
}

/** Starts a download of `text` as a file. */
export function downloadText(filename: string, text: string, type = "text/plain"): void {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
