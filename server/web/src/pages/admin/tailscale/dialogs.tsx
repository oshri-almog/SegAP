/*
 * Admin → Tailscale: the dialogs. Every action that changes Tailscale is confirmed first, in the plan's words:
 * dialogs with fields are components (the caller renders them while open); plain confirmations open through
 * `modals`. Secrets typed here are sent once and cleared as soon as the server has them; nothing shows them again.
 */
import { Alert, Anchor, Button, Checkbox, Group, List, Modal, PasswordInput, SegmentedControl, Stack, TagsInput, Text, TextInput, ThemeIcon } from "@mantine/core";
import { DateInput } from "@mantine/dates";
import { modals } from "@mantine/modals";
import { notifications } from "@mantine/notifications";
import { IconAlertTriangle, IconCheck, IconExternalLink, IconMinus, IconX } from "@tabler/icons-react";
import {
  TS_DEFAULT_TAG,
  TS_KEYS_URL,
  TS_TRUST_URL,
  machineNameSchema,
  parseTsKey,
  tsApiCredentialSchema,
  tsAuthKeySchema,
  tsLoginSchema,
  tsTagSchema,
  type TsApiCredentialBody,
  type TsAuthKeyBody,
  type TsCheck,
  type TsCredentialSaveResult,
  type TsCredentials,
  type TsDevice,
  type TsKeyExpiryBody,
  type TsLoginBody,
  type TsLoginResult,
  type TsStatus,
} from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import dayjs from "dayjs";
import { useState, type ReactNode } from "react";
import { api, seg } from "../../../api/client";
import { isApiError, notifyError, notifySuccess, sentence, tsChecksOf } from "../../../api/errors";
import { qk } from "../../../api/hooks";
import { Hint, KeyValue, Mono } from "../../../components/common";
import { DASH, formatDateTime } from "../../../lib/format";
import { dnsSuffix, misplacedKey } from "./format";

/* ---------------------------------------------------------------- cache updates after a change */

/**
 * What a change does to the cached Tailscale queries: an answer that carries a status replaces the cached status;
 * a credentials answer replaces those and re-reads the rest (what the server can do changed); anything else
 * re-reads all of it.
 */
export function useTsCache() {
  const qc = useQueryClient();
  return {
    status: (s: TsStatus) => {
      qc.setQueryData(qk.tailscaleStatus, s);
      void qc.invalidateQueries({ queryKey: qk.tailscaleDevices });
    },
    login: (r: TsLoginResult) => {
      qc.setQueryData(qk.tailscaleStatus, { ...r.status, loginUrl: r.loginUrl ?? r.status.loginUrl });
      void qc.invalidateQueries({ queryKey: qk.tailscaleDevices });
    },
    credentials: (c: TsCredentials) => {
      qc.setQueryData(qk.tailscaleCredentials, c);
      void qc.invalidateQueries({ queryKey: qk.tailscaleStatus });
      void qc.invalidateQueries({ queryKey: qk.tailscaleDevices });
    },
    all: () => void qc.invalidateQueries({ queryKey: qk.tailscaleAll }),
  };
}

/** A key login's outcome: logged in (or waiting for approval), or what Tailscale said. */
export function notifyLogin(r: TsLoginResult): void {
  const ok = r.status.state === "Running" || r.status.state === "NeedsMachineAuth";
  notifications.show({ color: ok ? "teal" : "orange", title: ok ? undefined : "Not logged in", message: sentence(r.message), autoClose: ok ? 4000 : 10_000 });
}

/** PATCH /tailscale/settings {unpause: true}: clears a paused automatic re-login. */
export function useUnpause() {
  const cache = useTsCache();
  return useMutation({
    mutationFn: () => api.patch<TsCredentials>("/tailscale/settings", { unpause: true }),
    onSuccess: (c) => {
      cache.credentials(c);
      notifySuccess("Automatic re-login resumed.");
    },
  });
}

