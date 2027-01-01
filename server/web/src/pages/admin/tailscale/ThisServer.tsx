/*
 * Admin → Tailscale, "This server": the server's own Tailscale node. What it shows depends on the state: the
 * login link and the ways to log in while logged out, approval while waiting for it, "turn on" while stopped, and
 * the node's details, alerts and actions while connected. Below: the automatic re-login settings.
 */
import { ActionIcon, Alert, Anchor, Badge, Button, Divider, Group, List, Stack, Text, Tooltip } from "@mantine/core";
import { IconAlertTriangle, IconExternalLink, IconRefresh } from "@tabler/icons-react";
import {
  TS_MACHINES_URL,
  expiryLevel,
  type TsCredentials,
  type TsDevice,
  type TsDevicesResponse,
  type TsLoginBody,
  type TsLoginResult,
  type TsSettingsPatch,
  type TsStatus,
} from "@segap/shared";
import { useMutation, type UseQueryResult } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { api } from "../../../api/client";
import { notifySuccess } from "../../../api/errors";
import { useInstall } from "../../../api/hooks";
import { CopyIcon, Hint, InfoAlert, KeyValue, Mono, QueryView, RelativeTime, SectionCard } from "../../../components/common";
import { QrCode } from "../../../components/QrCode";
import { formatDateTime, formatRelative } from "../../../lib/format";
import { SwitchRow } from "../../devices/config/shared";
import {
  type ApproveInfo,
  LogoutDialog,
  OneTimeKeyDialog,
  RenameDialog,
  confirmApprove,
  confirmKeyExpiry,
  confirmOauthLogin,
  confirmResume,
  confirmTagSelf,
  notifyLogin,
  renameHelp,
  useKeyExpiry,
  useTsCache,
  useUnpause,
} from "./dialogs";
import { causeText, expiryColor, hasReloginMethod, stateBadge, storedKeyUsable } from "./format";

/** A phrase from the server ("Automatic re-login is off") inside a sentence, ending with one period. */
function phrase(s: string): string {
  const t = s.trim().replace(/\.$/, "");
  return /^[A-Z][a-z]/.test(t) ? t.charAt(0).toLowerCase() + t.slice(1) : t;
}

