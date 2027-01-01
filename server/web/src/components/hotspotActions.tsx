/*
 * A device's hotspot from the lists (Dashboard, Devices) and its own page: start or stop it, and choose the profile it
 * uses, among the ones from its config set and its own. While the config set chooses the profile, the choice is locked:
 * another one would be put back at the next sync.
 */
import { Badge, Button, Group, Select, Text, Tooltip, type MantineSize } from "@mantine/core";
import { modals } from "@mantine/modals";
import { IconPlayerPlay, IconPlayerStop } from "@tabler/icons-react";
import type { DeviceProfileRef, DeviceSummary } from "@segap/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, seg } from "../api/client";
import { notifySuccess } from "../api/errors";
import { qk } from "../api/hooks";
import { useRole } from "../auth/roles";
import type { Column } from "./DataTable";
import { deviceNoun } from "./deviceType";
import { DASH } from "../lib/format";

export function offlineTip(online: boolean, noun: "phone" | "router" = "phone"): string | undefined {
  return online ? undefined : `The ${noun} is offline: actions need it connected to the server.`;
}

const isRunning = (state: string | null | undefined) => state === "RUNNING" || state === "STARTING";

function useRefreshDevice(id: string) {
  const qc = useQueryClient();
  return () => {
    void qc.invalidateQueries({ queryKey: qk.deviceLists });
    void qc.invalidateQueries({ queryKey: qk.device(id) });
    void qc.invalidateQueries({ queryKey: qk.deviceConfigAll(id) });
    void qc.invalidateQueries({ queryKey: qk.deviceHistory(id) });
  };
}

/** Start, or Stop (asked first). [state]: fresher than the summary's, when the page has it. */
export function HotspotButton({ device, state = device.engine?.state, size = "xs" }: { device: DeviceSummary; state?: string | null; size?: MantineSize | "compact-xs" }) {
  const refresh = useRefreshDevice(device.id);
  const noun = deviceNoun(device);
  const hotspot = useMutation({
    mutationFn: (action: "start" | "stop") => api.post<{ state: string }>(`/devices/${seg(device.id)}/hotspot`, { action }),
    onSuccess: (r, action) => notifySuccess(`${device.name}: hotspot ${action === "start" ? "started" : "stopped"} (${r.state.toLowerCase()}).`),
    onSettled: refresh,
  });
  const stop = () =>
    modals.openConfirmModal({
      title: `Stop the hotspot of ${device.name}?`,
      children: (
        <Text size="sm">
          Every device on the {noun}'s {device.board?.carriers ? "Wi-Fi" : "networks"} loses its connection until the hotspot is started again.
          {device.board?.carriers && " This stops all its hotspots, those of its HaLow boards too: each of these restarts for it, about 15 seconds. HaLow access points and Ethernet stay on."}
        </Text>
      ),
      labels: { confirm: "Stop hotspot", cancel: "Cancel" },
      confirmProps: { color: "red" },
      onConfirm: () => hotspot.mutate("stop"),
    });
  const running = isRunning(state);
  return (
    <Tooltip label={offlineTip(device.online, noun)} disabled={device.online} withArrow>
      <Group gap={6} wrap="nowrap" w="fit-content">
        <Button
          size={size}
          color={running ? "red" : undefined}
          variant={running ? "light" : "filled"}
          leftSection={running ? <IconPlayerStop size={14} /> : <IconPlayerPlay size={14} />}
          onClick={running ? stop : () => hotspot.mutate("start")}
          loading={hotspot.isPending}
          disabled={!device.online}
          aria-label={`${running ? "Stop" : "Start"} the hotspot of ${device.name}`}
        >
          {running ? "Stop" : "Start"}
        </Button>
      </Group>
    </Tooltip>
  );
}

/** The select's data: the set's profiles and the device's own, in groups once it holds a set's. */
export function profileOptions(profiles: readonly DeviceProfileRef[], setName: string | undefined) {
  const item = (p: DeviceProfileRef) => ({ value: p.id, label: p.name || p.id });
  const fromSet = profiles.filter((p) => p.fromSet);
  const own = profiles.filter((p) => !p.fromSet);
  if (fromSet.length === 0) return own.map(item);
  return [
    { group: `Global${setName ? `: ${setName}` : ""}`, items: fromSet.map(item) },
    ...(own.length > 0 ? [{ group: "Local: this device's own", items: own.map(item) }] : []),
  ];
}