/** Key expiry for a machine (this server's or another's): POST /tailscale/devices/:id/key-expiry. */
export function useKeyExpiry() {
  const cache = useTsCache();
  return useMutation({
    mutationFn: (v: { d: TsDevice; body: TsKeyExpiryBody }) => api.post(`/tailscale/devices/${seg(v.d.nodeId)}/key-expiry`, v.body),
    onSuccess: (_r, v) => {
      cache.all();
      notifySuccess(v.body.disabled ? `Key expiry is off for ${v.d.name}.` : `Key expiry is back on for ${v.d.name}.`);
    },
  });
}

/* ---------------------------------------------------------------- pieces */

/** Tailscale's checks of a credential: passed, failed, or skipped / a warning. */
export function CheckList({ checks }: { checks: TsCheck[] }) {
  if (checks.length === 0) return null;
  return (
    <List spacing={4} size="sm" center>
      {checks.map((c, i) => (
        <List.Item
          key={i}
          icon={
            <ThemeIcon size={18} radius="xl" variant="light" color={c.ok === true ? "teal" : c.ok === false ? "red" : "gray"}>
              {c.ok === true ? <IconCheck size={12} /> : c.ok === false ? <IconX size={12} /> : <IconMinus size={12} />}
            </ThemeIcon>
          }
        >
          <Text size="sm">
            <Text span fw={600} inherit>
              {c.name}:
            </Text>{" "}
            {sentence(c.message)}
          </Text>
        </List.Item>
      ))}
    </List>
  );
}

/** Warnings, one yellow line each. */
export function WarningLines({ warnings }: { warnings: string[] }) {
  if (warnings.length === 0) return null;
  return (
    <Stack gap={4}>
      {warnings.map((w, i) => (
        <Group key={i} gap={6} wrap="nowrap" align="flex-start">
          <IconAlertTriangle size={16} color="var(--mantine-color-yellow-7)" style={{ flexShrink: 0, marginTop: 2 }} />
          <Text size="sm" c="yellow.8">
            {sentence(w)}
          </Text>
        </Group>
      ))}
    </Stack>
  );
}

function RedAlert({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />} title={title}>
      {children}
    </Alert>
  );
}

/** A 400 `tailscale_credential`: the server's message and its checks. */
function SaveRefused({ refused }: { refused: { message: string; checks: TsCheck[] } }) {
  return (
    <RedAlert title="Not saved">
      <Stack gap="xs">
        <Text size="sm">{sentence(refused.message)}</Text>
        <CheckList checks={refused.checks} />
      </Stack>
    </RedAlert>
  );
}

/** The checks and warnings of a saved credential, and Done. */
function SaveResult({ result, what, onClose }: { result: TsCredentialSaveResult; what: string; onClose: () => void }) {
  return (
    <Stack gap="sm">
      <Text size="sm">{what}</Text>
      <CheckList checks={result.checks} />
      <WarningLines warnings={result.warnings} />
      <Group justify="flex-end">
        <Button onClick={onClose} data-autofocus>
          Done
        </Button>
      </Group>
    </Stack>
  );
}

/** The first schema message for a field (zod issues), as a sentence. */
function issueOf(r: { success: boolean; error?: { issues: { path: PropertyKey[]; message: string }[] } }, field: string): string | undefined {
  if (r.success) return undefined;
  const m = r.error?.issues.find((i) => i.path[0] === field)?.message;
  return m ? sentence(m) : undefined;
}

/* ---------------------------------------------------------------- machines */

/** What the approval dialog shows about a machine. */
export type ApproveInfo = Pick<TsDevice, "name" | "hostname" | "os" | "clientVersion" | "owner" | "tags" | "createdAt">;