function timeOf(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function RedAlert({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title={title}>
      {children}
    </Alert>
  );
}

/**
 * This server as a tailnet machine: its row in the devices list (which has the API's details: OS, original key
 * expiry), else what the status knows. Null when its node ID is unknown.
 */
export function selfDevice(st: TsStatus, list: TsDevicesResponse | undefined): TsDevice | null {
  const row = list?.devices.find((d) => d.isSelf);
  if (row) return row;
  const s = st.self;
  if (!s?.nodeId) return null;
  return {
    nodeId: s.nodeId,
    name: s.machineName || s.hostName,
    fqdn: s.dnsName,
    hostname: s.hostName,
    os: null,
    ips: s.ips,
    online: s.online,
    lastSeen: null,
    createdAt: s.createdAt,
    authorized: null,
    keyExpiry: s.keyExpiry,
    keyExpiryOriginal: s.keyExpiryDisabled ? null : s.keyExpiry,
    keyExpiryDisabled: s.keyExpiryDisabled,
    expired: false,
    tags: s.tags,
    owner: null,
    external: false,
    ephemeral: false,
    clientVersion: null,
    updateAvailable: null,
    isSelf: true,
    isYou: false,
    path: null,
    phone: null,
    phoneCandidates: [],
  };
}

/** What the approval dialog shows for this server. */
function selfApproveInfo(st: TsStatus, list: TsDevicesResponse | undefined): ApproveInfo {
  const d = selfDevice(st, list);
  if (d) return d;
  const name = st.self?.machineName || st.self?.hostName || "this server";
  return { name, hostname: st.self?.hostName ?? "", os: null, clientVersion: st.version, owner: null, tags: st.self?.tags ?? [], createdAt: st.self?.createdAt ?? null };
}

/* ---------------------------------------------------------------- logged out */

/** Where automatic re-login stands: the first that applies of paused, held, will run, will not run. */
function ReloginNote({ st }: { st: TsStatus }) {
  const r = st.relogin;
  const unpause = useUnpause();
  if (r.paused) {
    return (
      <Group gap="xs">
        <Text size="sm">Automatic re-login is paused: {phrase(r.paused.reason)}.</Text>
        <Button variant="subtle" size="compact-sm" loading={unpause.isPending} onClick={() => unpause.mutate()}>
          Resume
        </Button>
      </Group>
    );
  }
  if (r.holdUntil) return <Text size="sm" c="dimmed">Automatic re-login waits while this page shows the login link (until {timeOf(r.holdUntil)}).</Text>;
  if (r.method) {
    return (
      <Text size="sm" c="dimmed">
        This server logs back in by itself with the {r.method === "oauth" ? "OAuth client" : "stored auth key"}.
        {r.lastAttemptAt && (
          <>
            {" "}
            Last attempt <RelativeTime value={r.lastAttemptAt} />
            {r.lastResult ? `: ${phrase(r.lastResult)}` : ""}.
          </>
        )}
        {r.nextAttemptAt && (
          <>
            {" "}
            Next: <RelativeTime value={r.nextAttemptAt} />.
          </>
        )}
      </Text>
    );
  }
  if (r.blocked) return <Text size="sm" c="dimmed">Automatic re-login will not run: {phrase(r.blocked)}.</Text>;
  return null;
}

export function LoginPanel({ st, creds }: { st: TsStatus; creds: TsCredentials | undefined }) {
  const cache = useTsCache();
  const [qr, setQr] = useState(false);
  const [oneTime, setOneTime] = useState(false);
  const login = useMutation({
    mutationFn: (b: TsLoginBody) => api.post<TsLoginResult>("/tailscale/login", b),
    onSuccess: (r, b) => {
      cache.login(r);
      if (b.method !== "link") notifyLogin(r);
    },
  });
  const pending = (m: TsLoginBody["method"]) => login.isPending && login.variables?.method === m;
  const url = st.loginUrl;
  const cause = causeText(st.relogin.cause);
  const oauth = () => {
    // a server logged in before may be user-owned: the client's key makes it tag-owned
    if (st.selfTagged !== true && st.relogin.cause !== "first-login") confirmOauthLogin(st.api.tags, () => login.mutate({ method: "oauth" }));
    else login.mutate({ method: "oauth" });
  };
  return (
    <Stack gap="sm">
      <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} title="Logged out of Tailscale">
        Phones and browsers cannot reach this server until it logs in.{cause ? ` ${cause}` : ""}
      </Alert>
      {url ? (
        <Stack gap="xs">
          <Group gap="xs">
            <Button component="a" href={url} target="_blank" rel="noreferrer" leftSection={<IconExternalLink size={16} />}>
              Open the login link
            </Button>
            <CopyIcon value={url} />
            <Button variant="subtle" onClick={() => setQr((v) => !v)}>
              {qr ? "Hide QR code" : "Show QR code"}
            </Button>
          </Group>
          {qr && <QrCode text={url} size={200} />}
        </Stack>
      ) : (
        <Text size="sm" c="dimmed">
          No login link yet: get one with "Get a new link".
        </Text>
      )}
      <Group gap="xs" wrap="wrap">
        <Hint>Open it on a device signed in to Tailscale as a tailnet admin, and approve. If it says the link has expired, get a new one.</Hint>
        <Button variant="subtle" size="compact-sm" loading={pending("link")} onClick={() => login.mutate({ method: "link", fresh: true })}>
          Get a new link
        </Button>
      </Group>
      <Group gap="xs" wrap="wrap">
        {st.api.canMint && (
          <Button loading={pending("oauth")} onClick={oauth}>
            Log in with the OAuth client…
          </Button>
        )}
        {storedKeyUsable(creds) && (
          <Button loading={pending("stored-key")} onClick={() => login.mutate({ method: "stored-key" })}>
            Log in with the stored auth key
          </Button>
        )}
        <Button variant="default" onClick={() => setOneTime(true)}>
          Use an auth key once…
        </Button>
      </Group>
      <ReloginNote st={st} />
      {oneTime && <OneTimeKeyDialog onClose={() => setOneTime(false)} />}
    </Stack>
  );
}

