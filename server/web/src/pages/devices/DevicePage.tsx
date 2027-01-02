import { Badge, Button, Checkbox, Group, Modal, Select, Stack, Tabs, Text, TextInput, Textarea } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconChartLine, IconDeviceSdCard, IconExternalLink, IconListDetails, IconPencil, IconTemperature, IconSettings, IconStethoscope, IconTrash } from "@tabler/icons-react";
import type { DeviceRemoval, DeviceSummary, JobSummary, LinuxBoardView, LinuxUser } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { api, seg } from "../../api/client";
import { notifySuccess, sentence } from "../../api/errors";
import { qk, useDevice } from "../../api/hooks";
import { useWatch } from "../../api/live";
import { useRole } from "../../auth/roles";
import { Loading, OnlineBadge, PageHeader, QueryView } from "../../components/common";
import { useSiteNames, useSiteOptions } from "../../components/filters";
import { DeviceTypeBadge, deviceNoun, isRouter } from "../../components/deviceType";
import { DeviceConfigTab } from "./DeviceConfigTab";
import { DeviceDiagnostics } from "./DeviceDiagnostics";
import { DeviceOverview } from "./DeviceOverview";
import { DeviceSensors } from "./DeviceSensors";
import { DeviceStorage } from "./DeviceStorage";
import { LinuxPasswordsDialog } from "./LinuxPasswords";

// Charts (recharts) load only when the Statistics tab opens.
const DeviceStats = lazy(() => import("./DeviceStats").then((m) => ({ default: m.DeviceStats })));

const TABS = ["overview", "config", "sensors", "card", "stats", "diagnostics"] as const;
type Tab = (typeof TABS)[number];

function EditDeviceModal({ device, opened, onClose }: { device: DeviceSummary; opened: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const { isAdmin } = useRole();
  const siteOptions = useSiteOptions();
  const noun = deviceNoun(device);
  const [name, setName] = useState(device.name);
  const [siteId, setSiteId] = useState(device.siteId ?? "");
  const [notes, setNotes] = useState(device.notes ?? "");
  // a device's site approves it for the site's units, so only admins move devices between sites (the server answers
  // an operator's change with 403, shown with its message)
  const save = useMutation({
    mutationFn: () =>
      api.patch<{ device: DeviceSummary }>(
        `/devices/${seg(device.id)}`,
        isAdmin ? { name: name.trim(), siteId: siteId || null, notes } : { name: name.trim(), notes },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["devices"] });
      void qc.invalidateQueries({ queryKey: qk.sites });
      notifySuccess(noun === "router" ? "Router updated." : "Phone updated.");
      onClose();
    },
  });
  return (
    <Modal opened={opened} onClose={onClose} title={`Edit ${noun}`}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) save.mutate();
        }}
      >
        <Stack gap="sm">
          <TextInput label="Name" value={name} onChange={(e) => setName(e.currentTarget.value)} maxLength={80} required data-autofocus />
          <Select
            label="Site"
            description={isAdmin ? `A ${noun}'s site approves it for the site's units.` : `Only admins move devices between sites: a ${noun}'s site approves it for the site's units.`}
            data={siteOptions}
            value={siteId}
            onChange={(v) => setSiteId(v ?? "")}
            allowDeselect={false}
            disabled={!isAdmin}
          />
          <Textarea label="Notes" value={notes} onChange={(e) => setNotes(e.currentTarget.value)} autosize minRows={3} maxLength={4000} />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={save.isPending} disabled={!name.trim()}>
              Save
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