export function confirmApprove(d: ApproveInfo, opts: { deauthorized?: boolean }, onConfirm: () => void): void {
  modals.openConfirmModal({
    title: `Approve ${d.name}?`,
    children: (
      <Stack gap="sm">
        <KeyValue
          labelWidth={110}
          items={[
            ["Machine", d.name],
            ["Hostname", d.hostname || DASH],
            ["OS", d.os ?? DASH],
            ["Client version", d.clientVersion ?? DASH],
            ["Owner", d.tags.length > 0 ? d.tags.join(", ") : (d.owner ?? DASH)],
            ["Added", formatDateTime(d.createdAt)],
          ]}
        />
        <Text size="sm">
          It gets network access under your tailnet's access rules, including to this server. Approve only machines you expect: a known account does not
          prove the device is yours.
        </Text>
        {opts.deauthorized && <RedAlert>An admin de-authorized this server in the admin console. Approve it only if that was a mistake.</RedAlert>}
      </Stack>
    ),
    labels: { confirm: "Approve", cancel: "Cancel" },
    onConfirm,
  });
}

/**
 * Turning key expiry off, or back on. Back on needs the original expiry date: past, it would cut the machine off
 * at once (refused); unknown, it might (refused for this server, `self`, which includes "cannot tell which
 * machine is this server").
 */
export function confirmKeyExpiry(d: TsDevice, opts: { self: boolean }, onConfirm: (body: TsKeyExpiryBody) => void, now = Date.now()): void {
  if (!d.keyExpiryDisabled) {
    modals.openConfirmModal({
      title: `Turn off key expiry for ${d.name}?`,
      children: (
        <Text size="sm">
          It then stays logged in until you remove it, even if the device is lost or stolen. Recommended for this server and unattended devices such as a car
          head unit; think twice for personal phones and PCs.
        </Text>
      ),
      labels: { confirm: "Turn off key expiry", cancel: "Cancel" },
      onConfirm: () => onConfirm({ disabled: true }),
    });
    return;
  }
  const orig = d.keyExpiryOriginal;
  const t = orig ? Date.parse(orig) : Number.NaN;
  let text: string;
  let blocked: boolean;
  if (orig === null || Number.isNaN(t)) {
    text = `The original expiry date is unknown. If it has passed, turning expiry on cuts ${d.name} off at once.`;
    blocked = opts.self;
  } else if (t <= now) {
    text = `Its key expired on ${formatDateTime(orig)}: turning expiry on would cut it off at once. Remove the machine and log it in again instead.`;
    blocked = true;
  } else {
    text = `Its key expires on ${formatDateTime(orig)}, the original date.`;
    blocked = false;
  }
  modals.openConfirmModal({
    title: `Turn key expiry back on for ${d.name}?`,
    children: (
      <Stack gap="xs">
        <Text size="sm">{text}</Text>
        {blocked && orig === null && <Hint>Not for this server: it would drop off the tailnet, and this page with it.</Hint>}
      </Stack>
    ),
    labels: { confirm: "Turn key expiry on", cancel: "Cancel" },
    confirmProps: { disabled: blocked },
    onConfirm: () => onConfirm({ disabled: false, confirm: true }),
  });
}

/**
 * Renames a machine. `self`: it is this server, or the server cannot tell which machine it is: the HTTPS address
 * changes, which needs a ticked box (and `confirmSelf`).
 */
