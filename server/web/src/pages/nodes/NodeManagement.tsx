/*
 * A unit's signed management (HaLowRouter 1.9, NodeSummary.mgmt / manage): whether it can be managed signed, paired
 * or not and with which key, what the unit itself says, its parent-pairing window, and how admin calls go now. Admins
 * pair it (POST /nodes/:id/pair: only through a phone an admin approved for it), prepare the RC32 on a phone's USB over
 * its console (POST /nodes/:id/prepare), set a new random admin password (POST /nodes/:id/login) and unpair it (POST
 * /nodes/:id/unpair, the unit's name typed). The approve-phone action is the existing one (NodeTrust.tsx).
 */
import { Badge, Button, Checkbox, Group, Modal, Stack, Switch, Text, TextInput, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconKey, IconLink, IconLinkOff, IconShieldCheck, IconUsb } from "@tabler/icons-react";
import { ownsPath, type NodePairResult, type NodePrepareResult, type NodeSummary } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, seg } from "../../api/client";
import { notifyError, notifySuccess } from "../../api/errors";
import { qk } from "../../api/hooks";
import { useRole } from "../../auth/roles";
import { InfoAlert, KeyValue, RelativeTime, SectionCard } from "../../components/common";
import { DASH, formatDuration } from "../../lib/format";
import { ApproveForPairingButton } from "./NodeTrust";

/** How admin calls go now, as a badge. */
export function ManagePathBadge({ node }: { node: Pick<NodeSummary, "manage"> }) {
  const p = node.manage?.path;
  if (p === "signed") {
    return (
      <Tooltip label="Admin calls are signed with the unit's own key (HaLowRouter 1.9): admitted from any address, answers checked" withArrow multiline w={260}>
        <Badge size="sm" variant="light" color="teal" leftSection={<IconShieldCheck size={11} />}>
          signed
        </Badge>
      </Tooltip>
    );
  }
  if (p === "basic") {
    return (
      <Tooltip label="Admin calls use the unit's admin login (a board on a phone's USB, or remote admin on)" withArrow multiline w={260}>
        <Badge size="sm" variant="light" color="gray">
          login
        </Badge>
      </Tooltip>
    );
  }
  return null;
}

function useInvalidate(node: NodeSummary) {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: ["nodes"] });
    void qc.invalidateQueries({ queryKey: qk.nodeConfigAll(node.id) });
    void qc.invalidateQueries({ queryKey: qk.nodeHistory(node.id) });
  };
}

