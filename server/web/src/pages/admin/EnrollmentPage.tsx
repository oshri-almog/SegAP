import { ActionIcon, Alert, Anchor, Badge, Button, Code, Divider, Group, Modal, NumberInput, Paper, SegmentedControl, Select, SimpleGrid, Stack, Text, TextInput, Title, Tooltip } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconAlertTriangle, IconPlus, IconQrcode, IconTrash } from "@tabler/icons-react";
import { ENROLLMENT_HOURS, LINUX_PASSWORD_ENROLL_MIN, LINUX_USERS, type Enrollment, type EnrollmentCreated, type EnrollmentKind } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { qk, useEnrollments } from "../../api/hooks";
import { DataTable } from "../../components/DataTable";
import { CopyIcon, Empty, PageHeader, QueryView, RelativeTime } from "../../components/common";
import { useSiteNames, useSiteOptions } from "../../components/filters";
import { LinuxPasswordFields } from "../../components/LinuxPasswordFields";
import { QrCode } from "../../components/QrCode";
import { formatDateTime } from "../../lib/format";
import { choicesBody, emptyChoices } from "../../lib/linuxUsers";

/** The two kinds of code, as the creation dialog offers them. */
const KIND_LABEL: Record<EnrollmentKind, string> = { device: "Phone (SegAP app)", router: "Router or Linux board" };