export function RenameDialog({ device, self, onClose }: { device: TsDevice; self: boolean; onClose: () => void }) {
  const cache = useTsCache();
  const [name, setName] = useState("");
  const [ack, setAck] = useState(false);
  const parsed = machineNameSchema.safeParse(name);
  const next = parsed.success ? parsed.data : null;
  const same = next !== null && next === device.name;
  const suffix = dnsSuffix(device.fqdn);
  const rename = useMutation({
    mutationFn: (n: string) => api.post(`/tailscale/devices/${seg(device.nodeId)}/name`, self ? { name: n, confirmSelf: true } : { name: n }),
    onSuccess: (_r, n) => {
      cache.all();
      notifySuccess(self ? `Renamed to ${n}. Enroll the phones again with the new address, and update MGMT_PUBLIC_URL.` : `Renamed ${device.name} to ${n}.`);
      onClose();
    },
  });
  const error = name.trim() === "" ? undefined : !parsed.success ? sentence(parsed.error.issues[0]?.message ?? "not a valid name") : same ? "That is its name now." : undefined;
  const canSubmit = next !== null && !same && (!self || ack);
  return (
    <Modal opened onClose={onClose} title={`Rename ${device.name}`}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (canSubmit && next) rename.mutate(next);
        }}
      >
        <Stack gap="sm">
          <Text size="sm">
            Current name: <Mono>{device.name}</Mono>
          </Text>
          <TextInput label="New machine name" value={name} onChange={(e) => setName(e.currentTarget.value)} error={error} autoComplete="off" data-autofocus />
          <Text size="sm">Its old name stops working everywhere on the tailnet at once.</Text>
          {self && (
            <RedAlert>
              <Stack gap="xs">
                <Text size="sm">
                  This changes this server's HTTPS address to https://{next ?? "<new name>"}.{suffix ?? "<tailnet>"}. Phones keep the old address and lose the server
                  until you enroll each one again with the new address (in SegAP: Management server → Enroll again with a new code). Set
                  MGMT_PUBLIC_URL in .env to the new address too.
                </Text>
                <Checkbox label="I will enroll the phones again and update MGMT_PUBLIC_URL" checked={ack} onChange={(e) => setAck(e.currentTarget.checked)} />
              </Stack>
            </RedAlert>
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!canSubmit} loading={rename.isPending}>
              Rename
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

/** Renaming this server without API access: how to do it elsewhere. */
export function renameHelp(): void {
  modals.open({
    title: "Rename this server",
    children: (
      <Text size="sm">
        Renaming needs Tailscale API access (below). Without it: rename the machine in the admin console (Machines → … → Edit machine name), or set TS_HOSTNAME in
        .env and run docker compose up -d (only while the name follows the OS hostname).
      </Text>
    ),
  });
}

/** Removes a machine from the tailnet. A phone, a SegAP network or the admin's own device needs its name typed. */
export function RemoveDialog({ device, onClose }: { device: TsDevice; onClose: () => void }) {
  const cache = useTsCache();
  const [typed, setTyped] = useState("");
  const p = device.phone;
  const cands = device.phoneCandidates;
  const isNetwork = p?.match === "network" || cands.length > 0;
  const isPhone = !!p && p.match !== "network";
  const typeName = isPhone || isNetwork || device.isYou;
  const net = p?.network ?? cands[0]?.network ?? "?";
  const netPhone = p ? p.name : `one of: ${cands.map((c) => c.name).join(", ")}`;
  const remove = useMutation({
    mutationFn: () => api.del(`/tailscale/devices/${seg(device.nodeId)}`),
    onSuccess: () => {
      cache.all();
      notifySuccess(`Removed ${device.name} from the tailnet.`);
      onClose();
    },
  });
  const ok = !typeName || typed.trim() === device.name;
  return (
    <Modal opened onClose={onClose} title={`Remove ${device.name} from the tailnet?`}>
      <Stack gap="sm">
        <Text size="sm">It must log in again on the device itself, and gets a new machine and usually a new Tailscale IP. This cannot be undone.</Text>
        {isPhone && <Text size="sm">This is the phone {p.name}: it loses this server until it logs in to Tailscale again.</Text>}
        {isNetwork && (
          <Text size="sm">
            This is SegAP network '{net}' on {netPhone}: its exit node or shared subnet stops until SegAP logs it in again, and it then needs approval.
          </Text>
        )}
        {device.isYou && (
          <Text size="sm" fw={600}>
            This is the device you are using now.
          </Text>
        )}
        {typeName && (
          <TextInput label="Type the name to confirm" placeholder={device.name} value={typed} onChange={(e) => setTyped(e.currentTarget.value)} autoComplete="off" data-autofocus />
        )}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button color="red" disabled={!ok} loading={remove.isPending} onClick={() => remove.mutate()}>
            Remove
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/* ---------------------------------------------------------------- this server */

/** Logs this server out: the machine name typed; optionally lets it log back in at once. */
export function LogoutDialog({ name, canRelogin, onClose }: { name: string; canRelogin: boolean; onClose: () => void }) {
  const cache = useTsCache();
  const [typed, setTyped] = useState("");
  const [auto, setAuto] = useState(false);
  const logout = useMutation({
    mutationFn: () => api.post<TsStatus>("/tailscale/logout", { confirm: name, autoRelogin: canRelogin && auto }),
    onSuccess: (s) => {
      cache.status(s);
      notifySuccess("This server is logging out of Tailscale.");
      onClose();
    },
  });
  const ok = typed.trim() === name;
  return (
    <Modal opened onClose={onClose} title="Log this server out of Tailscale?">
      <Stack gap="sm">
        <RedAlert>
          The server leaves the tailnet at once: every phone and browser loses it, this page included. To log it back in: use the login link in docker compose
          logs tailscale, open the local console on the Docker host (docker compose --profile console up -d console, then the link from docker compose exec server
          node api/dist/tools/tscheck.js), or tick the box below.
        </RedAlert>
        <TextInput label="Type the machine name to confirm" placeholder={name} value={typed} onChange={(e) => setTyped(e.currentTarget.value)} autoComplete="off" data-autofocus />
        {canRelogin && <Checkbox label="Log back in automatically right away" checked={auto} onChange={(e) => setAuto(e.currentTarget.checked)} />}
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button color="red" disabled={!ok} loading={logout.isPending} onClick={() => logout.mutate()}>
            Log out
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/** Logs in once with an auth key that is not stored. */
export function OneTimeKeyDialog({ onClose }: { onClose: () => void }) {
  const cache = useTsCache();
  const [key, setKey] = useState("");
  const parsed = tsLoginSchema.safeParse({ method: "key", key });
  const login = useMutation({
    mutationFn: (b: TsLoginBody) => api.post<TsLoginResult>("/tailscale/login", b),
    onSuccess: (r) => {
      setKey("");
      cache.login(r);
      notifyLogin(r);
      onClose();
    },
  });
  return (
    <Modal opened onClose={onClose} title="Log in with an auth key">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (parsed.success) login.mutate(parsed.data);
        }}
      >
        <Stack gap="sm">
          <PasswordInput
            label="Auth key"
            placeholder="tskey-auth-…"
            value={key}
            onChange={(e) => setKey(e.currentTarget.value)}
            error={key.trim() !== "" ? (misplacedKey(key, "auth") ?? issueOf(parsed, "key")) : undefined}
            autoComplete="off"
            data-autofocus
          />
          <Hint>Used for this login only, and not stored. Use a pre-approved key, or approve the machine afterwards.</Hint>
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={!parsed.success} loading={login.isPending}>
              Log in
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

/** Logging in with the OAuth client makes the server tag-owned: confirmed while it is not tagged yet. */
export function confirmOauthLogin(tags: string[], onConfirm: () => void): void {
  const t = tags.join(", ");
  modals.openConfirmModal({
    title: "Log in with the OAuth client?",
    children: (
      <Text size="sm">
        This server becomes tag-owned ({t}). Under a custom access policy that changes who can reach it: check that phones and admins may reach {t} on port 443.
      </Text>
    ),
    labels: { confirm: "Log in", cancel: "Cancel" },
    onConfirm,
  });
}

export function confirmResume(onConfirm: () => void): void {
  modals.openConfirmModal({
    title: "Turn Tailscale on?",
    children: <Text size="sm">The server rejoins the tailnet.</Text>,
    labels: { confirm: "Turn Tailscale on", cancel: "Cancel" },
    onConfirm,
  });
}

function TagSelfBody({ tags, token, onCancel, onConfirm }: { tags: string[]; token: boolean; onCancel: () => void; onConfirm: (tags?: string[]) => void }) {
  const [list, setList] = useState<string[]>(tags.length > 0 ? tags : [TS_DEFAULT_TAG]);
  const shown = (token ? list : tags).join(", ");
  const bad = list.find((t) => !tsTagSchema.safeParse(t).success);
  const error = !token ? undefined : bad ? `${bad}: a tag such as ${TS_DEFAULT_TAG}` : list.length === 0 ? "Add at least one tag" : list.length > 10 ? "At most 10 tags" : undefined;
  return (
    <Stack gap="sm">
      <Text size="sm">
        The server stops belonging to the user who logged it in and is owned by {shown}; its key expiry is turned off. You can change its tags later but not remove
        them all. Before you do this, make sure your access policy lets phones and admins reach {shown} on port 443 (README → Tailscale API access), or they lose
        the server at once. Afterwards it can log itself back in with the OAuth client.
      </Text>
      {token && <TagsInput label="Tags" value={list} onChange={setList} error={error} />}
      <Group justify="flex-end">
        <Button variant="default" onClick={onCancel}>
          Cancel
        </Button>
        <Button disabled={!!error} onClick={() => onConfirm(token ? list : undefined)}>
          Tag this server
        </Button>
      </Group>
    </Stack>
  );
}

/**
 * Tags this server (and turns its key expiry off). `tags`: the OAuth client's; with an access token (`token`) the
 * admin picks them.
 */
export function confirmTagSelf(tags: string[], token: boolean, onConfirm: (tags?: string[]) => void): void {
  const title = (tags.length > 0 ? tags : [TS_DEFAULT_TAG]).join(", ");
  const id = modals.open({
    title: `Tag this server ${title}?`,
    children: (
      <TagSelfBody
        tags={tags}
        token={token}
        onCancel={() => modals.close(id)}
        onConfirm={(t) => {
          modals.close(id);
          onConfirm(t);
        }}
      />
    ),
  });
}

/* ---------------------------------------------------------------- credentials */

/** Saves Tailscale API access: an OAuth client (recommended) or an access token. The server checks it first. */
export function ApiAccessDialog({ onClose }: { onClose: () => void }) {
  const cache = useTsCache();
  const [kind, setKind] = useState<"oauth" | "token">("oauth");
  const [secret, setSecret] = useState("");
  const [clientId, setClientId] = useState("");
  const [tags, setTags] = useState<string[]>([TS_DEFAULT_TAG]);
  const [token, setToken] = useState("");
  const [touched, setTouched] = useState(false);
  const [refused, setRefused] = useState<{ message: string; checks: TsCheck[] } | null>(null);
  const [saved, setSaved] = useState<TsCredentialSaveResult | null>(null);

  const body = kind === "oauth" ? { kind, secret, tags, ...(clientId.trim() !== "" ? { clientId } : {}) } : { kind, token };
  const parsed = tsApiCredentialSchema.safeParse(body);
  const idInSecret = parseTsKey(secret)?.id ?? null;
  const idMismatch = kind === "oauth" && clientId.trim() !== "" && idInSecret !== null && clientId.trim() !== idInSecret;
  const save = useMutation({
    mutationFn: (b: TsApiCredentialBody) => api.put<TsCredentialSaveResult>("/tailscale/credentials/api", b),
    meta: { silent: true },
    onSuccess: (r) => {
      setSecret("");
      setToken("");
      setRefused(null);
      cache.credentials(r.credentials);
      setSaved(r);
    },
    onError: (e) => {
      if (isApiError(e) && e.code === "tailscale_credential") setRefused({ message: e.message, checks: tsChecksOf(e.details) });
      else notifyError(e, "Not saved");
    },
  });

  const show = (v: string) => touched || v.trim() !== "";
  const secretError = show(secret) ? (misplacedKey(secret, "client") ?? issueOf(parsed, "secret")) : undefined;
  const idError = clientId.trim() === "" ? undefined : issueOf(parsed, "clientId") ? "Letters and digits only" : idMismatch ? "Doesn't match the ID in the secret" : undefined;
  const tagsError = tags.length === 0 ? "Add at least one tag" : issueOf(parsed, "tags");
  const tokenError = show(token) ? (misplacedKey(token, "api") ?? issueOf(parsed, "token")) : undefined;

  return (
    <Modal opened onClose={onClose} title="Tailscale API access" size="lg">
      {saved ? (
        <SaveResult result={saved} what="Saved. What the server found:" onClose={onClose} />
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (parsed.success && !idMismatch) save.mutate(parsed.data);
          }}
        >
          <Stack gap="sm">
            {refused && <SaveRefused refused={refused} />}
            <SegmentedControl
              value={kind}
              onChange={(v) => setKind(v as "oauth" | "token")}
              data={[
                { value: "oauth", label: "OAuth client (recommended)" },
                { value: "token", label: "Access token" },
              ]}
            />
            {kind === "oauth" ? (
              <>
                <Hint>
                  In the Tailscale admin console: Settings → Trust credentials → Credential → OAuth. Scopes: Devices → Core: Write, and Keys → Auth Keys: Write;
                  for the access policy to write its block in the tailnet policy file, also Policy File: Write. Tag: tag:segap-mgmt (it must be in your tailnet
                  policy's tagOwners first). Copy the client secret: it is shown once.
                </Hint>
                <Anchor href={TS_TRUST_URL} target="_blank" rel="noreferrer" size="sm">
                  <Group gap={4} component="span">
                    Open Trust credentials in the admin console <IconExternalLink size={14} />
                  </Group>
                </Anchor>
                <PasswordInput
                  label="Client secret"
                  placeholder="tskey-client-…"
                  autoComplete="off"
                  value={secret}
                  onChange={(e) => setSecret(e.currentTarget.value)}
                  error={secretError}
                  data-autofocus
                />
                <TextInput label="Client ID" description="Optional: read from the secret" value={clientId} onChange={(e) => setClientId(e.currentTarget.value)} error={idError} autoComplete="off" />
                <TagsInput label="Tags" description="Tags the OAuth client may use; keys for this server get them" value={tags} onChange={setTags} error={tagsError} />
              </>
            ) : (
              <>
                <PasswordInput
                  label="Access token"
                  placeholder="tskey-api-…"
                  autoComplete="off"
                  value={token}
                  onChange={(e) => setToken(e.currentTarget.value)}
                  error={tokenError}
                  data-autofocus
                />
                <Hint>
                  Settings → Keys → Generate access token. It lasts at most 90 days and acts with the rights of the user who made it; a Network admin's token cannot
                  approve machines.
                </Hint>
              </>
            )}
            <Group justify="flex-end">
              <Button variant="default" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={touched && (!parsed.success || idMismatch)} loading={save.isPending}>
                Check and save
              </Button>
            </Group>
          </Stack>
        </form>
      )}
    </Modal>
  );
}

/** Stores an auth key for re-login. When the API credential cannot read keys, the server cannot read its expiry: the admin may enter it. */
export function AuthKeyDialog({ canReadKeys, onClose }: { canReadKeys: boolean; onClose: () => void }) {
  const cache = useTsCache();
  const [key, setKey] = useState("");
  const [expires, setExpires] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const [refused, setRefused] = useState<{ message: string; checks: TsCheck[] } | null>(null);
  const [saved, setSaved] = useState<TsCredentialSaveResult | null>(null);
  const body = { key, ...(!canReadKeys && expires ? { expiresAt: dayjs(expires).toISOString() } : {}) };
  const parsed = tsAuthKeySchema.safeParse(body);
  const save = useMutation({
    mutationFn: (b: TsAuthKeyBody) => api.put<TsCredentialSaveResult>("/tailscale/credentials/authkey", b),
    meta: { silent: true },
    onSuccess: (r) => {
      setKey("");
      setRefused(null);
      cache.credentials(r.credentials);
      if (r.checks.length > 0 || r.warnings.length > 0) setSaved(r);
      else {
        notifySuccess("Auth key stored.");
        onClose();
      }
    },
    onError: (e) => {
      if (isApiError(e) && e.code === "tailscale_credential") setRefused({ message: e.message, checks: tsChecksOf(e.details) });
      else notifyError(e, "Not saved");
    },
  });
  return (
    <Modal opened onClose={onClose} title="Stored auth key">
      {saved ? (
        <SaveResult result={saved} what="Stored. What the server found:" onClose={onClose} />
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (parsed.success) save.mutate(parsed.data);
          }}
        >
          <Stack gap="sm">
            {refused && <SaveRefused refused={refused} />}
            <PasswordInput
              label="Auth key"
              placeholder="tskey-auth-…"
              autoComplete="off"
              value={key}
              onChange={(e) => setKey(e.currentTarget.value)}
              error={touched || key.trim() !== "" ? (misplacedKey(key, "auth") ?? issueOf(parsed, "key")) : undefined}
              data-autofocus
            />
            {!canReadKeys && (
              <DateInput label="Expires" description="Shown in the admin console under Settings → Keys" value={expires} onChange={setExpires} clearable valueFormat="YYYY-MM-DD" />
            )}
            <Anchor href={TS_KEYS_URL} target="_blank" rel="noreferrer" size="sm">
              <Group gap={4} component="span">
                Open Keys in the admin console <IconExternalLink size={14} />
              </Group>
            </Anchor>
            <Hint>Stored encrypted. It is never shown again.</Hint>
            <Group justify="flex-end">
              <Button variant="default" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" disabled={touched && !parsed.success} loading={save.isPending}>
                Save
              </Button>
            </Group>
          </Stack>
        </form>
      )}
    </Modal>
  );
}

export function confirmTestMint(tags: string[], onConfirm: () => void): void {
  modals.openConfirmModal({
    title: "Mint a test key?",
    children: (
      <Text size="sm">
        This creates a single-use auth key tagged {tags.join(", ")}, the same kind the server uses to log back in, and deletes it at once. Both steps show in
        Tailscale's configuration log.
      </Text>
    ),
    labels: { confirm: "Mint a test key", cancel: "Cancel" },
    onConfirm,
  });
}

/** The checks of a test mint. */
export function showChecks(title: string, checks: TsCheck[]): void {
  const id = modals.open({
    title,
    children: (
      <Stack gap="sm">
        <CheckList checks={checks} />
        {checks.length === 0 && <Text size="sm">No checks were reported.</Text>}
        <Group justify="flex-end">
          <Button onClick={() => modals.close(id)}>Done</Button>
        </Group>
      </Stack>
    ),
  });
}

export function confirmRemoveAccess(onConfirm: () => void): void {
  modals.openConfirmModal({
    title: "Remove Tailscale API access?",
    children: <Text size="sm">The secret is deleted from this server. Revoke it in the Tailscale admin console too.</Text>,
    labels: { confirm: "Remove", cancel: "Cancel" },
    confirmProps: { color: "red" },
    onConfirm,
  });
}

export function confirmRemoveAuthKey(onConfirm: () => void): void {
  modals.openConfirmModal({
    title: "Remove the stored auth key?",
    children: (
      <Text size="sm">The key is deleted from this server, which can then no longer log itself back in with it. Revoke it in the Tailscale admin console too.</Text>
    ),
    labels: { confirm: "Remove", cancel: "Cancel" },
    confirmProps: { color: "red" },
    onConfirm,
  });
}