function UnpairDialog({ node, onClose }: { node: NodeSummary; onClose: () => void }) {
  const [typed, setTyped] = useState("");
  const [forgetOnly, setForgetOnly] = useState(false);
  const invalidate = useInvalidate(node);
  const unpair = useMutation({
    mutationFn: () => api.post<{ node: NodeSummary }>(`/nodes/${seg(node.id)}/unpair`, { confirm: typed.trim(), forgetOnly }),
    meta: { silent: true },
    onSuccess: () => {
      notifySuccess(forgetOnly ? `The server forgot ${node.name}'s key.` : `${node.name} is unpaired.`, "Unpaired");
      invalidate();
      onClose();
    },
    onError: (e) => notifyError(e, "Not unpaired"),
  });
  return (
    <Modal opened onClose={onClose} title={`Unpair ${node.name}?`}>
      <Stack gap="sm">
        <Text size="sm">
          The unit erases its management key and the server forgets it. Until it is paired again, the server can manage it only with its admin
          login, which a station takes from its uplink side only with remote admin on.
        </Text>
        <Checkbox
          label="Only forget the server's key (the unit was reset or replaced: it is not asked)"
          checked={forgetOnly}
          onChange={(e) => setForgetOnly(e.currentTarget.checked)}
        />
        <TextInput label={`Type the unit's name (${node.name}) to confirm`} value={typed} onChange={(e) => setTyped(e.currentTarget.value)} data-autofocus />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button color="red" leftSection={<IconLinkOff size={16} />} disabled={typed.trim() !== node.name} loading={unpair.isPending} onClick={() => unpair.mutate()}>
            Unpair
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

export function NodeManagement({ node }: { node: NodeSummary }) {
  const { isAdmin } = useRole();
  const invalidate = useInvalidate(node);
  const [unpairing, setUnpairing] = useState(false);
  const [setLogin, setSetLogin] = useState(true);
  const m = node.mgmt;
  const pair = useMutation({
    mutationFn: () => api.post<NodePairResult>(`/nodes/${seg(node.id)}/pair`, { setLogin }),
    meta: { silent: true },
    onSuccess: (r) => {
      notifySuccess(r.message, `${node.name} is paired`);
      invalidate();
    },
    onError: (e) => notifyError(e, "Not paired"),
  });
  const prepare = useMutation({
    mutationFn: () => api.post<NodePrepareResult>(`/nodes/${seg(node.id)}/prepare`, {}),
    meta: { silent: true },
    onSuccess: (r) => {
      notifySuccess(r.message, `${node.name} was prepared`);
      invalidate();
    },
    onError: (e) => notifyError(e, "Not prepared"),
  });
  const rotate = useMutation({
    mutationFn: () => api.post<{ message: string }>(`/nodes/${seg(node.id)}/login`, { confirm: true }),
    meta: { silent: true },
    onSuccess: (r) => {
      notifySuccess(r.message, "New admin password");
      invalidate();
    },
    onError: (e) => notifyError(e, "Not changed"),
  });

  if (!m) return null;
  const viaReady = !!node.via && node.online;
  const adminApproved = node.via?.adminApproved !== false;
  const pairBlocked = !viaReady ? "The unit and its phone must be online"
    : !adminApproved ? `${node.via!.deviceName} was approved for this unit only because it reached it first: an admin approves it for pairing first (Approve ${node.via!.deviceName} for pairing, below)`
    : node.via?.signs === false ? `${node.via!.deviceName} can't relay signed calls yet (update SegAP there)`
    : null;
  const wifiOwned = ownsPath(node.owns?.parts ?? [], "wifi.ap_pass");
  const confirmPrepare = () =>
    modals.openConfirmModal({
      title: `Prepare ${node.name} for management?`,
      children: (
        <Text size="sm">
          {node.via?.deviceName} runs the board's console over USB: it pairs the board with this server (HaLowRouter 1.9), sets a new random admin
          password{wifiOwned ? "" : " and a new random rescue Wi-Fi password"} (the server keeps {wifiOwned ? "it" : "both"}, encrypted), and turns on automatic firmware
          updates. {node.via?.deviceName} sees what is new on the way.{wifiOwned ? ` Its Wi-Fi password stays: ${node.owns!.deviceName} sets it.` : ""}
        </Text>
      ),
      labels: { confirm: "Prepare", cancel: "Cancel" },
      onConfirm: () => prepare.mutate(),
    });
  const confirmRotate = () =>
    modals.openConfirmModal({
      title: `New admin password for ${node.name}?`,
      children: (
        <Text size="sm">
          The server sets a new random admin password on the unit, sent encrypted, with a revert timer: once it reads the change back it confirms it
          and uses the new password. The unit's own web UI then needs it too (admins see it with "Show secrets" in the configuration).
        </Text>
      ),
      labels: { confirm: "Set a new password", cancel: "Cancel" },
      onConfirm: () => rotate.mutate(),
    });

  return (
    <SectionCard title="Management" actions={<ManagePathBadge node={node} />}>
      <Stack gap="sm">
        <KeyValue
          items={[
            ["Signed management", m.capable ? (m.caps ? `yes (api ${m.caps.api})` : "yes") : "no (firmware before 1.9)"],
            ["Paired", m.paired ? <Group key="p" gap={6}><Badge size="sm" color="teal" variant="light">paired</Badge><Text size="sm" ff="monospace">{m.kid}</Text></Group> : "no"],
            m.pairedAt ? ["Paired since", <RelativeTime key="t" value={m.pairedAt} />] : null,
            m.unit ? ["The unit says", `${m.unit.paired ? `paired${m.unit.kid ? ` (${m.unit.kid})` : ""}` : "not paired"}`] : null,
            m.parentPair && !m.paired ? ["Pairing over HaLow", m.parentPair.open ? `open for ${formatDuration(m.parentPair.remainingS)}` : m.parentPair.enabled ? "closed (30 minutes after a boot)" : "off on the unit"] : null,
            m.authFail ? ["Refused signatures", String(m.authFail)] : null,
            m.defaultPass !== null ? ["Admin password", m.defaultPass ? <Text key="d" size="sm" c="orange">factory default</Text> : "set"] : null,
            ["Admin calls", node.manage?.path === "signed" ? "signed with the unit's key" : node.manage?.path === "basic" ? "with the unit's admin login" : node.manage?.message ?? DASH],
          ]}
        />
        {node.manage?.path === "basic" && node.manage.reason && <InfoAlert color="blue">{node.manage.message}</InfoAlert>}
        {isAdmin && m.capable && (
          <Stack gap="xs">
            {!m.paired || node.manage?.reason === "key_mismatch" ? (
              <>
                <Switch label="Replace the factory admin password with a random one (if the unit still has it)" checked={setLogin} onChange={(e) => setSetLogin(e.currentTarget.checked)} />
                <Group gap="sm">
                  <Tooltip label={pairBlocked ?? ""} disabled={!pairBlocked} withArrow multiline w={300}>
                    <Button leftSection={<IconLink size={16} />} onClick={() => pair.mutate()} loading={pair.isPending} disabled={!!pairBlocked}>
                      Pair with this server
                    </Button>
                  </Tooltip>
                  {node.usbAttached && node.via?.usbPair && (
                    <Button variant="default" leftSection={<IconUsb size={16} />} onClick={confirmPrepare} loading={prepare.isPending} disabled={!!pairBlocked}>
                      Prepare over USB
                    </Button>
                  )}
                </Group>
              </>
            ) : (
              <Group gap="sm">
                <Button variant="default" leftSection={<IconKey size={16} />} onClick={confirmRotate} loading={rotate.isPending} disabled={node.manage?.path !== "signed"}>
                  New admin password
                </Button>
                <Button variant="light" color="red" leftSection={<IconLinkOff size={16} />} onClick={() => setUnpairing(true)}>
                  Unpair
                </Button>
              </Group>
            )}
            {!adminApproved && (
              <Group gap="sm">
                <ApproveForPairingButton node={node} />
              </Group>
            )}
            {!adminApproved && (
              <Text size="xs" c="dimmed">
                Pairing exchanges the key through {node.via?.deviceName}: an actively malicious phone could sit in the middle, so it goes only through a
                phone an admin approved for the unit.
              </Text>
            )}
          </Stack>
        )}
        {!isAdmin && m.capable && !m.paired && <Text size="sm" c="dimmed">An admin pairs this unit with the server.</Text>}
        {isAdmin && !m.capable && node.usbAttached && node.via?.usbPair && (
          <Group>
            <Button variant="default" leftSection={<IconUsb size={16} />} onClick={confirmPrepare} loading={prepare.isPending} disabled={!!pairBlocked}>
              Prepare over USB
            </Button>
          </Group>
        )}
      </Stack>
      {unpairing && <UnpairDialog node={node} onClose={() => setUnpairing(false)} />}
    </SectionCard>
  );
}