/** After removing a device: the logins and passwords it took along, and new ones for the units that can get them from here. */
function StillKnown({ r }: { r: DeviceRemoval }) {
  const navigate = useNavigate();
  const paired = r.logins.filter((l) => l.paired);
  const others = r.logins.filter((l) => !l.paired);
  const renew = useMutation({
    mutationFn: () => api.post<{ job: JobSummary }>("/jobs/rotate", { nodeIds: paired.map((l) => l.nodeId), secrets: ["sys.admin_pass"] }),
    onSuccess: (x) => {
      modals.closeAll();
      navigate(`/jobs/${x.job.id}`);
    },
  });
  const names = (l: DeviceRemoval["logins"]) => l.map((x) => x.name).join(", ");
  return (
    <Stack gap="sm">
      {paired.length > 0 && (
        <>
          <Text size="sm">It knows the logins of these units: {names(paired)}. If it is in other hands now, give them new passwords.</Text>
          <Group><Button size="xs" loading={renew.isPending} onClick={() => renew.mutate()}>New passwords</Button></Group>
        </>
      )}
      {others.length > 0 && (
        <Text size="sm">Also those of {names(others)}, which aren't paired with this server: set a new password on each unit's own page.</Text>
      )}
      {r.networks.length > 0 && <Text size="sm">The passwords of these Wi-Fi networks are in its settings: {r.networks.join(", ")}.</Text>}
      {!!r.halowLinks?.length && <Text size="sm">Also those of the HaLow networks of {r.halowLinks.join(", ")}.</Text>}
    </Stack>
  );
}

