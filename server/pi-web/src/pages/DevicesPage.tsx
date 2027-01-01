/* Devices: everything that is connected, to search, filter and sort; a fixed IP or a block from the row; the map as a tree. */
import { ActionIcon, Badge, Group, Menu, Select, Stack, Text, TextInput, useMatches } from "@mantine/core";
import { IconBan, IconDevices, IconDots, IconPin, IconSearch, IconSortAscending, IconSortDescending } from "@tabler/icons-react";
import { useMemo, useState } from "react";
import type { Column } from "@web/components/DataTable";
import { Empty, InfoAlert, Loading, Mono, SectionCard } from "@web/components/basics";
import { DASH, formatBytes, formatDuration, formatKbps } from "@web/lib/format";
import { normalizeMac } from "@web/lib/ipv4";
import type { StaticLease } from "@web/lib/phoneConfig";
import { EditorTable } from "@web/pages/devices/config/EditorTable";
import { LeaseModal } from "@web/pages/devices/config/FixedIpsEditor";
import { NetworkTree } from "../components/NetworkTree";
import { PageTitle } from "../components/parts";
import { useDraft } from "../draft";
import { type DeviceRow, SORTS, type SortKey, deviceRows, findDevices, networksOf, signalWord } from "../lib/devices";
import { useStatus } from "../status";

/** To and from the device, one below the other. */
const Pair = ({ down, up }: { down: string; up: string }) => (
  <Text size="sm" style={{ whiteSpace: "nowrap" }} component="div">
    <div aria-label={`to the device ${down}`}>↓ {down}</div>
    <div aria-label={`from the device ${up}`}>↑ {up}</div>
  </Text>
);

function Signal({ rssi }: { rssi: number | null }) {
  if (rssi === null) return <Text size="sm" c="dimmed">{DASH}</Text>;
  return (
    <Text size="sm" style={{ whiteSpace: "nowrap" }}>
      {signalWord(rssi)}{" "}
      <Text span size="xs" c="dimmed" display={{ base: "inline", sm: "block" }}>
        {rssi} dBm
      </Text>
    </Text>
  );
}

