/*
 * Global config → HaLow networks and meshes: every HaLow network (GET /halow-networks): each access point with its
 * stations (Change opens the network job for that AP: every station changes with it) and each mesh; and the meshes
 * the server plans (GET /meshes), with New mesh for admins.
 */
import { Anchor, Badge, Button, Group, Modal, Paper, Select, SimpleGrid, Stack, Text, TextInput, Textarea } from "@mantine/core";
import { IconAccessPoint, IconPlus, IconTopologyRing } from "@tabler/icons-react";
import { HALOW_REGIONS, meshCreateSchema, type HalowNetworkSummary, type MeshSummary, type MeshView } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { api } from "../../api/client";
import { notifySuccess } from "../../api/errors";
import { cfgKeys, useHalowNetworks, useMeshes } from "../../api/configSets";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { Dot, Empty, InfoAlert, PageHeader, QueryView, RelativeTime, SectionCard } from "../../components/common";
import { defaultMeshDoc, firstChannel, meshChannelOptions, meshDraftToDoc, privateSubnet24 } from "../../lib/meshes";
import { GlobalConfigTabs, MeshStatusBadge } from "./parts";

function NewMeshModal({ meshes, onClose }: { meshes: MeshSummary[]; onClose: () => void }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [doc, setDoc] = useState(() => defaultMeshDoc(meshes.map((m) => m.subnet)));
  const body = { name: name.trim(), description: description.trim() || undefined, doc: meshDraftToDoc(doc) };
  const parsed = meshCreateSchema.safeParse(body);
  const create = useMutation({
    mutationFn: () => api.post<{ mesh: MeshView }>("/meshes", body),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: cfgKeys.meshesAll });
      void qc.invalidateQueries({ queryKey: cfgKeys.halowNetworks });
      notifySuccess(`"${r.mesh.name}" was made. Add its units, look at the plan, then Apply.`, "Mesh made");
      onClose();
      navigate(`/config/meshes/${r.mesh.id}/members`);
    },
  });
  return (
    <Modal opened onClose={onClose} title="New HaLow mesh">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (parsed.success) create.mutate();
        }}
      >
        <Stack gap="sm">
          <TextInput label="Name" placeholder="Harbour mesh" value={name} onChange={(e) => setName(e.currentTarget.value)} maxLength={60} required data-autofocus />
          <Textarea label="Description (optional)" value={description} onChange={(e) => setDescription(e.currentTarget.value)} maxLength={500} autosize minRows={2} />
          <TextInput
            label="Mesh ID"
            description="The HaLow SSID every member uses (halow.ssid)."
            placeholder="HARBOUR-MESH"
            value={doc.ssid}
            onChange={(e) => setDoc({ ...doc, ssid: e.currentTarget.value })}
            maxLength={32}
            required
          />
          <Group grow align="flex-start">
            <Select
              label="Region"
              data={HALOW_REGIONS}
              value={doc.region}
              onChange={(r) => r && setDoc({ ...doc, region: r, ...firstChannel(r, doc.bw) })}
              allowDeselect={false}
            />
            <Select
              label="Channel"
              data={meshChannelOptions(doc.region)}
              value={`${doc.channel}:${doc.bw}`}
              onChange={(v) => {
                if (!v) return;
                const [ch, bw] = v.split(":").map(Number);
                setDoc({ ...doc, channel: ch!, bw: bw as 1 | 2 | 4 | 8 });
              }}
              allowDeselect={false}
              searchable
            />
          </Group>
          <TextInput
            label="Subnet"
            description="The mesh's /24: gateway k is .k, with DHCP pool .100+25(k-1) to .124+25(k-1)."
            value={doc.subnet}
            onChange={(e) => setDoc({ ...doc, subnet: e.currentTarget.value })}
            error={doc.subnet && !privateSubnet24(doc.subnet) ? "A private /24, such as 10.60.0.0/24" : undefined}
            ff="monospace"
          />
          <Text size="xs" c="dimmed">
            The server makes a WPA3 password for the mesh. Nothing changes on any unit until you Apply.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={create.isPending} disabled={!parsed.success}>
              Make mesh
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

function UnitsList({ units }: { units: HalowNetworkSummary["units"] }) {
  if (!units.length) return <Text size="sm" c="dimmed">no units</Text>;
  return (
    <Group gap={6} wrap="wrap">
      {units.map((u) => (
        <Badge
          key={u.nodeId}
          component={Link}
          to={`/nodes/${u.nodeId}`}
          variant="light"
          color={u.online ? "teal" : "gray"}
          tt="none"
          leftSection={<Dot color={u.online ? "teal" : "gray"} />}
          style={{ cursor: "pointer" }}
        >
          {u.name} · {u.role}
        </Badge>
      ))}
    </Group>
  );
}

