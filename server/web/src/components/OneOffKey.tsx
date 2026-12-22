/*
 * "Create a one-off login key" (admins): a single-use, pre-approved Tailscale auth key that expires after 1 h,
 * created by the server through its Tailscale API access (POST /tailscale/keys/one-off) and shown once, e.g. to
 * paste into LuCI → SegAP for a router's network node before the router is connected to this server. The page never
 * keeps it: closing the dialog forgets it.
 */
import { Alert, Button, Code, Group, Modal, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { IconKey } from "@tabler/icons-react";
import type { TsNodeKeys, TsOneOffKey } from "@segap/shared";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api/client";
import { ErrorAlert, Hint, CopyIcon } from "./common";
import { formatDateTime } from "../lib/format";

export function OneOffKeyButton({ nodeKeys, description, size = "xs", label = "Create a one-off login key" }: {
  nodeKeys: TsNodeKeys | null | undefined;
  /** The key's description in the admin console (letters, digits, dashes and spaces). */
  description?: string;
  size?: string;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const can = !!nodeKeys?.canMint;
  return (
    <>
      <Tooltip label={nodeKeys?.reason ?? "Checking what the server's Tailscale API access can do…"} disabled={can} multiline maw={320} withArrow>
        <Button size={size} variant="default" leftSection={<IconKey size={14} />} disabled={!can} onClick={() => setOpen(true)}>
          {label}
        </Button>
      </Tooltip>
      {open && <OneOffKeyModal tag={nodeKeys?.tag ?? null} description={description} onClose={() => setOpen(false)} />}
    </>
  );
}

function OneOffKeyModal({ tag, description, onClose }: { tag: string | null; description?: string; onClose: () => void }) {
  const [desc, setDesc] = useState(description ?? "segap one-off key");
  const create = useMutation({
    mutationFn: () => api.post<TsOneOffKey>("/tailscale/keys/one-off", { description: desc.trim() || undefined }),
    meta: { silent: true },
  });
  const k = create.data;
  return (
    <Modal opened onClose={onClose} title="One-off Tailscale login key" size="lg">
      <Stack gap="sm">
        {!k ? (
          <>
            <Text size="sm">
              The server creates a single-use, pre-approved key{tag ? ` tagged ${tag}` : ""} that expires in 1 hour. It is shown here once and
              never stored: paste it where the node logs in (LuCI → SegAP → the network's Tailscale), then close this dialog.
            </Text>
            <TextInput label="Description in the admin console" value={desc} onChange={(e) => setDesc(e.currentTarget.value)} maxLength={50} />
            {create.error && <ErrorAlert error={create.error} title="No key created" />}
            <Group justify="flex-end">
              <Button variant="default" onClick={onClose}>
                Cancel
              </Button>
              <Button leftSection={<IconKey size={16} />} loading={create.isPending} onClick={() => create.mutate()}>
                Create the key
              </Button>
            </Group>
          </>
        ) : (
          <>
            <Alert color="yellow" variant="light" title="Copy it now">
              This key is shown once. Anyone who has it can add one machine to your tailnet until it is used or expires.
            </Alert>
            <Group gap="xs" wrap="nowrap">
              <Code block style={{ flex: 1, wordBreak: "break-all" }} data-testid="one-off-key">
                {k.key}
              </Code>
              <CopyIcon value={k.key} />
            </Group>
            <Hint>
              Key {k.id} · {k.tags.join(", ")} · single use, pre-approved · expires {formatDateTime(k.expiresAt)}
            </Hint>
            <Group justify="flex-end">
              <Button onClick={onClose}>Done</Button>
            </Group>
          </>
        )}
      </Stack>
    </Modal>
  );
}