export default function DevicesPage() {
  const status = useStatus();
  const d = useDraft();
  const [query, setQuery] = useState("");
  const [network, setNetwork] = useState<string | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "network", dir: "asc" });
  const [fixing, setFixing] = useState<DeviceRow | null>(null);
  const cards = useMatches({ base: true, sm: false }, { getInitialValueInEffect: false });

  const rows = useMemo(() => deviceRows(status.data, d.config), [status.data, d.config]);
  const networks = networksOf(rows);
  // a network without devices any more must not hide everything
  const chosen = networks.some((n) => n.value === network) ? network : null;
  const shown = findDevices(rows, query, chosen);
  const wifi = rows.filter((r) => r.kind === "wifi").length;
  const config = d.config;
  const leaseOf = (mac: string) => config?.staticLeases.find((l) => normalizeMac(l.mac) === normalizeMac(mac)) ?? null;
  const blocked = (mac: string) => config?.blockedMacs.some((m) => normalizeMac(m) === normalizeMac(mac)) ?? false;
  const block = (mac: string) => config && d.change({ ...config, blockedMacs: [...config.blockedMacs, normalizeMac(mac) ?? mac] });
  const unblock = (mac: string) => config && d.change({ ...config, blockedMacs: config.blockedMacs.filter((m) => normalizeMac(m) !== normalizeMac(mac)) });
  const fix = (l: StaticLease) => {
    if (config) d.change({ ...config, staticLeases: [...config.staticLeases.filter((x) => normalizeMac(x.mac) !== normalizeMac(l.mac)), l] });
    setFixing(null);
  };

  const columns: Column<DeviceRow>[] = [
    {
      key: "name",
      header: SORTS.name.label,
      sort: SORTS.name.value,
      render: (r) => (
        <Stack gap={0}>
          <Text size="sm" fw={500} c={r.name ? undefined : "dimmed"} lineClamp={2} title={r.name}>
            {r.name || "No name"}
          </Text>
          <Mono size="xs">{r.mac}</Mono>
          {(leaseOf(r.mac) || blocked(r.mac)) && (
            <Group gap={4} mt={2}>
              {leaseOf(r.mac) && <Badge size="xs" variant="light" tt="none">fixed IP</Badge>}
              {blocked(r.mac) && <Badge size="xs" variant="light" color="red" tt="none">blocked</Badge>}
            </Group>
          )}
        </Stack>
      ),
    },
    { key: "ip", header: SORTS.ip.label, sort: SORTS.ip.value, render: (r) => (r.ip ? <span style={{ whiteSpace: "nowrap" }}><Mono>{r.ip}</Mono></span> : <Text size="sm" c="dimmed">getting one…</Text>) },
    {
      key: "network",
      header: SORTS.network.label,
      sort: SORTS.network.value,
      render: (r) => (
        <Stack gap={0}>
          <Text size="sm" lineClamp={2}>{r.network}</Text>
          <Text size="xs" c="dimmed">{r.via}</Text>
        </Stack>
      ),
    },
    { key: "rssi", header: SORTS.rssi.label, sort: SORTS.rssi.value, render: (r) => <Signal rssi={r.rssi} /> },
    { key: "rate", header: SORTS.rate.label, sort: SORTS.rate.value, render: (r) => (r.down === null && r.up === null ? DASH : <Pair down={formatKbps(r.down)} up={formatKbps(r.up)} />) },
    { key: "bytes", header: SORTS.bytes.label, sort: SORTS.bytes.value, render: (r) => (r.downBytes === null && r.upBytes === null ? DASH : <Pair down={formatBytes(r.downBytes)} up={formatBytes(r.upBytes)} />) },
    {
      key: "since",
      header: SORTS.since.label,
      sort: SORTS.since.value,
      render: (r) => (r.active ? (r.since === null ? "now" : formatDuration(r.since)) : <Text size="sm" c="dimmed">seen {formatDuration(-(r.since ?? 0))} ago</Text>),
    },
    {
      key: "actions",
      header: "",
      align: "right",
      render: (r) =>
        r.kind === "wifi" &&
        config && (
          <Menu position="bottom-end" withArrow>
            <Menu.Target>
              <ActionIcon variant="subtle" aria-label={`Actions for ${r.name || r.mac}`}>
                <IconDots size={18} />
              </ActionIcon>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item leftSection={<IconPin size={16} />} onClick={() => setFixing(r)} disabled={d.saving}>
                {leaseOf(r.mac) ? "Change its fixed IP" : "Give it a fixed IP"}
              </Menu.Item>
              <Menu.Item leftSection={<IconBan size={16} />} color="red" onClick={() => (blocked(r.mac) ? unblock(r.mac) : block(r.mac))} disabled={d.saving}>
                {blocked(r.mac) ? "Don't block it" : "Block it in all networks"}
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        ),
    },
  ];

  if (!status.data) return status.error ? <InfoAlert color="red" title="The devices can't be loaded">{status.error.message}</InfoAlert> : <Loading />;
  return (
    <>
      <PageTitle text="Everything that is connected to SegAP's networks, and to the HaLow networks behind boards on USB.">Devices</PageTitle>
      <SectionCard>
        <Stack gap="sm">
          <Group gap="sm" align="flex-end">
            <TextInput
              aria-label="Search"
              placeholder="Name, MAC or IP address"
              leftSection={<IconSearch size={16} />}
              value={query}
              onChange={(e) => setQuery(e.currentTarget.value)}
              w={{ base: "100%", xs: 240 }}
            />
            <Select aria-label="Network" placeholder="All networks" data={networks} value={chosen} onChange={setNetwork} clearable w={{ base: "100%", xs: 220 }} />
            <Group gap={6} wrap="nowrap" hiddenFrom="sm" w="100%">
              <Select
                aria-label="Sort by"
                data={Object.entries(SORTS).map(([value, s]) => ({ value, label: `Sort by: ${s.label}` }))}
                value={sort.key}
                onChange={(v) => v && setSort({ key: v as SortKey, dir: sort.dir })}
                allowDeselect={false}
                style={{ flex: 1 }}
              />
              <ActionIcon variant="default" aria-label={sort.dir === "asc" ? "Sort the other way round (now ascending)" : "Sort the other way round (now descending)"} onClick={() => setSort({ ...sort, dir: sort.dir === "asc" ? "desc" : "asc" })}>
                {sort.dir === "asc" ? <IconSortAscending size={18} /> : <IconSortDescending size={18} />}
              </ActionIcon>
            </Group>
            <Text size="sm" c="dimmed" role="status">
              {shown.length === rows.length ? `${wifi} on Wi-Fi, ${rows.length - wifi} over HaLow` : `${shown.length} of ${rows.length} devices`}
            </Text>
          </Group>
          <EditorTable
            // the table keeps its own order; the cards follow the choice above
            key={cards ? `${sort.key}${sort.dir}` : "table"}
            ownPage
            data={shown}
            columns={columns}
            rowKey={(r) => r.key}
            initialSort={cards ? sort : { key: "network", dir: "asc" }}
            minWidth={880}
            itemsName="devices"
            empty={
              <Empty icon={<IconDevices size={24} />} title={rows.length > 0 ? "Nothing found" : "No devices"}>
                {rows.length > 0
                  ? "No device fits the search and the filter."
                  : status.data.state === "running"
                    ? "Nothing is connected at the moment. Join with the Wi-Fi name and the password of a network."
                    : "SegAP is stopped. Start it on the Status page."}
              </Empty>
            }
          />
        </Stack>
      </SectionCard>
      <SectionCard title="Map">
        <NetworkTree status={status.data} rows={rows} />
      </SectionCard>
      {fixing && config && (
        <LeaseModal
          config={config}
          initial={leaseOf(fixing.mac)}
          suggested={{ mac: normalizeMac(fixing.mac) ?? fixing.mac, groupId: fixing.networkId, ip: fixing.ip, label: fixing.name }}
          ownPage
          clients={[]}
          onClose={() => setFixing(null)}
          onSave={fix}
        />
      )}
    </>
  );
}
