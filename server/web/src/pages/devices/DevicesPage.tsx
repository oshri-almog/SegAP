import { Anchor, Button, Group, Paper, SegmentedControl, Select, Stack, Text, Tooltip } from "@mantine/core";
import { IconBatteryCharging, IconDevices, IconKey, IconQrcode } from "@tabler/icons-react";
import type { DeviceSummary } from "@segap/shared";
import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useDevices } from "../../api/hooks";
import { useLinuxBoards } from "../../api/linuxPasswords";
import { useRole } from "../../auth/roles";
import { DataTable } from "../../components/DataTable";
import { EngineBadge, Empty, OnlineBadge, PageHeader, QueryView, RelativeTime } from "../../components/common";
import { ALL, SearchInput, SiteFilter, siteMatches, useSiteNames } from "../../components/filters";
import { hotspotColumns } from "../../components/hotspotActions";
import { DeviceTypeBadge, DeviceTypeIcon, isRouter, typeLabel } from "../../components/deviceType";
import { DASH, formatPct } from "../../lib/format";
import { matchesQuery } from "../../lib/sort";
import { LinuxPasswordsDialog } from "./LinuxPasswords";

export function BatteryText({ battery }: { battery: DeviceSummary["battery"] }) {
  if (!battery || battery.pct === null) return <Text size="sm" c="dimmed">{DASH}</Text>;
  const low = battery.pct < 20 && !battery.charging;
  return (
    <Tooltip label={[battery.charging ? "charging" : "on battery", battery.tempC !== null ? `${battery.tempC.toFixed(1)} °C` : null].filter(Boolean).join(" · ")} withArrow>
      <Group gap={4} wrap="nowrap">
        <Text size="sm" c={low ? "red" : undefined} fw={low ? 600 : undefined}>
          {formatPct(battery.pct)}
        </Text>
        {battery.charging && <IconBatteryCharging size={15} color="var(--mantine-color-teal-6)" />}
      </Group>
    </Tooltip>
  );
}

