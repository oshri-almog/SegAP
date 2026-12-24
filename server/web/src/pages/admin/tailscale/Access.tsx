/*
 * Admin → Tailscale: "Tailscale API access" (an OAuth client or an access token) and "Stored auth key". The
 * server keeps both encrypted and only ever answers with SECRET_MASK and what it knows about them; replacing one
 * means typing the whole new secret. "SegAP network nodes": the tag of the login keys the server creates for
 * routers' per-network Tailscale nodes, and one-off keys.
 */
import { Alert, Anchor, Badge, Button, Group, Select, Stack, Text } from "@mantine/core";
import { IconAlertTriangle, IconExternalLink } from "@tabler/icons-react";
import { SECRET_MASK, TS_KEYS_URL, TS_NODE_TAG, expiryLevel, type TsApiCredentialView, type TsAuthKeyView, type TsCheck, type TsCredentials,
  type TsSettingsPatch, type TsStatus } from "@segap/shared";
import { useMutation, type UseQueryResult } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../../../api/client";
import { notifySuccess, sentence } from "../../../api/errors";
import { InfoAlert, KeyValue, Mono, QueryView, RelativeTime, SectionCard } from "../../../components/common";
import { DASH, formatDateTime } from "../../../lib/format";
import { OneOffKeyButton } from "../../../components/OneOffKey";
import { ApiAccessDialog, AuthKeyDialog, WarningLines, confirmRemoveAccess, confirmRemoveAuthKey, confirmTestMint, showChecks, useTsCache } from "./dialogs";
import { expiryColor } from "./format";

function Badges({ values, color }: { values: string[]; color: string }) {
  if (values.length === 0) return <Text size="sm" c="dimmed">{DASH}</Text>;
  return (
    <Group gap={4}>
      {values.map((v) => (
        <Badge key={v} size="sm" color={color} variant="light" tt="none">
          {v}
        </Badge>
      ))}
    </Group>
  );
}

function ExpiresText({ at }: { at: string | null }) {
  if (!at) return <Text size="sm" c="dimmed">{DASH}</Text>;
  const level = expiryLevel(at, false);
  return (
    <Text size="sm" c={expiryColor(level)}>
      {level === "expired" ? "Expired " : ""}
      {formatDateTime(at)} (<RelativeTime value={at} />)
    </Text>
  );
}

function Saved({ by, at }: { by: string | null; at: string }) {
  return (
    <Text size="sm">
      {by ? `${by}, ` : ""}
      <RelativeTime value={at} />
    </Text>
  );
}

/** A plain string, so KeyValue shows it in the card's small text like the other values. */
function yesNo(v: boolean | null): string {
  return v === null ? "Unknown (could not read it)" : v ? "Yes" : "No";
}

/* ---------------------------------------------------------------- API access */

/** What the credential may do with the tailnet policy file (the access policy's SegAP block), in words. */
export function policyFileText(a: Pick<TsApiCredentialView, "canReadPolicy" | "canWritePolicy">): string {
  if (a.canReadPolicy === undefined && a.canWritePolicy === undefined) return "Unknown (the server did not say)";
  if (a.canWritePolicy) return "Reads and writes it: the access policy writes its SegAP block there";
  if (a.canReadPolicy) return "Reads it, can't write it: the access policy shows its block for copying (add Policy File: Write to write it)";
  return "No access: the access policy can't read or write its block (add Policy File: Write)";
}

/** No API access stored: what it adds. */
function ApiAccessNone({ onAdd }: { onAdd: () => void }) {
  return (
    <Stack gap="sm">
      <Text size="sm">
        Without API access this page still shows this server's status and the machines it can see. With it you can also see machines waiting for approval;
        approve, rename and remove machines; turn key expiry off; let this server log itself back in; and let the access policy write its block in the tailnet
        policy file.
      </Text>
      <Group>
        <Button onClick={onAdd}>Add API access…</Button>
      </Group>
    </Stack>
  );
}

