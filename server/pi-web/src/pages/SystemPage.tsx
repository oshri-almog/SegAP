/* System: the version and updates, the password of this page, its certificate. */
import { Badge, Button, Group, PasswordInput, Stack, Text } from "@mantine/core";
import { IconDownload, IconRefresh } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { InfoAlert, KeyValue, Loading, Mono, SectionCard, TextBlock } from "@web/components/basics";
import { formatDate } from "@web/lib/format";
import { PiError, isLost, post, rpc } from "../api";
import { Failed, PageTitle, ask, useAction } from "../components/parts";
import { MIN, passwordProblem } from "../lib/password";
import { newer } from "../lib/versions";
import { plain } from "../lib/words";
import { Command, UserName } from "../login/parts";
import { useSession } from "../session";
import { ANSWER_MS, usePending } from "../status";
import type { Releases, UpgradeStatus } from "../types";

function Upgrade() {
  const { session } = useSession();
  const pending = usePending();
  // from the click until the Pi says how it ended: it is gone for a while, and its web page with it
  const [going, setGoing] = useState<string | null>(null);
  const status = useQuery({
    queryKey: ["upgrade"],
    queryFn: () => rpc<UpgradeStatus>("upgrade_status", {}, ANSWER_MS),
    refetchInterval: (q) => (going || q.state.data?.running ? 3000 : false),
    retry: false,
  });
  const look = useMutation({ mutationFn: () => rpc<Releases>("upgrade_releases", {}, 40_000) });
  // the state from before the Pi took the request may tell of an earlier try
  const [asked, setAsked] = useState(0);
  const start = useAction((version: string) => rpc("upgrade_release", { version }, 30_000), () => setAsked(Date.now()));
  const s = status.data;
  const running = s?.running === true;
  useEffect(() => {
    if (running) setGoing((g) => g ?? s?.fetch?.version ?? "");
  }, [running]);
  const done = going !== null && s !== undefined && !running && !start.isPending && status.dataUpdatedAt > asked && !status.error && (s.result?.to === going || (s.fetch?.phase === "failed" && s.fetch.version === going));
  const ok = done && s.result?.ok === true;
  const current = s?.current ?? session.version;

  const install = (version: string) =>
    ask({
      title: `Install SegAP ${version}?`,
      text: "The Wi-Fi is off while SegAP is replaced, and all devices are disconnected for one or two minutes. This page does not answer meanwhile. If the new version does not start, the present one comes back by itself. Don't switch the Pi off.",
      yes: "Install",
      onYes: () => {
        look.reset();
        setGoing(version);
        start.mutate(version, { onError: () => setGoing(null) });
      },
    });

  return (
    <SectionCard title="Version and updates">
      <Stack gap="md">
        <KeyValue items={[["Installed", `SegAP ${current}`]]} />
        {going !== null && !done && (
          <InfoAlert title={`Updating to ${going}`}>
            <Text size="sm" role="status">
              {isLost(status.error)
                ? "SegAP is being replaced. The Wi-Fi is off and the Pi's page does not answer; this page waits for it."
                : s?.fetch?.phase === "fetching"
                  ? "Downloading and checking the new version. The Wi-Fi is still on."
                  : "Installing. The Wi-Fi goes off for one or two minutes."}
            </Text>
          </InfoAlert>
        )}
        {done &&
          (ok ? (
            <InfoAlert color="teal" title={`SegAP ${going} is installed`}>
              <Stack gap="sm" align="flex-start">
                <Text size="sm">Load this page again to use the new version of it.</Text>
                <Button onClick={() => window.location.reload()}>Load the page again</Button>
              </Stack>
            </InfoAlert>
          ) : (
            <Failed title="The update failed" error={s.result?.message || s.fetch?.message || "The version from before is still in use"} />
          ))}
        {going === null && s?.result && s.result.ok === false && <Failed title={`The last update${s.result.to ? ` to ${s.result.to}` : ""} failed`} error={s.result.message ?? "unknown reason"} />}
        {going === null && !s?.result && s?.fetch?.phase === "failed" && <Failed title={`The last update to ${s.fetch.version} failed`} error={s.fetch.message ?? "unknown reason"} />}
        {(running || (done && !ok)) && (s?.log?.length ?? 0) > 0 && <TextBlock text={s!.log!.join("\n")} maxHeight={160} />}
        <Failed title="The update did not start" error={start.error} />
        <Failed title="Can't look for updates" error={look.error} />
        {look.data && (
          <Stack gap="xs">
            {!look.data.releases.some((r) => newer(r.version, current)) && <Text size="sm">SegAP is up to date.</Text>}
            {look.data.releases
              .filter((r) => newer(r.version, current))
              .slice(0, 5)
              .map((r) => (
                <Group key={r.version} justify="space-between" gap="sm">
                  <Group gap="xs">
                    <Text size="sm" fw={600}>
                      {r.version}
                    </Text>
                    {r.prerelease && <Badge size="sm" color="orange" variant="light" tt="none">test version</Badge>}
                    <Text size="sm" c="dimmed">
                      {formatDate(r.published)}
                    </Text>
                  </Group>
                  <Button leftSection={<IconDownload size={16} />} onClick={() => install(r.version)} disabled={pending !== null}>
                    Install
                  </Button>
                </Group>
              ))}
          </Stack>
        )}
        {going === null && (
          <Button variant="default" w="fit-content" leftSection={<IconRefresh size={16} />} onClick={() => look.mutate()} loading={look.isPending}>
            Look for updates
          </Button>
        )}
      </Stack>
    </SectionCard>
  );
}

