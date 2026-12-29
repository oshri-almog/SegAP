/*
 * The passwords of SegAP's two accounts on Linux boards: the card on a board's page (everybody sees the state, admins
 * set and cancel), and the dialog that sets them on one or several boards. Generated passwords are shown there once, so
 * the dialog belongs to the page and not to anything that goes away when a read fails.
 */
import { Alert, Box, Button, Checkbox, Code, CopyButton, Group, Modal, ScrollArea, Stack, Table, Text } from "@mantine/core";
import { IconAlertTriangle, IconCheck, IconCopy, IconKey } from "@tabler/icons-react";
import { LINUX_PASSWORD_BOARDS_MAX, LINUX_PASSWORD_MIN, LINUX_USERS, type DeviceSummary, type LinuxBoardView, type LinuxPasswordItem, type LinuxPasswordsResult, type LinuxUser } from "@segap/shared";
import { useState } from "react";
import { useCancelLinuxPassword, useLinuxBoard, useSetLinuxPasswords } from "../../api/linuxPasswords";
import { useRole } from "../../auth/roles";
import { CopyIcon, ErrorAlert, Hint, SectionCard } from "../../components/common";
import { LinuxPasswordFields } from "../../components/LinuxPasswordFields";
import { LINUX_USER_USE, canSet, choicesBody, emptyChoices, passwordText, passwordsText, requestText, type StateText } from "../../lib/linuxUsers";

export type SetLinuxPassword = (board: LinuxBoardView, user: LinuxUser) => void;

const Line = ({ s }: { s: StateText }) => <Text size="sm" c={s.color}>{s.text}</Text>;

/** Nothing on phones and OpenWrt routers. [onSet]: opens the page's LinuxPasswordsDialog. */
export function LinuxPasswordsCard({ device, onSet }: { device: DeviceSummary; onSet: SetLinuxPassword }) {
  const q = useLinuxBoard(device.id);
  const { isAdmin } = useRole();
  const cancel = useCancelLinuxPassword(device.id);
  if (q.isError && q.data === undefined) return <SectionCard title="SegAP passwords on this board"><ErrorAlert error={q.error} onRetry={() => void q.refetch()} /></SectionCard>;
  const b = q.data;
  if (!b) return null;
  return (
    <SectionCard title="SegAP passwords on this board">
      <Stack gap="md">
        {LINUX_USERS.map((u) => {
          const v = b.users[u];
          const req = requestText(v, b.online, b.support);
          const failed = v.request?.state === "failed";
          return (
            <Group key={u} justify="space-between" align="flex-start" gap="xs" wrap="wrap" data-testid={`linux-${u}`}>
              <Box style={{ flex: "1 1 260px", minWidth: 0 }}>
                <Text size="sm" fw={600} ff="monospace">{u}</Text>
                <Text size="xs" c="dimmed">{LINUX_USER_USE[u]}</Text>
                <Line s={passwordText(u, v, b.support)} />
                {req && <Line s={req} />}
              </Box>
              {isAdmin && (
                <Group gap={6}>
                  {v.request && (
                    <Button size="xs" variant="default" loading={cancel.isPending && cancel.variables === u} onClick={() => cancel.mutate(u)}>
                      {failed ? "Dismiss" : "Cancel"}
                    </Button>
                  )}
                  {canSet(v) && (
                    <Button size="xs" variant={failed ? "filled" : "light"} leftSection={<IconKey size={14} />} onClick={() => onSet(b, u)}>
                      {failed ? "Set again" : "Set password"}
                    </Button>
                  )}
                </Group>
              )}
            </Group>
          );
        })}
        <Hint>These accounts open only SegAP on the board, no shell. The newest change wins, here or on the board; the server never sets a password again by itself.</Hint>
      </Stack>
    </SectionCard>
  );
}