/** The profile the hotspot uses, as a drop-down; choosing another one asks first. */
export function ProfileSelect({ device, state = device.engine?.state, label, description, w }: {
  device: DeviceSummary; state?: string | null; label?: string; description?: string; w?: number;
}) {
  const { isOperator } = useRole();
  const refresh = useRefreshDevice(device.id);
  const running = isRunning(state);
  const active = device.activeProfileId;
  const locked = device.configSet?.choosesProfile ? device.configSet.name : null;
  const choose = useMutation({
    mutationFn: (profileId: string) => api.post(`/devices/${seg(device.id)}/profile`, { profileId }),
    onSuccess: () => notifySuccess(`${device.name}: ${running ? "profile changed, the hotspot restarts with its settings." : "profile changed, it is used at the next start."}`),
    onSettled: refresh,
  });
  const ask = (id: string | null) => {
    if (!id || id === active) return;
    const p = device.profiles.find((x) => x.id === id);
    modals.openConfirmModal({
      title: `${device.name}: use profile "${p?.name ?? id}"?`,
      children: (
        <Text size="sm">
          {running
            ? "The hotspot is running: it restarts with this profile's Wi-Fi name, channel and radio settings. Connected devices drop off briefly."
            : "The hotspot uses this profile at its next start."}
        </Text>
      ),
      labels: { confirm: "Use this profile", cancel: "Cancel" },
      onConfirm: () => choose.mutate(id),
    });
  };
  const tip = locked ? `The config set ${locked} chooses the profile in use: change it in the set (Global config).` : offlineTip(device.online, deviceNoun(device));
  return (
    <Tooltip label={tip} disabled={!tip} withArrow multiline maw={300}>
      <div style={{ width: w }}>
        <Select
          label={label}
          aria-label={label ? undefined : `Profile of ${device.name}`}
          description={description}
          size={label ? "sm" : "xs"}
          data={profileOptions(device.profiles, device.configSet?.name)}
          value={active}
          onChange={ask}
          disabled={!isOperator || !device.online || !!locked || device.profiles.length === 0 || choose.isPending}
          placeholder={device.profiles.length === 0 ? "No profiles" : "Choose…"}
          allowDeselect={false}
          comboboxProps={{ width: "max-content", position: "bottom-start" }}
        />
      </div>
    </Tooltip>
  );
}

const activeProfile = (d: DeviceSummary) => d.profiles.find((p) => p.id === d.activeProfileId) ?? null;

/** The device lists' columns: the profile in use with where it comes from, and (operators) Start or Stop. */
export function hotspotColumns(isOperator: boolean): Column<DeviceSummary>[] {
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return [
    {
      key: "profile",
      header: "Profile",
      render: (d) => {
        const p = activeProfile(d);
        const where = p && (
          <Tooltip label={p.fromSet ? `From the config set ${d.configSet?.name ?? ""}` : "This device's own profile"} withArrow>
            <Badge size="xs" variant="light" color={p.fromSet ? "blue" : "gray"} tt="none" style={{ flexShrink: 0 }}>
              {p.fromSet ? "Global" : "Local"}
            </Badge>
          </Tooltip>
        );
        return (
          <Group gap={6} wrap="nowrap" onClick={stop} w="fit-content">
            {isOperator ? <ProfileSelect device={d} w={150} /> : <Text size="sm">{p?.name ?? DASH}</Text>}
            {where}
          </Group>
        );
      },
      sort: (d) => activeProfile(d)?.name,
    },
    ...(isOperator
      ? [{
          key: "action",
          header: "Action",
          render: (d: DeviceSummary) => (
            <div onClick={stop} style={{ width: "fit-content" }}>
              <HotspotButton device={d} size="compact-xs" />
            </div>
          ),
        }]
      : []),
  ];
}
