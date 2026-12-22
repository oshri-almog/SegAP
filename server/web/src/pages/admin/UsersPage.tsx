import { ActionIcon, Badge, Button, Group, Menu, Modal, Paper, PasswordInput, Select, Stack, Switch, Text, TextInput, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconDots, IconKey, IconPencil, IconPlus, IconTrash, IconUserOff, IconUserCheck } from "@tabler/icons-react";
import { ROLES, type Role, type User, userCreateSchema } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { qk, useUsers } from "../../api/hooks";
import { ROLE_DESCRIPTIONS, ROLE_LABELS, useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { Empty, PageHeader, QueryView, RelativeTime } from "../../components/common";
import { formatDate } from "../../lib/format";

const ROLE_COLORS: Record<Role, string> = { admin: "red", operator: "blue", viewer: "gray" };
const roleOptions = ROLES.map((r) => ({ value: r, label: `${ROLE_LABELS[r]}: ${ROLE_DESCRIPTIONS[r]}` }));

function issueFor(result: ReturnType<typeof userCreateSchema.safeParse>, field: string): string | undefined {
  if (result.success) return undefined;
  return result.error.issues.find((i) => i.path[0] === field)?.message;
}

function CreateUserModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [role, setRole] = useState<Role>("viewer");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [touched, setTouched] = useState(false);
  const body = { username: username.trim(), displayName: displayName.trim() || username.trim(), role, password };
  const parsed = userCreateSchema.safeParse(body);
  const create = useMutation({
    mutationFn: () => api.post<{ user: User }>("/users", body),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: qk.users });
      notifySuccess(`${r.user.username} can sign in now.`, "User created");
      onClose();
    },
  });
  return (
    <Modal opened onClose={onClose} title="New user">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setTouched(true);
          if (parsed.success && repeat === password) create.mutate();
        }}
      >
        <Stack gap="sm">
          <TextInput label="Username" description="Letters, digits, . _ -" value={username} onChange={(e) => setUsername(e.currentTarget.value)} error={touched ? issueFor(parsed, "username") : undefined} data-autofocus />
          <TextInput label="Display name" placeholder={username} value={displayName} onChange={(e) => setDisplayName(e.currentTarget.value)} error={touched ? issueFor(parsed, "displayName") : undefined} />
          <Select label="Role" data={roleOptions} value={role} onChange={(v) => setRole((v as Role) ?? "viewer")} allowDeselect={false} />
          <PasswordInput label="Password" description="At least 10 characters" value={password} onChange={(e) => setPassword(e.currentTarget.value)} error={touched ? issueFor(parsed, "password") : undefined} autoComplete="new-password" />
          <PasswordInput label="Repeat password" value={repeat} onChange={(e) => setRepeat(e.currentTarget.value)} error={touched && repeat !== password ? "Doesn't match" : undefined} autoComplete="new-password" />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={create.isPending}>
              Create user
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

function EditUserModal({ user, self, onClose }: { user: User; self: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [displayName, setDisplayName] = useState(user.displayName);
  const [role, setRole] = useState<Role>(user.role);
  const [disabled, setDisabled] = useState(user.disabled);
  const save = useMutation({
    mutationFn: () => api.patch<{ user: User }>(`/users/${seg(user.id)}`, { displayName: displayName.trim(), role, disabled }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.users });
      if (self) void qc.invalidateQueries({ queryKey: qk.me });
      notifySuccess("User updated.");
      onClose();
    },
  });
  return (
    <Modal opened onClose={onClose} title={`Edit ${user.username}`}>
      <Stack gap="sm">
        <TextInput label="Display name" value={displayName} onChange={(e) => setDisplayName(e.currentTarget.value)} maxLength={80} data-autofocus />
        <Select
          label="Role"
          data={roleOptions}
          value={role}
          onChange={(v) => setRole((v as Role) ?? user.role)}
          allowDeselect={false}
          disabled={self}
          description={self ? "You can't change your own role." : undefined}
        />
        <Switch label="Disabled (can't sign in)" checked={disabled} onChange={(e) => setDisabled(e.currentTarget.checked)} disabled={self} />
        <Group justify="flex-end">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => save.mutate()} loading={save.isPending} disabled={!displayName.trim()}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function ResetPasswordModal({ user, onClose }: { user: User; onClose: () => void }) {
  const [password, setPassword] = useState("");
  const save = useMutation({
    mutationFn: () => api.patch(`/users/${seg(user.id)}`, { password }),
    onSuccess: () => {
      notifySuccess(`New password set for ${user.username}. Give it to them over a safe channel.`);
      onClose();
    },
  });
  return (
    <Modal opened onClose={onClose} title={`Reset the password of ${user.username}`}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (password.length >= 10) save.mutate();
        }}
      >
        <Stack gap="sm">
          <PasswordInput label="New password" description="At least 10 characters" value={password} onChange={(e) => setPassword(e.currentTarget.value)} autoComplete="new-password" data-autofocus />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={save.isPending} disabled={password.length < 10}>
              Set password
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