function ApiAccessSet({ a, onReplace }: { a: TsApiCredentialView; onReplace: () => void }) {
  const cache = useTsCache();
  const remove = useMutation({
    mutationFn: () => api.del<TsCredentials>("/tailscale/credentials/api"),
    onSuccess: (c) => {
      cache.credentials(c);
      notifySuccess("Tailscale API access removed. Revoke it in the Tailscale admin console too.");
    },
  });
  const testMint = useMutation({
    mutationFn: () => api.post<{ checks: TsCheck[] }>("/tailscale/credentials/api/test-mint", {}),
    onSuccess: (r) => showChecks("Test key", r.checks),
  });
  const tags = a.tags.join(", ");
  const part = (ok: boolean, text: string) => (
    <Text span inherit c={ok ? undefined : "dimmed"} td={ok ? undefined : "line-through"}>
      {text}
    </Text>
  );
  return (
    <Stack gap="sm">
      <KeyValue
        labelWidth={110}
        items={[
          ["Kind", a.kind === "oauth" ? "OAuth client" : "Access token"],
          [a.kind === "oauth" ? "Client ID" : "Key ID", <Mono>{a.id}</Mono>],
          ["Secret", <Mono>{SECRET_MASK}</Mono>],
          ["Scopes", <Badges values={a.scopes} color="blue" />],
          ["Tags", <Badges values={a.tags} color="violet" />],
          a.kind === "token" && ["Expires", <ExpiresText at={a.expiresAt} />],
          [
            "Can",
            <Text size="sm">
              {part(a.canRead, "read machines")} · {part(a.canAct, "approve, rename, remove")} · {part(a.canMint, "log this server back in")}
            </Text>,
          ],
          [
            "Policy file",
            <Text size="sm">
              {policyFileText(a)}
            </Text>,
          ],
          ["Saved", <Saved by={a.savedBy} at={a.savedAt} />],
          ["Last used", <RelativeTime value={a.lastOkAt} />],
        ]}
      />
      {a.canMint && (
        <InfoAlert color="gray">
          Whoever has this client can add machines to your tailnet that skip device approval and carry {tags}, and can approve, re-tag or remove machines. Give{" "}
          {tags} no access to other machines in your access policy (README → Tailscale API access). If this server is ever compromised, delete the client in the
          admin console (Settings → Trust credentials) and check its configuration log for keys it created.
        </InfoAlert>
      )}
      {a.lastError && (
        <Text size="sm" c="red">
          Last error: {sentence(a.lastError)}
        </Text>
      )}
      <Group gap="xs">
        <Button variant="default" onClick={onReplace}>
          Replace…
        </Button>
        {a.canMint && (
          <Button variant="default" loading={testMint.isPending} onClick={() => confirmTestMint(a.tags, () => testMint.mutate())}>
            Test key minting…
          </Button>
        )}
        <Button color="red" variant="outline" loading={remove.isPending} onClick={() => confirmRemoveAccess(() => remove.mutate())}>
          Remove…
        </Button>
      </Group>
    </Stack>
  );
}

/** The dialog stays where it is in the tree while saving changes what the card shows (it keeps its result). */
function ApiAccessBody({ creds }: { creds: TsCredentials }) {
  const [editing, setEditing] = useState(false);
  return (
    <>
      {creds.api ? <ApiAccessSet a={creds.api} onReplace={() => setEditing(true)} /> : <ApiAccessNone onAdd={() => setEditing(true)} />}
      {editing && <ApiAccessDialog onClose={() => setEditing(false)} />}
    </>
  );
}

export function AccessCard({ query }: { query: UseQueryResult<TsCredentials> }) {
  return (
    <SectionCard title="Tailscale API access">
      <QueryView query={query}>{(c) => <ApiAccessBody creds={c} />}</QueryView>
    </SectionCard>
  );
}

/* ---------------------------------------------------------------- SegAP network nodes */

function NodeKeysBody({ creds }: { creds: TsCredentials }) {
  const cache = useTsCache();
  const save = useMutation({
    mutationFn: (p: TsSettingsPatch) => api.patch<TsCredentials>("/tailscale/settings", p),
    onSuccess: (c) => {
      cache.credentials(c);
      notifySuccess(c.settings.nodeTag ? `Keys for SegAP network nodes now carry ${c.settings.nodeTag}.` : "Keys for SegAP network nodes carry the default tag.");
    },
  });
  const nk = creds.nodeKeys ?? { tag: null, source: null, canMint: false, reason: "The server did not say whether it can create keys" };
  const tags = [...new Set([...(creds.api?.tags ?? []), TS_NODE_TAG, ...(creds.settings.nodeTag ? [creds.settings.nodeTag] : [])])];
  // never the client's other tags by default: without tag:segap-node on the client, an admin chooses one
  const fallback = creds.api?.tags.includes(TS_NODE_TAG) ? TS_NODE_TAG : null;
  return (
    <Stack gap="sm">
      <Text size="sm">
        Login keys the server creates for a router's per-network Tailscale nodes (automatic login, "Log in automatically") and one-off
        keys: single use, pre-approved, 1 hour.
      </Text>
      <KeyValue
        items={[
          ["Nodes get", nk.tag ? <Badge key="t" variant="light" color="grape" tt="none">{nk.tag}</Badge> : DASH],
          ["Creates keys", nk.canMint ? "yes" : "no"],
        ]}
      />
      {nk.reason && (
        <Alert color={nk.canMint ? "yellow" : "gray"} variant="light" icon={<IconAlertTriangle size={18} />}>
          {nk.reason}
        </Alert>
      )}
      <Group gap="sm" align="flex-end" wrap="wrap">
        <Select
          label="Tag for SegAP network nodes"
          description="The OAuth client may give its own tags, or tags they own (tagOwners in the access policy). This server's own tag makes router nodes share its identity."
          data={[{ value: "", label: fallback ? `Default (${fallback})` : `Default (${TS_NODE_TAG}, once the OAuth client carries it)` }, ...tags.map((t) => ({ value: t, label: t }))]}
          value={creds.settings.nodeTag ?? ""}
          onChange={(v) => save.mutate({ nodeTag: v ? v : null })}
          allowDeselect={false}
          disabled={save.isPending}
          w={300}
        />
        <OneOffKeyButton nodeKeys={nk} size="sm" />
      </Group>
    </Stack>
  );
}