/* ---------------------------------------------------------------- waiting for approval, turned off */

export function ApprovalPanel({ st, devices }: { st: TsStatus; devices: TsDevicesResponse | undefined }) {
  const cache = useTsCache();
  const approve = useMutation({
    mutationFn: () => api.post<TsStatus>("/tailscale/self/approve", {}),
    onSuccess: (s) => {
      cache.status(s);
      notifySuccess("This server's machine is approved.");
    },
  });
  return (
    <Stack gap="sm">
      {st.deauthorized ? (
        <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={18} />} title="De-authorized in the Tailscale admin console">
          An admin de-authorized this server's machine. It stays off the tailnet until someone approves it again.
        </Alert>
      ) : (
        <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={18} />} title="Waiting for approval">
          Your tailnet has device approval on: an admin must approve this machine.
        </Alert>
      )}
      <Group gap="sm" wrap="wrap">
        <Button
          disabled={!st.api.canAct}
          loading={approve.isPending}
          onClick={() => confirmApprove(selfApproveInfo(st, devices), { deauthorized: st.deauthorized }, () => approve.mutate())}
        >
          Approve now
        </Button>
        {!st.api.canAct && <Hint>Needs Tailscale API access (below).</Hint>}
        <Anchor href={TS_MACHINES_URL} target="_blank" rel="noreferrer" size="sm">
          Open Machines in the Tailscale admin console
        </Anchor>
      </Group>
    </Stack>
  );
}

function StoppedPanel() {
  const cache = useTsCache();
  const resume = useMutation({
    mutationFn: () => api.post<TsStatus>("/tailscale/resume", {}),
    onSuccess: (s) => {
      cache.status(s);
      notifySuccess("Tailscale is turning on.");
    },
  });
  return (
    <Stack gap="sm">
      <RedAlert title="Tailscale is turned off on this server">
        Someone turned it off (tailscale down). Phones and browsers cannot reach this server until it is on again.
      </RedAlert>
      <Group>
        <Button loading={resume.isPending} onClick={() => confirmResume(() => resume.mutate())}>
          Turn Tailscale on
        </Button>
      </Group>
    </Stack>
  );
}

/* ---------------------------------------------------------------- connected */

/** Tags this server (POST /tailscale/self/tags). */
function useTagSelf() {
  const cache = useTsCache();
  return useMutation({
    mutationFn: (tags?: string[]) => api.post<TsStatus>("/tailscale/self/tags", tags ? { tags, confirm: true } : { confirm: true }),
    onSuccess: (s) => {
      cache.status(s);
      notifySuccess("This server is tagged, and its key expiry is off.");
    },
  });
}