export function DevicesPage() {
  const devices = useDevices();
  const navigate = useNavigate();
  const { isAdmin, isOperator } = useRole();
  const siteName = useSiteNames();
  const [query, setQuery] = useState("");
  const [site, setSite] = useState(ALL);
  const [state, setState] = useState("all");
  const [engine, setEngine] = useState<string | null>(null);
  const [type, setType] = useState("all");
  const boards = useLinuxBoards(isAdmin).data ?? [];
  const [passwords, setPasswords] = useState(false);

  const filtered = useMemo(
    () =>
      (devices.data ?? []).filter(
        (d) =>
          matchesQuery(query, d.name, d.model, d.id, d.appVersion, d.engine?.ssid, d.engine?.profileName, d.os, typeLabel(d)) &&
          siteMatches(site, d.siteId) &&
          (state === "all" || (state === "online") === d.online) &&
          (!engine || d.engine?.state === engine) &&
          (type === "all" || (d.platform ?? "android") === type),
      ),
    [devices.data, query, site, state, engine, type],
  );

  return (
    <>
      <PageHeader
        title="Devices"
        subtitle="SegAP phones and routers enrolled on this server"
        actions={
          isAdmin && (
            <>
              {boards.length > 0 && (
                <Button variant="default" leftSection={<IconKey size={16} />} onClick={() => setPasswords(true)}>
                  Set SegAP passwords…
                </Button>
              )}
              <Button component={Link} to="/admin/enrollment" variant="light" leftSection={<IconQrcode size={16} />}>
                Enroll a device
              </Button>
            </>
          )
        }
      />
      {passwords && <LinuxPasswordsDialog boards={boards} onClose={() => setPasswords(false)} />}
      <Paper withBorder radius="md" p="sm">
        <Stack gap="sm">
          <Group gap="sm" wrap="wrap">
            <SearchInput value={query} onChange={setQuery} placeholder="Name, model, version…" />
            <SiteFilter value={site} onChange={setSite} />
            <SegmentedControl
              size="sm"
              value={type}
              onChange={setType}
              aria-label="Type"
              data={[
                { value: "all", label: "All types" },
                { value: "android", label: "Phones" },
                { value: "openwrt", label: "Routers" },
              ]}
            />
            <SegmentedControl
              size="sm"
              value={state}
              onChange={setState}
              data={[
                { value: "all", label: "All" },
                { value: "online", label: "Online" },
                { value: "offline", label: "Offline" },
              ]}
            />
            <Select
              placeholder="Hotspot: any"
              clearable
              value={engine}
              onChange={setEngine}
              data={["RUNNING", "STARTING", "STOPPED", "FAILED", "UNKNOWN"].map((s) => ({ value: s, label: `Hotspot ${s.toLowerCase()}` }))}
              w={170}
              size="sm"
            />
          </Group>
          <QueryView query={devices} loadingLabel="Loading devices…">
            {(list) =>
              list.length === 0 ? (
                <Empty icon={<IconDevices size={26} />} title="No devices yet">
                  Create an enrollment code in Admin → Enrollment. On a phone, scan its QR code with the camera, or type the server
                  address and the code in SegAP under Management server; on a router, enter them in LuCI → SegAP → Management.
                </Empty>
              ) : (
                <DataTable
                  data={filtered}
                  rowKey={(d) => d.id}
                  minWidth={1320}
                  onRowClick={(d) => navigate(`/devices/${d.id}`)}
                  initialSort={{ key: "name", dir: "asc" }}
                  empty={<Empty title="No devices match the filters">Clear the search or pick another site, type or state.</Empty>}
                  columns={[
                    {
                      key: "name",
                      header: "Device",
                      render: (d) => (
                        <Group gap={8} wrap="nowrap">
                          <DeviceTypeIcon platform={d.platform} size={18} />
                          <Stack gap={0}>
                            <Anchor component={Link} to={`/devices/${d.id}`} size="sm" fw={600} onClick={(e) => e.stopPropagation()}>
                              {d.name}
                            </Anchor>
                            <Text size="xs" c="dimmed">
                              {(isRouter(d) ? [d.model, d.os] : [d.model, d.android ? `Android ${d.android}` : null]).filter(Boolean).join(" · ") || DASH}
                            </Text>
                          </Stack>
                        </Group>
                      ),
                      sort: (d) => d.name,
                    },
                    { key: "type", header: "Type", render: (d) => <DeviceTypeBadge platform={d.platform} />, sort: (d) => typeLabel(d) },
                    { key: "site", header: "Site", render: (d) => siteName(d.siteId) ?? <Text size="sm" c="dimmed">{DASH}</Text>, sort: (d) => siteName(d.siteId), wide: true },
                    { key: "online", header: "State", render: (d) => <OnlineBadge online={d.online} lastSeenAt={d.lastSeenAt} />, sort: (d) => (d.online ? 1 : 0) },
                    {
                      key: "engine",
                      header: "Hotspot",
                      render: (d) => (
                        <Stack gap={0}>
                          <EngineBadge state={d.engine?.state} />
                          {d.engine?.ssid && (
                            <Text size="xs" c="dimmed">
                              {d.engine.ssid}
                            </Text>
                          )}
                        </Stack>
                      ),
                      sort: (d) => d.engine?.state,
                    },
                    ...hotspotColumns(isOperator),
                    { key: "clients", header: "Clients", render: (d) => d.clientCount, sort: (d) => d.clientCount, align: "right" },
                    { key: "rc32", header: "RC32", render: (d) => d.rc32Count, sort: (d) => d.rc32Count, align: "right" },
                    { key: "battery", header: "Battery", render: (d) => <BatteryText battery={d.battery} />, sort: (d) => d.battery?.pct },
                    { key: "app", header: "SegAP", render: (d) => d.appVersion ?? DASH, sort: (d) => d.appVersion, wide: true },
                    { key: "seen", header: "Last seen", render: (d) => (d.online ? <Text size="sm">now</Text> : <RelativeTime value={d.lastSeenAt} />), sort: (d) => (d.online ? "9999" : d.lastSeenAt) },
                  ]}
                />
              )
            }
          </QueryView>
        </Stack>
      </Paper>
    </>
  );
}
