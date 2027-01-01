import { Alert, Anchor, Button, Center, Code, Paper, PasswordInput, Stack, Text, TextInput, Title } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { type User } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
import { ApiError, api, consoleCode } from "../api/client";
import { humanize } from "../api/errors";
import { qk, useInstall, useMe, useSetupStatus } from "../api/hooks";
import { Loading } from "../components/common";
import { DEMO } from "../demo/flag";

/** Only same-site paths are followed after signing in. */
export function safeNext(next: string | null): string {
  if (!next || !next.startsWith("/") || next.startsWith("//")) return "/";
  return next;
}

export function AuthFrame({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <Center mih="100vh" p="md" bg="var(--mantine-color-default-hover)">
      <Paper withBorder shadow="sm" radius="md" p="xl" w={420} maw="100%">
        <Stack gap="lg">
          <Stack gap={4} align="center">
            <img src={`${import.meta.env.BASE_URL}favicon.svg`} width={44} height={44} alt="" />
            <Title order={3}>{title}</Title>
            {subtitle && (
              <Text c="dimmed" size="sm" ta="center">
                {subtitle}
              </Text>
            )}
          </Stack>
          {children}
        </Stack>
      </Paper>
    </Center>
  );
}

/**
 * On the local console (login and setup): who may sign in, and, while this tab has no console code (it was not
 * opened from the console's link), where that link is.
 */
export function LocalConsoleNote() {
  const code = consoleCode();
  const { consoleLink } = useInstall();
  return (
    <Stack gap={4}>
      <Text size="xs" c="dimmed" ta="center">
        Local console: admins only
      </Text>
      {!code && (
        <Text size="sm" ta="center">
          Open the link printed by <Code>{consoleLink}</Code>: it carries the console code.
        </Text>
      )}
    </Stack>
  );
}

/** `local`: the local console (App.tsx, from GET /setup/status), for admins only and with its console code. */
export function LoginPage({ local = false }: { local?: boolean }) {
  const me = useMe();
  const setup = useSetupStatus();
  const [params] = useSearchParams();
  const next = safeNext(params.get("next"));
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");

  const login = useMutation({
    mutationFn: () => api.post<{ user: User }>("/auth/login", { username: username.trim(), password }, { noAuthRedirect: true }),
    meta: { silent: true },
    onSuccess: (r) => {
      qc.setQueryData(qk.me, r.user);
      navigate(next, { replace: true });
    },
  });

  if (me.isPending) return <Loading />;
  if (me.data) return <Navigate to={next} replace />;
  if (setup.data?.needsSetup) return <Navigate to="/setup" replace />;

  // The server answers a wrong login and a disabled account alike (401 `unauthenticated`), so it doesn't tell
  // which accounts exist. Any other refusal (403 `forbidden`: not through the tailnet, a missing header; 429) is
  // shown as the server words it. The local console answers a user who is not an admin the same way, and
  // refuses a login without its console code (403 `console_code`, worded by humanize).
  let error: string | null = null;
  if (login.error) {
    const e = login.error;
    if (e instanceof ApiError && (e.code === "unauthenticated" || e.code === "invalid")) {
      error = local ? "Wrong username or password. The local console is for admins only." : "Wrong username or password.";
    } else error = humanize(e).message;
  }

  return (
    <AuthFrame title="SegAP management" subtitle={local ? "Sign in to change this server's Tailscale settings" : "Sign in to manage your phones, routers and HaLow units"}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (username && password) login.mutate();
        }}
      >
        <Stack gap="sm">
          {local && <LocalConsoleNote />}
          {DEMO && (
            <Alert color="grape" variant="light">
              This is the demo: any username and password sign you in.
            </Alert>
          )}
          {error && (
            <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />}>
              {error}
            </Alert>
          )}
          <TextInput label="Username" value={username} onChange={(e) => setUsername(e.currentTarget.value)} autoComplete="username" autoFocus required />
          <PasswordInput label="Password" value={password} onChange={(e) => setPassword(e.currentTarget.value)} autoComplete="current-password" required />
          <Button type="submit" loading={login.isPending} disabled={!username || !password} fullWidth mt="xs">
            Sign in
          </Button>
          <Text size="xs" c="dimmed" ta="center">
            Forgot your password, or was your account disabled? An admin can reset or re-enable it under Admin → Users.
          </Text>
          {setup.isError && (
            <Text size="xs" c="red" ta="center">
              Can't reach the server. <Anchor component={Link} to="/login" size="xs" onClick={() => void setup.refetch()}>Retry</Anchor>
            </Text>
          )}
        </Stack>
      </form>
    </AuthFrame>
  );
}