function CreateModal({ onClose, onCreated }: { onClose: () => void; onCreated: (r: EnrollmentCreated) => void }) {
  const qc = useQueryClient();
  const siteOptions = useSiteOptions();
  const [kind, setKind] = useState<EnrollmentKind>("device");
  const [name, setName] = useState("");
  const [siteId, setSiteId] = useState("");
  const [hours, setHours] = useState<number>(ENROLLMENT_HOURS.device.default);
  const [linux, setLinux] = useState(emptyChoices);
  const lim = ENROLLMENT_HOURS[kind];
  const linuxUsers = kind === "router" ? choicesBody(linux, LINUX_PASSWORD_ENROLL_MIN) : null;
  // a password typed only in part, or too easy to guess
  const linuxPending = kind === "router" && !linuxUsers && LINUX_USERS.some((u) => linux[u].mode !== "keep");
  const create = useMutation({
    // the answer holds the code and the generated passwords: only the dialog that shows them keeps it
    gcTime: 0,
    mutationFn: () => api.post<EnrollmentCreated>("/enrollments", { kind, name: name.trim() || undefined, siteId: siteId || undefined, hours, ...(linuxUsers ? { linuxUsers } : {}) }),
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
          <SegmentedControl
            fullWidth
            value={kind}
            onChange={(v) => {
              const k = v as EnrollmentKind;
              setKind(k);
              setHours(ENROLLMENT_HOURS[k].default);
            }}
            data={(["device", "router"] as const).map((k) => ({ value: k, label: KIND_LABEL[k] }))}
          />
          <Text size="xs" c="dimmed" data-testid="enroll-kind-help">
            {kind === "router"
              ? "A router code also works through public enrollment (Tailscale Funnel, when it is on), and gives a router without Tailscale a key to join the tailnet. Valid 1 hour by default, at most 24."
              : "For a phone, or a router with Tailscale of its own, over the tailnet. It does not work through public enrollment."}
          </Text>
          <TextInput label="Device name (optional)" placeholder={kind === "router" ? "Depot router" : "Field S10"} value={name} onChange={(e) => setName(e.currentTarget.value)} maxLength={80} data-autofocus />
          <Select label="Site (optional)" data={siteOptions} value={siteId} onChange={(v) => setSiteId(v ?? "")} allowDeselect={false} />
          <NumberInput key={kind} label="Valid for (hours)" value={hours} onChange={(v) => setHours(typeof v === "number" ? v : lim.default)} min={1} max={lim.max} allowDecimal={false} clampBehavior="strict" w={160} />
          {kind === "router" && (
            <Stack gap="sm" data-testid="enroll-linux">
              <Divider label="SegAP passwords on a Linux board" labelPosition="left" />
              <Text size="xs" c="dimmed">
                Only for a Linux board such as a Raspberry Pi: the board gets them when it first connects, also in place of a password set during its
                installation. An OpenWrt router never gets them.
              </Text>
              <LinuxPasswordFields
                value={linux}
                onChange={setLinux}
                min={LINUX_PASSWORD_ENROLL_MIN}
                typedNote={<Text size="xs" c="orange">Whoever uses this code first gets a scrambled copy of this password. Don't use it for other boards.</Text>}
              />
            </Stack>
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={create.isPending} disabled={linuxPending} leftSection={<IconQrcode size={16} />}>
              Create code
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

/**
 * The one line that enrolls a router (segapd) from its shell. With [publicUrl] (public enrollment on): a router
 * without Tailscale enrolls there and gets a key to join the tailnet; one with Tailscale ignores it.
 */
export function routerEnrollCommand(serverUrl: string, code: string, publicUrl?: string | null): string {
  return `segapd ctl mgmt_enroll '${JSON.stringify({ server: serverUrl, code, ...(publicUrl ? { publicUrl } : {}) })}'`;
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

/** Whether the answer has a generated password (`linuxPasswords` is empty with typed ones only). */
const showsPasswords = (r: EnrollmentCreated) => Object.keys(r.linuxPasswords ?? {}).length > 0;

/** The passwords generated for SegAP's accounts on a Linux board: beside the code, never in the command or link. */
function LinuxPasswordLines({ r }: { r: EnrollmentCreated }) {
  if (!r.linuxPasswords) return null;
  return (
    <Stack gap="sm" data-testid="enroll-linux-passwords">
      <Divider label="SegAP passwords on the Linux board" labelPosition="left" />
      {LINUX_USERS.map((u) => r.linuxPasswords![u] && <CodeLine key={u} label={u} value={r.linuxPasswords![u]} />)}
      <Text size="xs" c="dimmed">
        {showsPasswords(r) ? "Shown only now. The board gets them" : "The board gets what you typed"} when it first connects; its page here shows when it has.
      </Text>
    </Stack>
  );
}

function RouterEnrollment({ r }: { r: EnrollmentCreated }) {
  const publicUrl = r.publicEnrollUrl ?? null;
  const command = routerEnrollCommand(r.serverUrl, r.code, publicUrl);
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
      <CodeLine label="Link (LuCI takes it too)" value={r.link} small />
      {publicUrl && <CodeLine label="Public enrollment URL" value={publicUrl} small />}
      <PublicEnrollNote r={r} />
      <LinuxPasswordLines r={r} />
    </Stack>
  );
}

/** What public enrollment (Tailscale Funnel) does for this router code, by the server's mode. */
function PublicEnrollNote({ r }: { r: EnrollmentCreated }) {
  const pe = r.publicEnroll ?? null;
  const settings = (
    <Anchor component={Link} to="/admin/tailscale" size="xs">
      Admin → Tailscale → Public enrollment
    </Anchor>
  );
  if (!pe) {
    return (
      <Text size="xs" c="dimmed" data-testid="router-tailnet-note">
        The router reaches this server over its own Tailscale: log the router in to the tailnet first. Public enrollment (for a router without Tailscale)
        is not available on this server.
      </Text>
    );
  }
  if (pe.mode === "off") {
    return (
      <Text size="xs" c="dimmed" data-testid="router-tailnet-note">
        Public enrollment is off: this code works only over the tailnet (a router with Tailscale of its own). For a router without Tailscale, turn it on or
        to Automatic in {settings}.
      </Text>
    );
  }
  const problem = pe.state === "error" || pe.state === "unavailable" ? pe.error : null;
  return (
    <Stack gap={4} data-testid="router-public-note">
      <Text size="xs" c="dimmed">
        {pe.mode === "auto"
          ? <>Public enrollment opens now and closes when this code is used or at {formatDateTime(r.enrollment.expiresAt)}.</>
          : <>Public enrollment is on (always).</>}{" "}
        A router without Tailscale enrolls through the public address (Tailscale Funnel) and gets a single-use key to join the tailnet; then it talks to
        this server over the tailnet. A router with Tailscale of its own uses the server address as before.
      </Text>
      <Text size="xs" c="dimmed">
        The public address can take a few minutes to work the first time it opens (Tailscale's public DNS has to catch up).
      </Text>
      {problem && (
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />} data-testid="router-public-problem">
          Not published yet: {problem} ({settings})
        </Alert>
      )}
    </Stack>
  );
}

/** A phone's code: the QR code, the code, the server address and the link. */
function PhoneEnrollment({ r }: { r: EnrollmentCreated }) {
  return (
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
        <Text size="xs" c="dimmed">
          Without the camera: in SegAP open Management server, type the server address and the code. The phone needs
          Tailscale connected to reach the server. A router with Tailscale of its own can use this code too (SegAP → Management in LuCI).
        </Text>
      </Stack>
    </SimpleGrid>
  );
}

function CreatedModal({ r, onClose }: { r: EnrollmentCreated; onClose: () => void }) {
  const router = r.enrollment.kind === "router";
  return (
    <Modal opened onClose={onClose} title={router ? "Router enrollment code" : "Enrollment code"} size="lg" closeOnClickOutside={false}>
      <Stack gap="md">
        <Alert color="orange" variant="light" icon={<IconAlertTriangle size={18} />}>
          {showsPasswords(r) ? "The code and the passwords are shown only now. Note them before closing this window." : "The code is shown only now. Note it or scan it before closing this window."}
        </Alert>
        {router ? <RouterEnrollment r={r} /> : <PhoneEnrollment r={r} />}
        <Text size="sm">
          Valid until <b>{formatDateTime(r.enrollment.expiresAt)}</b> (<RelativeTime value={r.enrollment.expiresAt} />), once.
        </Text>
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
                {
                  key: "kind",
                  header: "For",
                  render: (e) => (e.kind === "router" ? <Badge variant="light" color="grape">Router</Badge> : <Text size="sm">Phone</Text>),
                  sort: (e) => e.kind ?? "device",
                },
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