function Password() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [tried, setTried] = useState(false);
  const change = useMutation({
    mutationFn: () => post("/api/password", { current, new: next }, 60_000),
    onSuccess: () => {
      setCurrent("");
      setNext("");
      setAgain("");
      setTried(false);
    },
  });
  const problem = passwordProblem(next, again);
  const { code, waitS } = change.error instanceof PiError ? change.error.info : {};
  // "wait" says it itself
  const later = waitS && code !== "wait" ? ` Try again in ${waitS} s.` : "";
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (current !== "" && !problem) change.mutate();
  };
  return (
    <SectionCard title="Password">
      <form onSubmit={submit}>
        <Stack gap="md" maw={420}>
          <Text size="sm">It opens this page, and SegAP over the USB cable (user segapduser). It opens nothing else on the Pi.</Text>
          <UserName />
          <PasswordInput label="Present password" value={current} onChange={(e) => setCurrent(e.currentTarget.value)} autoComplete="current-password" error={tried && current === "" ? "Enter the present password." : null} />
          <PasswordInput label="New password" description={`At least ${MIN} characters`} value={next} onChange={(e) => setNext(e.currentTarget.value)} autoComplete="new-password" />
          <PasswordInput label="New password again" value={again} onChange={(e) => setAgain(e.currentTarget.value)} autoComplete="new-password" error={tried ? problem : null} />
          {change.error && <Failed title="Not changed" error={plain(change.error.message) + later} />}
          {change.isSuccess && <InfoAlert color="teal">The password is changed. Everyone else who was logged in has to log in again.</InfoAlert>}
          <Button type="submit" w="fit-content" loading={change.isPending}>
            Change the password
          </Button>
        </Stack>
      </form>
      <Stack gap={6} mt="lg">
        <Text size="sm" c="dimmed">
          If you lose it, set a new one on the Pi itself or over SSH:
        </Text>
        <Command>sudo segapd passwd</Command>
      </Stack>
    </SectionCard>
  );
}

function Certificate() {
  const { session } = useSession();
  return (
    <SectionCard title="Why the browser warns">
      <Stack gap="sm">
        <Text size="sm">
          The connection to this page is encrypted, but the Pi made its certificate itself, so the browser can't check who it belongs to and warns once. To be sure that you talk to your Pi, compare this fingerprint (SHA-256) with the
          one the browser shows for the certificate.
        </Text>
        {session.fingerprint ? <Mono size="xs">{session.fingerprint}</Mono> : <Text size="sm" c="dimmed">The installer printed the fingerprint when it was done.</Text>}
      </Stack>
    </SectionCard>
  );
}

export default function SystemPage() {
  const { session } = useSession();
  if (!session) return <Loading />;
  return (
    <>
      <PageTitle>System</PageTitle>
      <Upgrade />
      <Password />
      <Certificate />
    </>
  );
}
