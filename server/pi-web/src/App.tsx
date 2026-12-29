/*
 * SegAP's web page on a Raspberry Pi. This part is what the login page needs, and is loaded first; the pages come with
 * Shell.tsx once somebody is logged in. When the session ends while somebody works, the pages stay as they are under
 * the login, with the unsaved changes.
 */
import { Center, Loader, MantineProvider, Stack, Text } from "@mantine/core";
import { Suspense, lazy, useCallback, useEffect, useState } from "react";
import { type Session, errorText, getSession, isLost, loggedIn, onLoggedOut } from "./api";
import { LoginForm } from "./login/LoginForm";
import { Frame } from "./login/parts";
import { SetupPage } from "./login/SetupPage";
import { Reloadable } from "./Reloadable";
import { theme } from "./theme";

const Shell = lazy(() => import("./Shell"));

const Wait = () => (
  <Center mih="60vh">
    <Loader aria-label="Loading" />
  </Center>
);

const RETRY_MS = 5000;

function Gate() {
  const [session, setSession] = useState<Session | null>(null);
  /** Why the page can't start: null, no answer (""), or what the Pi says. */
  const [lost, setLost] = useState<string | null>(null);
  // somebody was logged in since the page was loaded: the pages stay
  const [entered, setEntered] = useState(false);

  const look = useCallback(async () => {
    try {
      const s = await getSession();
      if (s.state === "ok") {
        loggedIn();
        setEntered(true);
      }
      setSession(s);
      setLost(null);
    } catch (e) {
      setLost(isLost(e) ? "" : errorText(e));
    }
  }, []);
  useEffect(() => {
    void look();
  }, [look]);
  useEffect(() => onLoggedOut(() => void look()), [look]);
  useEffect(() => {
    if (lost === null) return;
    const t = setInterval(() => void look(), RETRY_MS);
    return () => clearInterval(t);
  }, [lost, look]);

  if (!session) {
    if (lost === null) return <Wait />;
    return (
      <Frame title={lost ? "Not ready" : "No connection"}>
        <Stack gap="sm" role="status">
          <Text size="sm">{lost || "The Pi does not answer. Check that it is switched on and that you are in the same network."}</Text>
          <Text size="sm" c="dimmed">
            This page tries again by itself.
          </Text>
        </Stack>
      </Frame>
    );
  }
  if (session.state === "setup") return <SetupPage version={session.version} onDone={look} />;
  if (session.state === "login" && !entered) {
    return (
      <Frame title="Log in" version={session.version}>
        <LoginForm onDone={look} />
      </Frame>
    );
  }
  return (
    <Reloadable>
      <Suspense fallback={<Wait />}>
        <Shell session={session} onLogin={look} onLogout={() => window.location.reload()} />
      </Suspense>
    </Reloadable>
  );
}

export function App() {
  return (
    <MantineProvider theme={theme} defaultColorScheme="auto">
      <Gate />
    </MantineProvider>
  );
}
