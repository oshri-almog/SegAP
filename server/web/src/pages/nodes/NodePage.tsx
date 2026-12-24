import { Badge, Button, Group, Modal, PasswordInput, Select, Stack, Tabs, Text, TextInput } from "@mantine/core";
import { IconChartLine, IconKey, IconListDetails, IconLock, IconMapPin, IconPencil, IconRoute, IconSettings, IconStack2, IconTool, IconUsb } from "@tabler/icons-react";
import type { NodeSummary } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { api, seg } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { qk, useNode } from "../../api/hooks";
import { useWatch } from "../../api/live";
import { useRole } from "../../auth/roles";
import { Loading, OnlineBadge, PageHeader, QueryView } from "../../components/common";
import { ReadOnlyExplanation } from "./NodesPage";
import { useSiteNames, useSiteOptions } from "../../components/filters";
import { NodeActions } from "./NodeActions";
import { NodeConfigTab } from "./NodeConfigTab";
import { NodeOverview } from "./NodeOverview";
import { UnapprovedPhoneAlert } from "./NodeTrust";

// Charts (recharts) load only when the Statistics tab opens.
const NodeStats = lazy(() => import("./NodeStats").then((m) => ({ default: m.NodeStats })));

// The map (MapLibre) loads only when the Location tab opens.
const NodeLocation = lazy(() => import("./NodeLocation"));

const TABS = ["overview", "location", "config", "stats", "actions"] as const;
type Tab = (typeof TABS)[number];

function EditNodeModal({ node, onClose }: { node: NodeSummary; onClose: () => void }) {
  const qc = useQueryClient();
  const { isAdmin } = useRole();
  const siteOptions = useSiteOptions();
  const [name, setName] = useState(node.name);
  const [siteId, setSiteId] = useState(node.siteId ?? "");
  // a unit's site approves that site's phones for it, so only admins move units between sites (the server answers
  // an operator's change with 403, shown with its message)
  const save = useMutation({
    mutationFn: () =>
      api.patch<{ node: NodeSummary }>(`/nodes/${seg(node.id)}`, isAdmin ? { name: name.trim(), siteId: siteId || null } : { name: name.trim() }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["nodes"] });
      void qc.invalidateQueries({ queryKey: qk.sites });
      notifySuccess("Unit updated.");
      onClose();
    },
  });
  return (
    <Modal opened onClose={onClose} title="Edit unit">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) save.mutate();
        }}
      >
        <Stack gap="sm">
          <TextInput label="Name" description="Shown on this server only; the unit keeps its hostname." value={name} onChange={(e) => setName(e.currentTarget.value)} maxLength={80} data-autofocus />
          <Select
            label="Site"
            description={isAdmin ? "The unit's site approves that site's phones for it." : "Only admins move units between sites: a unit's site approves that site's phones for it."}
            data={siteOptions}
            value={siteId}
            onChange={(v) => setSiteId(v ?? "")}
            allowDeselect={false}
            disabled={!isAdmin}
          />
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

function CredentialsModal({ node, onClose }: { node: NodeSummary; onClose: () => void }) {
  const [user, setUser] = useState("admin");
  const [pass, setPass] = useState("");
  const save = useMutation({
    mutationFn: () => api.patch(`/nodes/${seg(node.id)}`, { credentials: { user: user.trim(), pass } }),
    onSuccess: () => {
      notifySuccess("Login saved. The server uses it for this unit's admin calls.");
      onClose();
    },
  });
  return (
    <Modal opened onClose={onClose} title="Unit login">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (user.trim()) save.mutate();
        }}
      >
        <Stack gap="sm">
          <Text size="sm" c="dimmed">
            The HaLowRouter web login the server uses for this unit (stored encrypted). This doesn't change the unit's
            password: it tells the server what it is. The server sends it only through phones approved for the unit;
            saving it approves no phone.
          </Text>
          <TextInput label="User" value={user} onChange={(e) => setUser(e.currentTarget.value)} maxLength={32} required />
          <PasswordInput label="Password" value={pass} onChange={(e) => setPass(e.currentTarget.value)} maxLength={64} autoComplete="new-password" data-autofocus />
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={save.isPending} disabled={!user.trim()}>
              Save login
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

