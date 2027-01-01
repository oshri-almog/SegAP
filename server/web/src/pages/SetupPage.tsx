import { Alert, Button, Code, PasswordInput, Stack, Text, TextInput } from "@mantine/core";
import { setupBodySchema, type User } from "@segap/shared";
import { IconAlertTriangle } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Navigate, useNavigate } from "react-router";
import { api } from "../api/client";
import { humanize } from "../api/errors";
import { qk, useInstall, useMe, useSetupStatus, type SetupStatus } from "../api/hooks";
import { ErrorAlert, Loading } from "../components/common";
import { AuthFrame, LocalConsoleNote } from "./LoginPage";

/** First start: the setup token from the server's log creates the first admin (also on the local console, with its code). */
export function SetupPage({ local = false }: { local?: boolean }) {
  const status = useSetupStatus();
  const me = useMe();
  const install = useInstall();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [token, setToken] = useState("");
  const [username, setUsername] = useState("admin");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [touched, setTouched] = useState(false);

  const body = { token: token.trim(), username: username.trim(), displayName: displayName.trim() || username.trim(), password };
  const parsed = setupBodySchema.safeParse(body);
  const fieldError = (field: string) => {
    if (!touched || parsed.success) return undefined;
    const issue = parsed.error.issues.find((i) => i.path[0] === field);
    return issue?.message;
  };

  const setup = useMutation({
    mutationFn: () => api.post<{ user: User }>("/setup", body, { noAuthRedirect: true }),
    meta: { silent: true },
    onSuccess: (r) => {
      qc.setQueryData(qk.me, r.user);
      // keeps `console`: the local console stays the local console
      qc.setQueryData<SetupStatus>(qk.setup, (old) => ({ ...old, needsSetup: false }));
      navigate("/", { replace: true });
    },
  });

  if (status.isPending || me.isPending) return <Loading />;
  if (status.isError) {
    return (
      <AuthFrame title="SegAP management">
        <ErrorAlert error={status.error} onRetry={() => void status.refetch()} />
      </AuthFrame>
    );
  }
  if (!status.data.needsSetup) return <Navigate to={me.data ? "/" : "/login"} replace />;

  return (
    <AuthFrame title="Set up the server" subtitle="Create the first admin account">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setTouched(true);
          if (parsed.success && password === repeat) setup.mutate();
        }}
      >
        <Stack gap="sm">
          {local && <LocalConsoleNote />}
          <Text size="sm" c="dimmed">
            The server printed a one-time <b>setup token</b> to its log when it started without users. Find it with{" "}
            <Code>{install.serverLog}</Code>.
            {install.kind === "deb" && (
              <>
                {" "}
                Or run <Code>sudo segap-mgmt first-admin</Code> on {install.host} instead of this page.
              </>
            )}
          </Text>
          {setup.error && (
            <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title={humanize(setup.error).title}>
              {humanize(setup.error).message}
            </Alert>
          )}
          <TextInput label="Setup token" value={token} onChange={(e) => setToken(e.currentTarget.value)} required autoFocus error={fieldError("token")} ff="monospace" />
          <TextInput
            label="Username"
            description="Letters, digits, . _ -"
            value={username}
            onChange={(e) => setUsername(e.currentTarget.value)}
            autoComplete="username"
            required
            error={fieldError("username")}
          />
          <TextInput label="Display name" placeholder={username} value={displayName} onChange={(e) => setDisplayName(e.currentTarget.value)} error={fieldError("displayName")} />
          <PasswordInput
            label="Password"
            description="At least 10 characters"
            value={password}
            onChange={(e) => setPassword(e.currentTarget.value)}
            autoComplete="new-password"
            required
            error={fieldError("password")}
          />
          <PasswordInput
            label="Repeat password"
            value={repeat}
            onChange={(e) => setRepeat(e.currentTarget.value)}
            autoComplete="new-password"
            required
            error={touched && repeat !== password ? "Doesn't match" : undefined}
          />
          <Button type="submit" loading={setup.isPending} fullWidth mt="xs">
            Create admin and sign in
          </Button>
        </Stack>
      </form>
    </AuthFrame>
  );
}