export function DevicePage() {
  const { id = "", tab: tabParam } = useParams();
  const tab: Tab = (TABS as readonly string[]).includes(tabParam ?? "") ? (tabParam as Tab) : "overview";
  const navigate = useNavigate();
  const detail = useDevice(id);
  const { isOperator, isAdmin } = useRole();
  const siteName = useSiteNames();
  const qc = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [linux, setLinux] = useState<{ board: LinuxBoardView; user: LinuxUser } | null>(null);
  useWatch(id ? { deviceId: id } : null);

  const remove = useMutation({
    mutationFn: (removeTailnet: boolean) =>
      api.del<DeviceRemoval>(`/devices/${seg(id)}`, { query: { removeTailnet: removeTailnet ? 1 : undefined } }),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: ["devices"] });
      const t = r.tailnet;
      const tail = !t ? "" : [
        t.removed.length ? ` Removed from the tailnet: ${t.removed.map((m) => m.name).join(", ")}.` : "",
        t.failed.length ? ` Not removed: ${t.failed.map((f) => `${f.group} (${f.message})`).join("; ")}.` : "",
        t.skipped ? ` No Tailscale machine removed: ${sentence(t.skipped)}` : "",
      ].join("");
      notifySuccess(`The device was removed. It must be enrolled again to reconnect.${tail}`);
      navigate("/devices");
      if (r.logins.length || r.networks.length || r.halowLinks?.length) {
        modals.open({ title: `What ${detail.data?.device.name ?? "the device"} still knows`, children: <StillKnown r={r} /> });
      }
    },
  });

  const confirmRemove = (name: string, noun: "phone" | "router") => {
    // routers: also remove their Tailscale machines (on by default)
    const opts = { removeTailnet: noun === "router" };
    modals.openConfirmModal({
      title: `Remove ${name}?`,
      children: (
        <Stack gap="sm">
          <Text size="sm">
            Its token is revoked and its connection closed: the {noun} shows "This {noun} was removed from the management server"
            until it is enrolled again. Its statistics are kept until the retention period ends.
          </Text>
          {noun === "router" && (
            <Checkbox
              defaultChecked
              onChange={(e) => (opts.removeTailnet = e.currentTarget.checked)}
              label="Also remove its Tailscale machines from the tailnet"
              description="The router's own node (when SegAP runs it) and its networks' nodes, as the router last reported them. Needs Tailscale API access that can change machines."
            />
          )}
        </Stack>
      ),
      labels: { confirm: `Remove ${noun}`, cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => remove.mutate(opts.removeTailnet),
    });
  };

  return (
    <>
      {/* beside the QueryView: it may hold the only copy of a new password, also while the page can't be read */}
      {linux && <LinuxPasswordsDialog boards={[linux.board]} user={linux.user} onClose={() => setLinux(null)} />}
      <QueryView query={detail} loadingLabel="Loading the device…">
        {(d) => {
          const dev = d.device;
          const site = siteName(dev.siteId);
          const router = isRouter(dev);
          return (
            <>
              <PageHeader
                back={{ to: "/devices", label: "Devices" }}
                title={dev.name}
                badges={
                  <Group gap={6}>
                    <DeviceTypeBadge platform={dev.platform} />
                    <OnlineBadge online={dev.online} lastSeenAt={dev.lastSeenAt} />
                    {site && <Badge variant="outline" color="gray">{site}</Badge>}
                  </Group>
                }
                subtitle={(router
                  ? [dev.model, dev.os, dev.arch, dev.appVersion ? `SegAP ${dev.appVersion}` : null]
                  : [dev.model, dev.android ? `Android ${dev.android}` : null, dev.appVersion ? `SegAP ${dev.appVersion}` : null, dev.root ? "rooted" : null])
                  .filter(Boolean)
                  .join(" · ")}
                actions={
                  <>
                    {dev.pageUrl && (
                      <Button component="a" href={dev.pageUrl} target="_blank" rel="noopener noreferrer" variant="default" leftSection={<IconExternalLink size={16} />}
                        title={`${dev.pageUrl}: opens from a computer or phone in the tailnet`}>
                        Open its page
                      </Button>
                    )}
                    {isOperator && (
                      <Button variant="default" leftSection={<IconPencil size={16} />} onClick={() => setEditing(true)}>
                        Edit
                      </Button>
                    )}
                    {isAdmin && (
                      <Button variant="light" color="red" leftSection={<IconTrash size={16} />} onClick={() => confirmRemove(dev.name, deviceNoun(dev))} loading={remove.isPending}>
                        Remove
                      </Button>
                    )}
                  </>
                }
              />
              {editing && <EditDeviceModal device={dev} opened={editing} onClose={() => setEditing(false)} />}
              <Tabs value={tab} onChange={(v) => navigate(`/devices/${id}${v && v !== "overview" ? `/${v}` : ""}`)} keepMounted={false}>
                <Tabs.List mb="md">
                  <Tabs.Tab value="overview" leftSection={<IconListDetails size={16} />}>
                    Overview
                  </Tabs.Tab>
                  <Tabs.Tab value="config" leftSection={<IconSettings size={16} />}>
                    Configuration
                  </Tabs.Tab>
                  {dev.board?.things && (
                    <Tabs.Tab value="sensors" leftSection={<IconTemperature size={16} />}>
                      Devices & sensors
                    </Tabs.Tab>
                  )}
                  {dev.board?.storage && (
                    <Tabs.Tab value="card" leftSection={<IconDeviceSdCard size={16} />}>
                      Card
                    </Tabs.Tab>
                  )}
                  <Tabs.Tab value="stats" leftSection={<IconChartLine size={16} />}>
                    Statistics
                  </Tabs.Tab>
                  <Tabs.Tab value="diagnostics" leftSection={<IconStethoscope size={16} />}>
                    Diagnostics
                  </Tabs.Tab>
                </Tabs.List>
                <Tabs.Panel value="overview">
                  <DeviceOverview detail={d} onSetLinuxPassword={(board, user) => setLinux({ board, user })} />
                </Tabs.Panel>
                <Tabs.Panel value="config">
                  <DeviceConfigTab device={dev} />
                </Tabs.Panel>
                <Tabs.Panel value="sensors">
                  <DeviceSensors device={dev} telemetry={d.telemetry} />
                </Tabs.Panel>
                <Tabs.Panel value="card">
                  <DeviceStorage device={dev} telemetry={d.telemetry} />
                </Tabs.Panel>
                <Tabs.Panel value="stats">
                  <Suspense fallback={<Loading label="Loading charts…" />}>
                    <DeviceStats device={dev} telemetry={d.telemetry} />
                  </Suspense>
                </Tabs.Panel>
                <Tabs.Panel value="diagnostics">
                  <DeviceDiagnostics device={dev} />
                </Tabs.Panel>
              </Tabs>
            </>
          );
        }}
      </QueryView>
    </>
  );
}