export function NodeKeysCard({ query }: { query: UseQueryResult<TsCredentials> }) {
  return (
    <SectionCard title="SegAP network nodes">
      <QueryView query={query}>{(c) => <NodeKeysBody creds={c} />}</QueryView>
    </SectionCard>
  );
}

/* ---------------------------------------------------------------- stored auth key */

/** No stored key: not needed with an OAuth client that mints keys; otherwise how to make one. */
function AuthKeyNone({ canMint, onAdd }: { canMint: boolean; onAdd: () => void }) {
  if (canMint) {
    return (
      <Stack gap="sm">
        <Text size="sm" c="dimmed">
          Not needed: the OAuth client mints a fresh single-use key whenever this server must log in again.
        </Text>
        <Group>
          <Button variant="subtle" onClick={onAdd}>
            Store a fallback key…
          </Button>
        </Group>
      </Stack>
    );
  }
  return (
    <Stack gap="sm">
      <Text size="sm">
        A reusable, pre-approved auth key lets this server log itself back in after its key expires or its Tailscale state is reset. Create one in the admin
        console: Settings → Keys → Generate auth key, with Reusable on, Ephemeral off, Pre-approved on and Tags tag:segap-mgmt. It lasts at most 90 days. Like an
        OAuth client, it can add a pre-approved machine to your tailnet: keep tag:segap-mgmt's access narrow.
      </Text>
      <Group gap="md">
        <Button onClick={onAdd}>Store an auth key…</Button>
        <Anchor href={TS_KEYS_URL} target="_blank" rel="noreferrer" size="sm">
          <Group gap={4} component="span">
            Keys in the admin console <IconExternalLink size={14} />
          </Group>
        </Anchor>
      </Group>
    </Stack>
  );
}

function AuthKeySet({ k, onReplace }: { k: TsAuthKeyView; onReplace: () => void }) {
  const cache = useTsCache();
  const remove = useMutation({
    mutationFn: () => api.del<TsCredentials>("/tailscale/credentials/authkey"),
    onSuccess: (c) => {
      cache.credentials(c);
      notifySuccess("The stored auth key is removed.");
    },
  });
  return (
    <Stack gap="sm">
      <KeyValue
        labelWidth={110}
        items={[
          ["Key ID", <Mono>{k.keyId}</Mono>],
          ["Expires", <ExpiresText at={k.expiresAt} />],
          ["Reusable", yesNo(k.reusable)],
          ["Pre-approved", yesNo(k.preauthorized)],
          ["Ephemeral", yesNo(k.ephemeral)],
          ["Tags", k.tags === null ? "Unknown (could not read it)" : <Badges values={k.tags} color="violet" />],
          ["Saved", <Saved by={k.savedBy} at={k.savedAt} />],
          [
            "Last used",
            k.lastUsedAt ? (
              <Text size="sm">
                <RelativeTime value={k.lastUsedAt} />
                {k.lastResult ? `: ${k.lastResult}` : ""}
              </Text>
            ) : (
              "Never"
            ),
          ],
        ]}
      />
      <WarningLines warnings={k.warnings} />
      {k.failed && (
        <Alert color="red" variant="light" icon={<IconAlertTriangle size={18} />}>
          This key was refused <RelativeTime value={k.lastUsedAt} />: {k.lastResult ?? "no reason given"}. It will not be tried again until you replace it.
        </Alert>
      )}
      <Group gap="xs">
        <Button variant="default" onClick={onReplace}>
          Replace…
        </Button>
        <Button color="red" variant="outline" loading={remove.isPending} onClick={() => confirmRemoveAuthKey(() => remove.mutate())}>
          Remove…
        </Button>
      </Group>
    </Stack>
  );
}

function AuthKeyBody({ creds, status }: { creds: TsCredentials; status: TsStatus | undefined }) {
  const [editing, setEditing] = useState(false);
  const canMint = status?.api.canMint ?? creds.api?.canMint ?? false;
  // reading a key's expiry needs Keys access (an OAuth client with only Devices cannot)
  const canReadKeys = creds.api?.canReadKeys ?? false;
  return (
    <>
      {creds.authKey ? <AuthKeySet k={creds.authKey} onReplace={() => setEditing(true)} /> : <AuthKeyNone canMint={canMint} onAdd={() => setEditing(true)} />}
      {editing && <AuthKeyDialog canReadKeys={canReadKeys} onClose={() => setEditing(false)} />}
    </>
  );
}

export function AuthKeyCard({ query, status }: { query: UseQueryResult<TsCredentials>; status: TsStatus | undefined }) {
  return (
    <SectionCard title="Stored auth key">
      <QueryView query={query}>{(c) => <AuthKeyBody creds={c} status={status} />}</QueryView>
    </SectionCard>
  );
}