function RunningPanel({ st, creds, devices }: { st: TsStatus; creds: TsCredentials | undefined; devices: TsDevicesResponse | undefined }) {
  const install = useInstall();
  const [renaming, setRenaming] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const keyExpiry = useKeyExpiry();
  const tagSelf = useTagSelf();
  const self = st.self;
  if (!self) return <Text size="sm" c="dimmed">Connected, but Tailscale did not describe this server.</Text>;

  // the dialogs follow the status's key expiry (the same as the buttons), the rest comes from the machine's row
  const row = selfDevice(st, devices);
  const me = row ? { ...row, keyExpiryDisabled: self.keyExpiryDisabled } : null;
  const canAct = st.api.canAct;
  const name = self.machineName || self.hostName;
  const level = expiryLevel(self.keyExpiry, self.keyExpiryDisabled);
  const expiringSoon = level === "soon" || level === "urgent";
  const apiTags = st.api.tags;
  const tokenCanTag = creds?.api?.kind === "token" && canAct && self.tags.length === 0;
  const askKeyExpiry = () => me && confirmKeyExpiry(me, { self: true }, (body) => keyExpiry.mutate({ d: me, body }));
  const askTag = (token: boolean) => confirmTagSelf(token ? [] : apiTags, token, (tags) => tagSelf.mutate(tags));

  return (
    <Stack gap="sm">
      <KeyValue
        labelWidth={140}
        items={[
          [
            "Machine name",
            <Group gap={6} wrap="nowrap">
              <Mono>{name}</Mono>
              <Button size="compact-xs" variant="subtle" disabled={canAct && !me} onClick={() => (canAct ? setRenaming(true) : renameHelp(install.kind))}>
                Rename…
              </Button>
            </Group>,
          ],
          [
            "HTTPS address",
            self.httpsUrl ? (
              <Group gap={4} wrap="nowrap">
                <Anchor href={self.httpsUrl} target="_blank" rel="noreferrer" size="sm" style={{ wordBreak: "break-all" }}>
                  {self.httpsUrl}
                </Anchor>
                <CopyIcon value={self.httpsUrl} />
              </Group>
            ) : null,
          ],
          [
            "Tailscale IPs",
            self.ips.length > 0 ? (
              <Stack gap={0}>
                {self.ips.map((ip) => (
                  <Group key={ip} gap={4} wrap="nowrap">
                    <Mono>{ip}</Mono>
                    <CopyIcon value={ip} />
                  </Group>
                ))}
              </Stack>
            ) : null,
          ],
          [
            "Key expiry",
            self.keyExpiryDisabled ? (
              <Text size="sm" c="teal">
                Off
              </Text>
            ) : self.keyExpiry ? (
              <Text size="sm" c={expiryColor(level)}>
                {formatDateTime(self.keyExpiry)} (<RelativeTime value={self.keyExpiry} />)
              </Text>
            ) : null,
          ],
          [
            "Owner",
            self.tags.length > 0 ? (
              <Group gap={4}>
                {self.tags.map((t) => (
                  <Badge key={t} color="violet" variant="light" tt="none">
                    {t}
                  </Badge>
                ))}
              </Group>
            ) : (
              "The user who logged it in"
            ),
          ],
          ["Tailnet", st.tailnet ?? ""],
          ["Tailscale version", st.version ?? ""],
          ["Checked", <RelativeTime value={st.checkedAt} />],
        ]}
      />

      {expiringSoon && self.keyExpiry && (
        <Alert
          color={level === "urgent" ? "red" : "yellow"}
          variant="light"
          icon={<IconAlertTriangle size={18} />}
          title={`This server's Tailscale key expires ${formatRelative(self.keyExpiry)}`}
        >
          <Stack gap="xs">
            <Text size="sm">When it does, the server drops off the tailnet until it logs in again.</Text>
            {canAct ? (
              <Group>
                <Button size="xs" disabled={!me} onClick={askKeyExpiry}>
                  Turn off key expiry
                </Button>
              </Group>
            ) : (
              <Text size="sm">Turn it off in the admin console: Machines → {name} → ⋯ → Disable key expiry. Or add Tailscale API access below.</Text>
            )}
          </Stack>
        </Alert>
      )}

      {st.selfTagged === false && (
        <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={18} />} title={`Not tagged ${apiTags.join(", ")} yet`}>
          <Stack gap="xs">
            <Text size="sm">
              Automatic re-login with the OAuth client stays off until this server carries {apiTags.join(", ")}: logging in with the client would make it tag-owned,
              and under a custom access policy that changes who can reach it. Tag it now, at a time you choose, after checking that your policy lets phones and
              admins reach {apiTags.join(", ")} on port 443.
            </Text>
            <Group>
              <Button size="xs" disabled={!canAct} loading={tagSelf.isPending} onClick={() => askTag(false)}>
                Tag this server…
              </Button>
            </Group>
          </Stack>
        </Alert>
      )}

      {st.reclaim && (
        <InfoAlert color="gray">
          After logging in again as a new machine, this server is removing its previous machine {st.reclaim.previousName} to take its name back:{" "}
          {st.reclaim.result ? phrase(st.reclaim.result) : "waiting"}.
        </InfoAlert>
      )}

      {st.publicUrlMatches === false && (
        <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={18} />}>
          MGMT_PUBLIC_URL is {st.publicUrl}, but this server's address is {self.httpsUrl ?? "different"}. Enrollment codes use MGMT_PUBLIC_URL: set it in{" "}
          {install.settingsFile} and run {install.restart}.
        </Alert>
      )}

      {st.health.length > 0 && (
        <InfoAlert color="gray" title="Tailscale reports">
          <List size="sm" spacing={2}>
            {st.health.map((m, i) => (
              <List.Item key={i}>{m}</List.Item>
            ))}
          </List>
        </InfoAlert>
      )}

      <Group gap="xs" wrap="wrap">
        {canAct && self.keyExpiryDisabled && (
          <Button variant="default" disabled={!me} onClick={askKeyExpiry}>
            Turn key expiry back on…
          </Button>
        )}
        {canAct && !self.keyExpiryDisabled && !expiringSoon && (
          <Button variant="default" disabled={!me} onClick={askKeyExpiry}>
            Turn off key expiry
          </Button>
        )}
        {tokenCanTag && (
          <Button variant="default" loading={tagSelf.isPending} onClick={() => askTag(true)}>
            Tag this server…
          </Button>
        )}
        <Button color="red" variant="outline" onClick={() => setLoggingOut(true)}>
          Log out…
        </Button>
      </Group>

      {renaming && me && <RenameDialog device={me} self onClose={() => setRenaming(false)} />}
      {loggingOut && <LogoutDialog name={name} canRelogin={hasReloginMethod(st, creds)} onClose={() => setLoggingOut(false)} />}
    </Stack>
  );
}

