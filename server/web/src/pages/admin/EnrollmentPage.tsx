import { ActionIcon, Alert, Anchor, Badge, Button, Code, Group, Modal, NumberInput, Paper, Select, SimpleGrid, Stack, Tabs, Text, TextInput, Title, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle, IconDeviceMobile, IconPlus, IconQrcode, IconRouter, IconTrash } from "@tabler/icons-react";
import type { Enrollment, EnrollmentCreated } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { qk, useEnrollments } from "../../api/hooks";
import { DataTable } from "../../components/DataTable";
import { CopyIcon, Empty, PageHeader, QueryView, RelativeTime } from "../../components/common";
import { useSiteNames, useSiteOptions } from "../../components/filters";
import { QrCode } from "../../components/QrCode";
import { formatDateTime } from "../../lib/format";

function CreateModal({ onClose, onCreated }: { onClose: () => void; onCreated: (r: EnrollmentCreated) => void }) {
  const qc = useQueryClient();
  const siteOptions = useSiteOptions();
  const [name, setName] = useState("");
  const [siteId, setSiteId] = useState("");
  const [hours, setHours] = useState<number>(24);
  const create = useMutation({
    mutationFn: () => api.post<EnrollmentCreated>("/enrollments", { name: name.trim() || undefined, siteId: siteId || undefined, hours }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: qk.enrollments });
      onCreated(r);
    },
  });
  return (
    <Modal opened onClose={onClose} title="New enrollment code">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <Stack gap="sm">
          <Text size="sm" c="dimmed">
            A one-time code a phone or router uses to join this server. Optional: the name and site the device gets.
          </Text>
          <TextInput label="Device name (optional)" placeholder="Field S10" value={name} onChange={(e) => setName(e.currentTarget.value)} maxLength={80} data-autofocus />
          <Select label="Site (optional)" data={siteOptions} value={siteId} onChange={(v) => setSiteId(v ?? "")} allowDeselect={false} />
          <NumberInput label="Valid for (hours)" value={hours} onChange={(v) => setHours(typeof v === "number" ? v : 24)} min={1} max={168} allowDecimal={false} clampBehavior="strict" w={160} />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={create.isPending} leftSection={<IconQrcode size={16} />}>
              Create code
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

/** The one line that enrolls a router (segapd) from its shell. */
export function routerEnrollCommand(serverUrl: string, code: string): string {
  return `segapd ctl mgmt_enroll '${JSON.stringify({ server: serverUrl, code })}'`;
}

function CodeLine({ label, value, mono = true, small = false }: { label: string; value: string; mono?: boolean; small?: boolean }) {
  return (
    <Stack gap={2}>
      <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
        {label}
      </Text>
      <Group gap={6} wrap="nowrap">
        <Text size={small ? "xs" : "sm"} ff={mono ? "monospace" : undefined} style={{ wordBreak: "break-all" }}>
          {value}
        </Text>
        <CopyIcon value={value} />
      </Group>
    </Stack>
  );
}

function RouterEnrollment({ r }: { r: EnrollmentCreated }) {
  const command = routerEnrollCommand(r.serverUrl, r.code);
  return (
    <Stack gap="sm">
      <Text size="sm">On the router (SegAP installed), run this once over SSH:</Text>
      <Group gap={6} wrap="nowrap" align="flex-start">
        <Code block style={{ flex: 1, wordBreak: "break-all", whiteSpace: "pre-wrap" }} data-testid="router-enroll-command">
          {command}
        </Code>
        <CopyIcon value={command} />
      </Group>
      <Text size="sm">
        Or in LuCI: <b>SegAP → Management</b>, enter the server address and the code (or paste the link), then Enroll.
      </Text>
      <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
        <CodeLine label="Server address" value={r.serverUrl} />
        <CodeLine label="Code" value={r.code} />
      </SimpleGrid>
      <Text size="xs" c="dimmed">
        The router reaches this server over its own Tailscale: log the router in to the tailnet first.
      </Text>
    </Stack>
  );
}

function CreatedModal({ r, onClose }: { r: EnrollmentCreated; onClose: () => void }) {
  return (
    <Modal opened onClose={onClose} title="Enrollment code" size="lg" closeOnClickOutside={false}>
      <Stack gap="md">
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />}>
          The code is shown only now. Note it or scan it before closing this window.
        </Alert>
        <Tabs defaultValue="phone" keepMounted={false}>
          <Tabs.List mb="md">
            <Tabs.Tab value="phone" leftSection={<IconDeviceMobile size={16} />}>
              Phone (SegAP app)
            </Tabs.Tab>
            <Tabs.Tab value="router" leftSection={<IconRouter size={16} />}>
              Router (OpenWrt)
            </Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="router">
            <RouterEnrollment r={r} />
          </Tabs.Panel>
          <Tabs.Panel value="phone">
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="lg">
          <Stack align="center" gap="xs">
            <QrCode text={r.link} size={220} />
            <Text size="xs" c="dimmed" ta="center">
              Scan with the phone's camera: it opens SegAP and enrolls.
            </Text>
          </Stack>
          <Stack gap="sm">
            <Stack gap={2}>
              <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
                Code
              </Text>
              <Group gap={6} wrap="nowrap">
                <Title order={2} ff="monospace" style={{ letterSpacing: 2 }}>
                  {r.code}
                </Title>
                <CopyIcon value={r.code} />
              </Group>
            </Stack>
            <Stack gap={2}>
              <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
                Server address
              </Text>
              <Group gap={6} wrap="nowrap">
                <Text size="sm" ff="monospace" style={{ wordBreak: "break-all" }}>
                  {r.serverUrl}
                </Text>
                <CopyIcon value={r.serverUrl} />
              </Group>
            </Stack>
            <Stack gap={2}>
              <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
                Link
              </Text>
              <Group gap={6} wrap="nowrap">
                <Text size="xs" ff="monospace" style={{ wordBreak: "break-all" }}>
                  {r.link}
                </Text>
                <CopyIcon value={r.link} />
              </Group>
            </Stack>
            <Text size="sm">
              Valid until <b>{formatDateTime(r.enrollment.expiresAt)}</b> (<RelativeTime value={r.enrollment.expiresAt} />), once.
            </Text>
            <Text size="xs" c="dimmed">
              Without the camera: in SegAP open Management server, type the server address and the code. The phone needs
              Tailscale connected to reach the server.
            </Text>
          </Stack>
        </SimpleGrid>
          </Tabs.Panel>
        </Tabs>
        <Group justify="flex-end">
          <Button onClick={onClose}>Done</Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function stateOf(e: Enrollment, now: number): { label: string; color: string } {
  if (e.usedAt) return { label: "used", color: "teal" };
  if (Date.parse(e.expiresAt) < now) return { label: "expired", color: "gray" };
  return { label: "waiting", color: "blue" };
}

export function EnrollmentPage() {
  const list = useEnrollments();
  const qc = useQueryClient();
  const siteName = useSiteNames();
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<EnrollmentCreated | null>(null);
  const now = Date.now();

  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/enrollments/${seg(id)}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.enrollments });
      notifySuccess("Enrollment code deleted.");
    },
  });
  const confirmDelete = (e: Enrollment) =>
    modals.openConfirmModal({
      title: "Delete this enrollment code?",
      children: <Text size="sm">{e.usedAt ? "The device it enrolled stays enrolled." : "It can't be used any more."}</Text>,
      labels: { confirm: "Delete", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => remove.mutate(e.id),
    });

  return (
    <>
      <PageHeader
        title="Enrollment"
        subtitle="One-time codes that let a phone or router join this server"
        actions={
          <Button leftSection={<IconPlus size={16} />} onClick={() => setCreating(true)}>
            New code
          </Button>
        }
      />
      <Paper withBorder radius="md" p="xs">
        <QueryView query={list}>
          {(items) => (
            <DataTable
              data={items}
              rowKey={(e) => e.id}
              minWidth={760}
              initialSort={{ key: "created", dir: "desc" }}
              empty={
                <Empty icon={<IconQrcode size={26} />} title="No enrollment codes" action={<Button mt="sm" onClick={() => setCreating(true)}>Create one</Button>}>
                  Create a code, then scan its QR code with the phone (or type the server address and code in SegAP under Management
                  server), or enter it on a router (LuCI → SegAP → Management).
                </Empty>
              }
              columns={[
                { key: "name", header: "Device name", render: (e) => e.name ?? <Text size="sm" c="dimmed">(the device's own)</Text>, sort: (e) => e.name },
                { key: "site", header: "Site", render: (e) => siteName(e.siteId) ?? "—", sort: (e) => siteName(e.siteId) },
                {
                  key: "state",
                  header: "State",
                  render: (e) => {
                    const s = stateOf(e, now);
                    return (
                      <Group gap={6} wrap="nowrap">
                        <Badge color={s.color} variant="light">
                          {s.label}
                        </Badge>
                        {e.deviceId && (
                          <Anchor component={Link} to={`/devices/${e.deviceId}`} size="sm">
                            device
                          </Anchor>
                        )}
                      </Group>
                    );
                  },
                  sort: (e) => stateOf(e, now).label,
                },
                { key: "created", header: "Created", render: (e) => <RelativeTime value={e.createdAt} />, sort: (e) => e.createdAt },
                { key: "expires", header: "Expires", render: (e) => (e.usedAt ? <RelativeTime value={e.usedAt} prefix="used " /> : <RelativeTime value={e.expiresAt} />), sort: (e) => e.expiresAt },
                { key: "by", header: "By", render: (e) => e.createdBy ?? "—", wide: true },
                {
                  key: "actions",
                  header: "",
                  align: "right",
                  render: (e) => (
                    <Tooltip label="Delete" withArrow>
                      <ActionIcon variant="subtle" color="red" onClick={() => confirmDelete(e)} aria-label="Delete">
                        <IconTrash size={16} />
                      </ActionIcon>
                    </Tooltip>
                  ),
                },
              ]}
            />
          )}
        </QueryView>
      </Paper>
      {creating && (
        <CreateModal
          onClose={() => setCreating(false)}
          onCreated={(r) => {
            setCreating(false);
            setCreated(r);
          }}
        />
      )}
      {created && <CreatedModal r={created} onClose={() => setCreated(null)} />}
    </>
  );
}