function NetworksCard({ networks }: { networks: HalowNetworkSummary[] }) {
  const { isOperator } = useRole();
  const navigate = useNavigate();
  return (
    <SimpleGrid cols={{ base: 1, lg: 2 }} spacing="md">
      {networks.map((n) => (
        <Paper key={`${n.kind}:${n.id}`} withBorder radius="md" p="md">
          <Stack gap="xs">
            <Group justify="space-between" wrap="nowrap" align="flex-start">
              <Group gap="xs" wrap="nowrap">
                {n.kind === "ap" ? <IconAccessPoint size={20} /> : <IconTopologyRing size={20} />}
                <Stack gap={0}>
                  <Text fw={600}>{n.name}</Text>
                  <Text size="xs" c="dimmed">
                    {n.kind === "ap" ? "Access point network" : "Mesh"} · SSID {n.ssid ?? "—"}
                    {n.region ? ` · ${n.region}` : ""}
                    {n.channel ? ` · channel ${n.channel}` : ""}
                    {n.bw ? `, ${n.bw} MHz` : ""}
                  </Text>
                </Stack>
              </Group>
              {n.kind === "ap" ? (
                isOperator && (
                  <Button size="xs" variant="light" onClick={() => navigate(`/jobs/new/network?ap=${n.id}`)}>
                    Change
                  </Button>
                )
              ) : (
                <Button size="xs" variant="light" component={Link} to={`/config/meshes/${n.id}`}>
                  Open mesh
                </Button>
              )}
            </Group>
            <UnitsList units={n.units} />
          </Stack>
        </Paper>
      ))}
    </SimpleGrid>
  );
}

export function HalowPage() {
  const { isAdmin, isOperator } = useRole();
  const networks = useHalowNetworks();
  const meshes = useMeshes();
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  return (
    <>
      <PageHeader
        title="Global config"
        subtitle="HaLow networks: access points with their stations, and meshes of RC32 units the server plans and applies as one job."
        actions={
          isAdmin ? (
            <Button leftSection={<IconPlus size={16} />} onClick={() => setCreating(true)} disabled={!meshes.data}>
              New mesh
            </Button>
          ) : undefined
        }
      />
      <GlobalConfigTabs />
      <Stack gap="md">
        <SectionCard title="HaLow networks">
          <Stack gap="sm">
            <Text size="sm" c="dimmed">
              An access point's network changes with a network job: every station with its AP, each with a revert timer.
              {!isOperator && " Operators and admins change networks."}
            </Text>
            <QueryView query={networks} loadingLabel="Loading the HaLow networks…">
              {(list) =>
                list.length === 0 ? (
                  <Empty icon={<IconAccessPoint size={26} />} title="No HaLow networks yet">
                    HaLow access points and meshes show up here once their units report.
                  </Empty>
                ) : (
                  <NetworksCard networks={list} />
                )
              }
            </QueryView>
          </Stack>
        </SectionCard>

        <SectionCard title="Meshes">
          <Stack gap="sm">
            <Text size="sm" c="dimmed">
              A mesh of RC32 units: 1 to 4 gateways (each with its own number, address and DHCP pool) and points that pick a gateway. The server plans it and applies it
              as one job that goes back by itself if anything fails.
            </Text>
            {!isAdmin && <InfoAlert>Admins plan and apply meshes; operators may move a point to another gateway on a mesh's Live tab.</InfoAlert>}
            <QueryView query={meshes} loadingLabel="Loading the meshes…">
              {(list) => (
                <DataTable<MeshSummary>
                  data={list}
                  rowKey={(m) => m.id}
                  itemsName="meshes"
                  minWidth={860}
                  onRowClick={(m) => navigate(`/config/meshes/${m.id}`)}
                  initialSort={{ key: "name", dir: "asc" }}
                  empty={
                    <Empty icon={<IconTopologyRing size={26} />} title="No meshes yet">
                      {isAdmin ? "New mesh plans one: pick RC32 units, their roles, and apply." : "Admins plan meshes here."}
                    </Empty>
                  }
                  columns={[
                    {
                      key: "name",
                      header: "Mesh",
                      sort: (m) => m.name.toLowerCase(),
                      render: (m) => (
                        <Stack gap={0}>
                          <Anchor component={Link} to={`/config/meshes/${m.id}`} size="sm" fw={600} onClick={(e) => e.stopPropagation()}>
                            {m.name}
                          </Anchor>
                          {m.description && (
                            <Text size="xs" c="dimmed" lineClamp={1}>
                              {m.description}
                            </Text>
                          )}
                        </Stack>
                      ),
                    },
                    { key: "status", header: "Status", sort: (m) => m.status, render: (m) => <MeshStatusBadge status={m.status} />, filter: (m) => m.status },
                    {
                      key: "members",
                      header: "Members",
                      sort: (m) => m.members,
                      render: (m) => (
                        <Text size="sm">
                          {m.gateways} gateway{m.gateways === 1 ? "" : "s"} · {m.points} point{m.points === 1 ? "" : "s"}
                          <Text span c="dimmed" inherit>
                            {" "}({m.online}/{m.members} online)
                          </Text>
                        </Text>
                      ),
                    },
                    { key: "radio", header: "Radio", render: (m) => <Text size="sm">{m.region}, channel {m.channel}</Text> },
                    { key: "subnet", header: "Subnet", render: (m) => <Text size="sm" ff="monospace">{m.subnet}</Text> },
                    {
                      key: "rev",
                      header: "Revision",
                      wide: true,
                      sort: (m) => m.updatedAt,
                      render: (m) => (
                        <Text size="sm">
                          {m.rev}
                          {m.appliedRev !== null && m.appliedRev !== m.rev ? ` (units run ${m.appliedRev})` : ""} · <RelativeTime value={m.updatedAt} />
                        </Text>
                      ),
                    },
                  ]}
                />
              )}
            </QueryView>
          </Stack>
        </SectionCard>
      </Stack>
      {creating && meshes.data && <NewMeshModal meshes={meshes.data} onClose={() => setCreating(false)} />}
    </>
  );
}