/* ---------------------------------------------------------------- the card */

function ServerBody({ st, creds, devices }: { st: TsStatus; creds: TsCredentials | undefined; devices: TsDevicesResponse | undefined }) {
  const install = useInstall();
  const docker = install.kind === "docker";
  return (
    <Stack gap="sm">
      {st.restartLoop && (
        <RedAlert title={docker ? "The Tailscale container keeps restarting" : "The server's Tailscale keeps restarting"}>
          Check {install.tailscaleLog}.
          {docker &&
            " The usual causes: a TS_AUTHKEY in .env that has expired or was revoked (remove it and log in here instead), or a docker-compose.yml without --reset in TS_EXTRA_ARGS after a setting was changed by hand."}
        </RedAlert>
      )}
      {st.state === "not_configured" && (
        <InfoAlert color="gray" title="Not connected to Tailscale">
          The server cannot reach Tailscale.{" "}
          {docker
            ? "In docker-compose.yml the server needs the tshelper-sock volume and MGMT_TS_HELPER, and the tshelper service must exist (README → Tailscale settings)."
            : `MGMT_TS_HELPER is missing in ${install.settingsFile}.`}{" "}
          With Tailscale API access, the tailnet's machines still show below.
        </InfoAlert>
      )}
      {st.state === "unavailable" &&
        (st.unavailable?.reason === "helper" ? (
          <InfoAlert color="gray" title="The Tailscale helper is not answering">
            <Stack gap={4}>
              <Text size="sm">{`Run ${install.restart} on ${install.host}.`}</Text>
              {st.unavailable.detail && (
                <Text size="xs" c="dimmed" ff="monospace">
                  {st.unavailable.detail}
                </Text>
              )}
            </Stack>
          </InfoAlert>
        ) : (
          <InfoAlert color="gray" title={docker ? "Tailscale container not answering" : "The server's Tailscale is not answering"}>
            It is starting or restarting. This page checks again every few seconds.
          </InfoAlert>
        ))}
      {(st.state === "Starting" || st.state === "NoState") && (
        <Text size="sm" c="dimmed">
          Tailscale is starting. This page checks again every few seconds.
        </Text>
      )}
      {st.state === "InUseOtherUser" && (
        <RedAlert title="In use by another user">Tailscale on this server is in use by another user. Check {install.tailscaleLog}.</RedAlert>
      )}
      {st.state === "NeedsLogin" && <LoginPanel st={st} creds={creds} />}
      {st.state === "NeedsMachineAuth" && <ApprovalPanel st={st} devices={devices} />}
      {st.state === "Stopped" && <StoppedPanel />}
      {st.state === "Running" && <RunningPanel st={st} creds={creds} devices={devices} />}
    </Stack>
  );
}

