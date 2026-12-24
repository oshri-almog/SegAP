/*
 * Whether the phone a unit is reached through is approved for it (NodeSummary.via.approved), and the admin action
 * that approves it (PATCH /nodes/:id { approveVia: true, viaDeviceId }: the phone the admin was shown, which the
 * server approves also when another phone took the route since). Any enrolled phone can report that it reaches a unit,
 * so the server sends a unit's login, reads its configuration and makes changes only through phones approved for
 * it; through any other phone it refuses with 403 node_unapproved. A phone that is not approved gets the unit's
 * route only while no approved phone that reaches the unit is online, so `approved` false (and the approve action)
 * shows only then; an approved phone takes the route back at its next report.
 */
import { Alert, Badge, Button, Group, Stack, Text, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconShieldCheck, IconShieldExclamation } from "@tabler/icons-react";
import type { NodeSummary } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, seg } from "../../api/client";
import { notifyError, notifySuccess } from "../../api/errors";
import { qk } from "../../api/hooks";
import { useRole } from "../../auth/roles";

/** The phone reaching [node] is known not to be approved for it (`approved` false; missing = an older server). */
export function viaUnapproved(node: Pick<NodeSummary, "via">): boolean {
  return node.via?.approved === false;
}

/** Why a change or action through [node]'s phone would be refused, or null. */
export function unapprovedReason(node: Pick<NodeSummary, "via">): string | null {
  return viaUnapproved(node) ? `The phone it is reached through (${node.via!.deviceName}) is not approved for this unit` : null;
}

export function ApprovalBadge({ node }: { node: Pick<NodeSummary, "via"> }) {
  if (!node.via || node.via.approved === undefined) return null;
  return node.via.approved ? (
    <Tooltip label="Approved for this unit: the server sends its login and changes through this phone" withArrow multiline w={260}>
      <Badge size="xs" variant="light" color="teal" leftSection={<IconShieldCheck size={10} />}>
        approved
      </Badge>
    </Tooltip>
  ) : (
    <Tooltip
      label="Not approved for this unit: the server sends it no login and refuses changes and actions through it. It carries the unit only while no approved phone that reaches the unit is online."
      withArrow
      multiline
      w={260}
    >
      <Badge size="xs" variant="light" color="orange" leftSection={<IconShieldExclamation size={10} />}>
        not approved
      </Badge>
    </Tooltip>
  );
}

/** The phone the admin is asked about: the one named in the confirmation, which is the one approved. */
interface ShownPhone {
  deviceId: string;
  deviceName: string;
}

function useApproveVia(node: NodeSummary) {
  const qc = useQueryClient();
  return useMutation({
    // the server approves exactly this phone, also when another phone took the route since the page showed it
    mutationFn: (phone: ShownPhone) =>
      api.patch<{ node: NodeSummary }>(`/nodes/${seg(node.id)}`, { approveVia: true, viaDeviceId: phone.deviceId }),
    meta: { silent: true },
    onSuccess: (_r, phone) => {
      notifySuccess(`${phone.deviceName} is approved for ${node.name}.`, "Phone approved");
      void qc.invalidateQueries({ queryKey: ["nodes"] });
      void qc.invalidateQueries({ queryKey: qk.nodeConfigAll(node.id) });
    },
    // a 400 says why (a phone removed meanwhile, or one that never reached the unit), in the server's words
    onError: (e) => notifyError(e, "Phone not approved"),
  });
}

/**
 * The admin's approval of a phone that is approved for [node] only because it reached it first (via.adminApproved
 * false): pairing exchanges the unit's key through that phone, so it goes only through a phone an admin approved.
 */