export function UsersPage() {
  const users = useUsers();
  const { user: me } = useRole();
  const qc = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<User | null>(null);
  const [resetting, setResetting] = useState<User | null>(null);

  const patch = useMutation({
    mutationFn: (v: { id: string; disabled: boolean }) => api.patch(`/users/${seg(v.id)}`, { disabled: v.disabled }),
    onSuccess: (_r, v) => {
      void qc.invalidateQueries({ queryKey: qk.users });
      notifySuccess(v.disabled ? "User disabled." : "User enabled.");
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/users/${seg(id)}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.users });
      notifySuccess("User deleted.");
    },
  });
  const confirmDelete = (u: User) =>
    modals.openConfirmModal({
      title: `Delete ${u.username}?`,
      children: <Text size="sm">They can't sign in any more. Their entries in the audit log stay.</Text>,
      labels: { confirm: "Delete user", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => remove.mutate(u.id),
    });

  return (
    <>
      <PageHeader
        title="Users"
        subtitle="Who can sign in, and what they may do"
        actions={
          <Button leftSection={<IconPlus size={16} />} onClick={() => setCreating(true)}>
            New user
          </Button>
        }
      />
      <Paper withBorder radius="md" p="xs">
        <QueryView query={users}>
          {(list) => (
            <DataTable
              data={list}
              rowKey={(u) => u.id}
              minWidth={760}
              initialSort={{ key: "username", dir: "asc" }}
              empty={<Empty title="No users">Create one with New user.</Empty>}
              columns={[
                {
                  key: "username",
                  header: "User",
                  render: (u) => (
                    <Stack gap={0}>
                      <Group gap={6}>
                        <Text size="sm" fw={600}>
                          {u.displayName}
                        </Text>
                        {u.id === me?.id && <Badge size="xs" variant="light">you</Badge>}
                      </Group>
                      <Text size="xs" c="dimmed">
                        {u.username}
                      </Text>
                    </Stack>
                  ),
                  sort: (u) => u.username,
                },
                {
                  key: "role",
                  header: "Role",
                  render: (u) => (
                    <Tooltip label={ROLE_DESCRIPTIONS[u.role]} withArrow>
                      <Badge color={ROLE_COLORS[u.role]} variant="light">
                        {ROLE_LABELS[u.role]}
                      </Badge>
                    </Tooltip>
                  ),
                  sort: (u) => ROLES.indexOf(u.role),
                },
                { key: "state", header: "State", render: (u) => (u.disabled ? <Badge color="gray">disabled</Badge> : <Badge color="teal" variant="light">active</Badge>), sort: (u) => u.disabled },
                { key: "login", header: "Last sign-in", render: (u) => <RelativeTime value={u.lastLoginAt} />, sort: (u) => u.lastLoginAt },
                { key: "created", header: "Created", render: (u) => formatDate(u.createdAt), sort: (u) => u.createdAt, wide: true },
                {
                  key: "actions",
                  header: "",
                  align: "right",
                  render: (u) => {
                    const self = u.id === me?.id;
                    return (
                      <Menu position="bottom-end" withArrow>
                        <Menu.Target>
                          <ActionIcon variant="subtle" aria-label="Actions">
                            <IconDots size={16} />
                          </ActionIcon>
                        </Menu.Target>
                        <Menu.Dropdown>
                          <Menu.Item leftSection={<IconPencil size={14} />} onClick={() => setEditing(u)}>
                            Edit
                          </Menu.Item>
                          <Menu.Item leftSection={<IconKey size={14} />} onClick={() => setResetting(u)}>
                            Reset password
                          </Menu.Item>
                          {!self && (
                            <Menu.Item
                              leftSection={u.disabled ? <IconUserCheck size={14} /> : <IconUserOff size={14} />}
                              onClick={() => patch.mutate({ id: u.id, disabled: !u.disabled })}
                            >
                              {u.disabled ? "Enable" : "Disable"}
                            </Menu.Item>
                          )}
                          {!self && (
                            <>
                              <Menu.Divider />
                              <Menu.Item leftSection={<IconTrash size={14} />} color="red" onClick={() => confirmDelete(u)}>
                                Delete
                              </Menu.Item>
                            </>
                          )}
                        </Menu.Dropdown>
                      </Menu>
                    );
                  },
                },
              ]}
            />
          )}
        </QueryView>
      </Paper>
      {creating && <CreateUserModal onClose={() => setCreating(false)} />}
      {editing && <EditUserModal user={editing} self={editing.id === me?.id} onClose={() => setEditing(null)} />}
      {resetting && <ResetPasswordModal user={resetting} onClose={() => setResetting(null)} />}
    </>
  );
}
