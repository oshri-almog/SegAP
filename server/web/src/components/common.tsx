/*
 * Small building blocks shared by the pages: those of ./basics, and the ones that need the router or the server's
 * errors.
 */
import { Alert, Anchor, Box, Group, Stack, Text, Title } from "@mantine/core";
import { IconAlertTriangle, IconRefresh } from "@tabler/icons-react";
import type { UseQueryResult } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Link } from "react-router";
import { humanize } from "../api/errors";
import { Loading } from "./basics";

export * from "./basics";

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
