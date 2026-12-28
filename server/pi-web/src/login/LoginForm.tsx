/* The password field of the login page, and of the dialog when the session ended while somebody works. */
import { Alert, Button, PasswordInput, Stack, Text } from "@mantine/core";
import { type FormEvent, useEffect, useState } from "react";
import { type ErrorInfo, PiError, errorText, post } from "../api";
import { Command, Help, UserName } from "./parts";

const clock = (s: number) => (s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`);

/** What to say about a refused password. While there is a wait, the button counts it down. */
function refused(message: string, { code, triesLeft, waitS }: ErrorInfo): string {
  if (code === "wait") return "Too many wrong passwords.";
  if (code !== "wrong_password") return message;
  if (waitS) return "Wrong password.";
  return triesLeft === 1 ? "Wrong password. After one more there is a short wait." : "Wrong password.";
}

export function LoginForm({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wait, setWait] = useState(0);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || wait > 0 || password === "") return;
    setBusy(true);
    setError(null);
    try {
      // the check is slow on purpose, and one runs at a time
      await post("/api/login", { password }, 60_000);
      onDone();
    } catch (err) {
      setError(refused(errorText(err), err instanceof PiError ? err.info : {}));
      setWait(err instanceof PiError ? (err.info.waitS ?? 0) : 0);
      if (err instanceof PiError && err.info.code === "no_password") onDone(); // the first visit after all
    }
    setPassword("");
    setBusy(false);
  };

  return (
    <form onSubmit={(e) => void submit(e)}>
      <Stack gap="md">
        <UserName />
        <PasswordInput
          label="Password"
          value={password}
          onChange={(e) => setPassword(e.currentTarget.value)}
          autoComplete="current-password"
          size="md"
          data-autofocus
          autoFocus
          visibilityToggleButtonProps={{ "aria-label": "Show the password" }}
        />
        {error && (
          <Alert color="red" variant="light" role="alert">
            {error}
          </Alert>
        )}
        <Button type="submit" size="md" loading={busy} disabled={wait > 0 || password === ""}>
          {wait > 0 ? `Wait ${clock(wait)}` : "Log in"}
        </Button>
        <Help title="Password lost?">
          <Text size="sm">On the Pi itself, or over SSH, this sets a new one:</Text>
          <Command>sudo segapd passwd</Command>
        </Help>
      </Stack>
    </form>
  );
}