export function NodePage() {
  const { id = "", tab: tabParam } = useParams();
  const tab: Tab = (TABS as readonly string[]).includes(tabParam ?? "") ? (tabParam as Tab) : "overview";
  const navigate = useNavigate();
  const detail = useNode(id);
  const { isOperator, isAdmin } = useRole();
  const siteName = useSiteNames();
  const [editing, setEditing] = useState(false);
  const [creds, setCreds] = useState(false);
  useWatch(id ? { nodeId: id } : null);

  return (
    <QueryView query={detail} loadingLabel="Loading the unit…">
      {(d) => {
        const n = d.node;
        const site = siteName(n.siteId);
        return (
          <>
            <PageHeader
              back={{ to: "/nodes", label: "HaLow units" }}
              title={n.name}
              badges={
                <Group gap={6}>
                  <OnlineBadge online={n.online} lastSeenAt={n.lastSeenAt} />
                  {n.usbAttached && (
                    <Badge variant="light" color="blue" leftSection={<IconUsb size={12} />}>
                      on USB
                    </Badge>
                  )}
                  {!n.manageable && (
                    <Badge variant="outline" color="gray" leftSection={<IconLock size={12} />}>
                      read-only
                    </Badge>
                  )}
                  {site && <Badge variant="outline" color="gray">{site}</Badge>}
                  {n.job && (
                    <Badge component={Link} to={`/jobs/${n.job.id}`} variant="light" color={n.job.state === "running" ? "blue" : "gray"} leftSection={<IconStack2 size={12} />} style={{ cursor: "pointer" }}>
                      in job #{n.job.id}
                    </Badge>
                  )}
                  {n.relay && (
                    <Badge component={Link} to={`/nodes/${n.relay.nodeId}`} variant="outline" color="indigo" leftSection={<IconRoute size={12} />} style={{ cursor: "pointer", textTransform: "none" }}>
                      through {n.relay.name}
                    </Badge>
                  )}
                </Group>
              }
              subtitle={[n.board?.toUpperCase(), n.backend, n.fw ? `firmware ${n.fw}` : null, n.halowMode ? `HaLow ${n.halowMode}` : null, n.ip, n.factoryMac]
                .filter(Boolean)
                .join(" · ")}
              actions={
                <>
                  {isOperator && (
                    <Button variant="default" leftSection={<IconPencil size={16} />} onClick={() => setEditing(true)}>
                      Edit
                    </Button>
                  )}
                  {isAdmin && (
                    <Button variant="default" leftSection={<IconKey size={16} />} onClick={() => setCreds(true)}>
                      Login
                    </Button>
                  )}
                </>
              }
            />
            {editing && <EditNodeModal node={n} onClose={() => setEditing(false)} />}
            {creds && <CredentialsModal node={n} onClose={() => setCreds(false)} />}
            {n.via?.approved === false && (
              <Stack mb="md">
                <UnapprovedPhoneAlert node={n} />
              </Stack>
            )}
            {!n.manageable && (
              <Stack mb="md">
                <ReadOnlyExplanation node={n} />
              </Stack>
            )}
            <Tabs value={tab} onChange={(v) => navigate(`/nodes/${id}${v && v !== "overview" ? `/${v}` : ""}`)} keepMounted={false}>
              <Tabs.List mb="md">
                <Tabs.Tab value="overview" leftSection={<IconListDetails size={16} />}>
                  Overview
                </Tabs.Tab>
                <Tabs.Tab value="location" leftSection={<IconMapPin size={16} />}>
                  Location
                </Tabs.Tab>
                <Tabs.Tab value="config" leftSection={<IconSettings size={16} />}>
                  Configuration
                </Tabs.Tab>
                <Tabs.Tab value="stats" leftSection={<IconChartLine size={16} />}>
                  Statistics
                </Tabs.Tab>
                <Tabs.Tab value="actions" leftSection={<IconTool size={16} />}>
                  Actions
                </Tabs.Tab>
              </Tabs.List>
              <Tabs.Panel value="overview">
                <NodeOverview detail={d} />
              </Tabs.Panel>
              <Tabs.Panel value="config">
                <NodeConfigTab node={n} />
              </Tabs.Panel>
              <Tabs.Panel value="location">
                <Suspense fallback={<Loading label="Loading the map…" />}>
                  <NodeLocation node={n} />
                </Suspense>
              </Tabs.Panel>
              <Tabs.Panel value="stats">
                <Suspense fallback={<Loading label="Loading charts…" />}>
                  <NodeStats node={n} />
                </Suspense>
              </Tabs.Panel>
              <Tabs.Panel value="actions">
                <NodeActions node={n} />
              </Tabs.Panel>
            </Tabs>
          </>
        );
      }}
    </QueryView>
  );
}