/** One board ([user]: that account), or a choice among [boards]. */
export function LinuxPasswordsDialog({ boards, user, onClose }: { boards: LinuxBoardView[]; user?: LinuxUser; onClose: () => void }) {
  const several = !user;
  const users = user ? [user] : LINUX_USERS;
  const usable = boards.filter((b) => users.some((u) => canSet(b.users[u])));
  const [picked, setPicked] = useState<string[]>(several ? [] : usable.map((b) => b.deviceId));
  const [form, setForm] = useState(() => emptyChoices(user ? { [user]: "generate" } : { segapduser: "generate" }));
  const send = useSetLinuxPasswords();
  const body = choicesBody(form, LINUX_PASSWORD_MIN);
  const tooMany = picked.length > LINUX_PASSWORD_BOARDS_MAX;
  const same = picked.length > 1 && users.some((u) => form[u].mode === "typed");
  const title = several ? "Set SegAP passwords" : `${user} on ${boards[0]?.deviceName ?? "the board"}`;
  // the generated passwords are gone with the dialog: only its button closes it then
  const done = !!send.data;
  return (
    <Modal opened onClose={onClose} title={title} size="lg" closeOnClickOutside={false} closeOnEscape={!done} withCloseButton={!done}>
      {send.data ? (
        <Result r={send.data} onClose={onClose} />
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (body && picked.length && !tooMany) send.mutate({ deviceIds: picked, users: body });
          }}
        >
          <Stack gap="md">
            {several && (
              <Stack gap={6}>
                <Group justify="space-between">
                  <Text size="sm" fw={600}>Boards ({picked.length} of {usable.length})</Text>
                  <Button size="compact-xs" variant="subtle" onClick={() => setPicked(picked.length === usable.length ? [] : usable.map((b) => b.deviceId))}>
                    {picked.length === usable.length ? "Clear" : "Select all"}
                  </Button>
                </Group>
                <ScrollArea.Autosize mah={220} type="auto">
                  <Checkbox.Group value={picked} onChange={setPicked} aria-label="Boards">
                    <Stack gap={8}>
                      {boards.map((b) => {
                        const ok = usable.includes(b);
                        const why = requestText(b.users.segapduser, b.online, b.support)?.text ?? passwordText("segapduser", b.users.segapduser, b.support).text;
                        return <Checkbox key={b.deviceId} value={b.deviceId} disabled={!ok} label={b.deviceName} description={ok ? (b.online ? "Online" : "Offline: gets it when it connects") : why} />;
                      })}
                    </Stack>
                  </Checkbox.Group>
                </ScrollArea.Autosize>
                {tooMany && <Text size="sm" c="red">At most {LINUX_PASSWORD_BOARDS_MAX} boards at once.</Text>}
              </Stack>
            )}
            <LinuxPasswordFields value={form} onChange={setForm} min={LINUX_PASSWORD_MIN} users={users} />
            {same && (
              <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />}>
                All these boards get the same password: whoever learns it opens every one of them. Generate gives each board its own.
              </Alert>
            )}
            <Text size="sm" c="dimmed">
              Replaces the present password{several ? "s" : ""}. {several ? "A generated password is different for each board and account and is" : "A generated password is"} shown once, after this step.
            </Text>
            <Group justify="flex-end">
              <Button variant="default" onClick={onClose}>Cancel</Button>
              <Button type="submit" leftSection={<IconKey size={16} />} loading={send.isPending} disabled={!body || !picked.length || tooMany}>
                Set password{several ? "s" : ""}
              </Button>
            </Group>
          </Stack>
        </form>
      )}
    </Modal>
  );
}

function NewPassword({ x }: { x: LinuxPasswordItem }) {
  if (!x.ok) return <Text size="sm" c="red">Not set: {x.message}</Text>;
  if (!x.password) return <Text size="sm">the one you typed</Text>;
  return (
    <Group gap={6} wrap="nowrap">
      <Code style={{ whiteSpace: "nowrap" }}>{x.password}</Code>
      <CopyIcon value={x.password} />
    </Group>
  );
}

function Result({ r, onClose }: { r: LinuxPasswordsResult; onClose: () => void }) {
  const rows = r.results.flatMap((d) => LINUX_USERS.flatMap((u) => (d.users[u] ? [{ d, u, x: d.users[u]! }] : [])));
  const generated = rows.filter(({ x }) => x.ok && x.password).length;
  return (
    <Stack gap="md">
      {generated > 0 && (
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />}>
          {generated === 1 ? "This password is shown only now. Copy it before closing this window." : "These passwords are shown only now. Copy them before closing this window."}
        </Alert>
      )}
      {rows.length === 1 ? (
        // no table: on a phone it would have to be scrolled sideways to the password
        <Stack gap={4}>
          <Text size="sm" c="dimmed">{rows[0]!.d.deviceName}, <Text span ff="monospace" inherit>{rows[0]!.u}</Text></Text>
          <NewPassword x={rows[0]!.x} />
        </Stack>
      ) : (
        <Table.ScrollContainer minWidth={420}>
          <Table verticalSpacing={6} horizontalSpacing="xs">
            <Table.Thead>
              <Table.Tr>
                <Table.Th>Board</Table.Th>
                <Table.Th>Account</Table.Th>
                <Table.Th>New password</Table.Th>
              </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
              {rows.map(({ d, u, x }) => (
                <Table.Tr key={`${d.deviceId} ${u}`}>
                  <Table.Td>{d.deviceName}</Table.Td>
                  <Table.Td><Text size="sm" ff="monospace">{u}</Text></Table.Td>
                  <Table.Td><NewPassword x={x} /></Table.Td>
                </Table.Tr>
              ))}
            </Table.Tbody>
          </Table>
        </Table.ScrollContainer>
      )}
      <Hint>Each board's page shows when it has its new password. A board that is offline gets it when it connects, within 7 days.</Hint>
      <Group justify="flex-end">
        {generated > 1 && (
          <CopyButton value={passwordsText(r)} timeout={1500}>
            {({ copied, copy }) => (
              <Button variant="default" leftSection={copied ? <IconCheck size={16} /> : <IconCopy size={16} />} onClick={copy}>
                {copied ? "Copied" : "Copy all"}
              </Button>
            )}
          </CopyButton>
        )}
        <Button onClick={onClose}>Done</Button>
      </Group>
    </Stack>
  );
}