/** "Logging back in": automatic re-login and keeping the machine name. */
export function ReloginSettings({ st, creds }: { st: TsStatus | undefined; creds: TsCredentials }) {
  const cache = useTsCache();
  const unpause = useUnpause();
  const save = useMutation({
    mutationFn: (p: TsSettingsPatch) => api.patch<TsCredentials>("/tailscale/settings", p),
    onSuccess: (c) => cache.credentials(c),
  });
  const pending = save.isPending ? save.variables : undefined;
  const auto = pending?.autoRelogin ?? creds.settings.autoRelogin;
  const reclaim = pending?.reclaimName ?? creds.settings.reclaimName;
  const canAct = st?.api.canAct ?? creds.api?.canAct ?? false;
  const paused = st?.relogin.paused ?? null;
  return (
    <>
      <Divider label="Logging back in" labelPosition="left" my="md" />
      <Stack gap="sm">
        <SwitchRow
          label="Log back in automatically"
          description="When this server's key expires or its Tailscale state is new, log it back in with the OAuth client (a fresh single-use key) or the stored auth key, and approve it if needed. It never logs back in after a machine was removed, de-authorized or expired early in the admin console, or after you log it out here."
          checked={auto}
          onChange={(v) => save.mutate({ autoRelogin: v })}
          disabled={save.isPending}
        />
        <SwitchRow
          label="Keep the machine name"
          description="After a re-login as a new machine, remove this server's previous machine (only once it is offline) and take its name back, so the HTTPS address does not change."
          checked={reclaim}
          onChange={(v) => save.mutate({ reclaimName: v })}
          disabled={!canAct || save.isPending}
        />
        {/* while logged out, the login panel shows the pause (with its own Resume) */}
        {paused && st?.state !== "NeedsLogin" && (
          <Group gap="xs">
            <Text size="sm" c="orange.8">
              Paused: {phrase(paused.reason)}.
            </Text>
            <Button variant="subtle" size="compact-sm" loading={unpause.isPending} onClick={() => unpause.mutate()}>
              Resume
            </Button>
          </Group>
        )}
      </Stack>
    </>
  );
}

export function ThisServerCard({
  query,
  creds,
  devices,
  local,
}: {
  query: UseQueryResult<TsStatus>;
  creds: TsCredentials | undefined;
  devices: TsDevicesResponse | undefined;
  local: boolean;
}) {  const install = useInstall();

  const badge = query.data ? stateBadge(query.data.state) : null;
  return (
    <SectionCard
      title="This server"
      actions={
        <>
          {badge && (
            <Badge color={badge.color} variant="light">
              {badge.label}
            </Badge>
          )}
          <Tooltip label="Check again" withArrow>
            <ActionIcon variant="subtle" color="gray" aria-label="Check again" onClick={() => void query.refetch()}>
              <IconRefresh size={16} />
            </ActionIcon>
          </Tooltip>
        </>
      }
    >
      <QueryView query={query}>{(st) => <ServerBody st={st} creds={creds} devices={devices} />}</QueryView>
      {creds && <ReloginSettings st={query.data} creds={creds} />}
      {!local && (
        <Stack mt="md">
          <InfoAlert>
            This page is reachable over the tailnet only while this server is logged in. If it is logged out: {install.loginAgain}, or let it log back in by
            itself.
          </InfoAlert>
        </Stack>
      )}
    </SectionCard>
  );
}
