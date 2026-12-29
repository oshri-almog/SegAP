/* The first visit: the one-time code of the installer, and the password for this page. */
import { Alert, Button, PasswordInput, Stack, Text, TextInput } from "@mantine/core";
import { type FormEvent, useState } from "react";
import { PiError, errorText, post } from "../api";
import { MIN, passwordProblem } from "../lib/password";
import { Command, Frame, Help, UserName } from "./parts";

export function SetupPage({ version, onDone }: { version: string; onDone: () => void }) {
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const problem = passwordProblem(password, again);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    setError(null);
    if (busy || problem || code.trim() === "") return;
    setBusy(true);
    try {
      await post("/api/setup", { code: code.trim(), password }, 60_000);
      onDone();
    } catch (err) {
      const left = err instanceof PiError ? err.info.triesLeft : undefined;
      setError(`${errorText(err)}${left ? ` ${left === 1 ? "1 try" : `${left} tries`} left with this code.` : ""}`);
      if (err instanceof PiError && err.info.code === "already_set") onDone(); // somebody set one meanwhile: log in
    }
    setBusy(false);
  };

  return (
    <Frame title="Welcome" version={version}>
      <form onSubmit={(e) => void submit(e)}>
        <Stack gap="md">
          <Text size="sm">This is the page for setting up SegAP on your Raspberry Pi. First choose a password for it.</Text>
          <TextInput
            label="Setup code"
            description="The installer showed it when it was done."
            value={code}
            onChange={(e) => setCode(e.currentTarget.value)}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            size="md"
            styles={{ input: { fontFamily: "var(--mantine-font-family-monospace)" } }}
            autoFocus
            error={tried && code.trim() === "" ? "Enter the code." : undefined}
          />
          <Help title="No code, or it doesn't work?">
            <Text size="sm">A code works once, for 30 minutes. This shows a new one, on the Pi itself or over SSH:</Text>
            <Command>sudo segapd webui setup-code</Command>
          </Help>
          <UserName />
          <PasswordInput
            label="New password"
            description={`At least ${MIN} characters. The same password also opens SegAP over the USB cable.`}
            value={password}
            onChange={(e) => setPassword(e.currentTarget.value)}
            autoComplete="new-password"
            size="md"
            visibilityToggleButtonProps={{ "aria-label": "Show the password" }}
          />
          <PasswordInput
            label="The password again"
            value={again}
            onChange={(e) => setAgain(e.currentTarget.value)}
            autoComplete="new-password"
            size="md"
            error={tried && problem ? problem : undefined}
            visibilityToggleButtonProps={{ "aria-label": "Show the repeated password" }}
          />
          {error && (
            <Alert color="red" variant="light" role="alert">
              {error}
            </Alert>
          )}
          <Button type="submit" size="md" loading={busy}>
            Set the password
          </Button>
        </Stack>
      </form>
    </Frame>
  );
}