export function ApproveForPairingButton({ node }: { node: NodeSummary }) {
  const { isAdmin } = useRole();
  const approve = useApproveVia(node);
  if (!isAdmin || !node.via || node.via.adminApproved !== false || node.via.approved === false) return null;
  const phone = node.via.deviceName;
  const confirm = () => {
    const shown: ShownPhone = { deviceId: node.via!.deviceId, deviceName: phone };
    modals.openConfirmModal({
      title: `Approve ${phone} for pairing ${node.name}?`,
      children: (
        <Stack gap="sm">
          <Text size="sm">
            {phone} is approved for {node.name} only because it was the first phone to reach it. Pairing exchanges the unit's key with this server
            through {phone}, so it goes only through a phone an admin approved: a phone in the middle could otherwise pair the unit with itself.
          </Text>
          <Text size="sm">Approve it only if {phone} is one of your phones and is meant to reach this unit. The approval is for this unit only.</Text>
        </Stack>
      ),
      labels: { confirm: "Approve phone", cancel: "Cancel" },
      confirmProps: { color: "orange" },
      onConfirm: () => approve.mutate(shown),
    });
  };
  return (
    <Button variant="default" leftSection={<IconShieldCheck size={16} />} loading={approve.isPending} onClick={confirm}>
      Approve {phone} for pairing
    </Button>
  );
}

/** The unit page's notice when its phone is not approved, with the admin's "approve" action. */
export function UnapprovedPhoneAlert({ node }: { node: NodeSummary }) {
  const { isAdmin } = useRole();
  const approve = useApproveVia(node);
  if (!viaUnapproved(node)) return null;
  const phone = node.via!.deviceName;

  // the phone shown now: what the dialog names is what is approved, whatever the page shows by the time it is confirmed
  const confirm = () => {
    const shown: ShownPhone = { deviceId: node.via!.deviceId, deviceName: phone };
    modals.openConfirmModal({
      title: `Approve ${phone} for ${node.name}?`,
      children: (
        <Stack gap="sm">
          <Text size="sm">
            Any enrolled phone can report that it reaches a unit, so the server trusts only the phones approved for it. Once
            approved, {phone} is trusted with {node.name}: the server sends it the unit's admin login, reads the unit's
            configuration through it, and sends changes and actions (restart, firmware, BASE order) through it.
          </Text>
          <Text size="sm">
            {node.name} is reached through {phone} only because no approved phone that reaches it is online now. If such a
            phone is just away for a while, you don't need to approve {phone}: the unit goes back to the approved phone at its
            next report.
          </Text>
          <Text size="sm">
            Approve it only if {phone} is one of your phones and is meant to reach this unit. The approval is for this unit
            only; to trust a phone with every unit of a site, put the phone and the units in the same site (Admin → Sites).
          </Text>
        </Stack>
      ),
      labels: { confirm: "Approve phone", cancel: "Cancel" },
      confirmProps: { color: "orange" },
      onConfirm: () => approve.mutate(shown),
    });
  };

  return (
    <Alert color="orange" variant="light" icon={<IconShieldExclamation size={18} />} title="The phone this unit is reached through is not approved for it">
      <Stack gap="xs">
        <Text size="sm">
          {node.name} is reached through {phone} now, which is not approved for it. Until it is, the server sends that phone no
          login for the unit, does not read the unit's configuration through it, and refuses every change and action through
          it. Its status and telemetry still come through it.
        </Text>
        <Text size="sm">
          This happens only while no phone approved for {node.name} that reaches it is online: as soon as one reports the unit,
          the unit is reached through that phone and this notice goes away.
        </Text>
        <Text size="sm">
          A phone is approved for a unit when it was the first to reach it, when an admin approves it here, or when it is in
          the unit's site or in the same site as an approved phone.
        </Text>
        {isAdmin ? (
          <Group>
            <Button size="xs" color="orange" leftSection={<IconShieldCheck size={14} />} loading={approve.isPending} onClick={confirm}>
              Approve this phone for this unit
            </Button>
          </Group>
        ) : (
          <Text size="sm" c="dimmed">
            Ask an admin to approve it on this page, or to put the phone and the unit in the same site.
          </Text>
        )}
      </Stack>
    </Alert>
  );
}
