/*
 * react-query hooks for the global configuration (CONFIG-SETS.md section 5): config sets, their revisions and
 * schedules, each device's and unit's set, HaLow meshes with their live view, and the HaLow networks list. Everyone
 * signed in reads; the pages hide or disable what a role may not change.
 */
import type {
  ConfigSetRevision,
  ConfigSetRevisionDetail,
  ConfigSetSummary,
  ConfigSetView,
  DeviceSetState,
  HalowNetworkSummary,
  MeshLive,
  MeshSummary,
  MeshView,
  NodeSetState,
  ScheduleState,
} from "@segap/shared";
import { useQueries, useQuery } from "@tanstack/react-query";
import { api, seg } from "./client";

export const cfgKeys = {
  all: ["config-sets"] as const,
  sets: ["config-sets", "list"] as const,
  set: (id: string) => ["config-sets", "detail", id] as const,
  revisions: (id: string) => ["config-sets", "revisions", id] as const,
  revision: (id: string, rev: number) => ["config-sets", "revision", id, rev] as const,
  schedules: (id: string) => ["config-sets", "schedules", id] as const,
  deviceSet: (id: string) => ["devices", "config-set", id] as const,
  nodeSet: (id: string) => ["nodes", "config-set", id] as const,
  meshesAll: ["meshes"] as const,
  meshes: ["meshes", "list"] as const,
  mesh: (id: string) => ["meshes", "detail", id] as const,
  meshLive: (id: string) => ["meshes", "live", id] as const,
  halowNetworks: ["halow-networks"] as const,
};

export function useConfigSets() {
  return useQuery({
    queryKey: cfgKeys.sets,
    queryFn: () => api.get<{ sets: ConfigSetSummary[] }>("/config-sets"),
    select: (r) => r.sets,
    refetchInterval: 60_000,
  });
}

/** A set with its document and members; members' states move, so it refreshes now and then. */
export function useConfigSet(id: string) {
  return useQuery({
    queryKey: cfgKeys.set(id),
    queryFn: () => api.get<{ set: ConfigSetView }>(`/config-sets/${seg(id)}`),
    select: (r) => r.set,
    enabled: !!id,
    refetchInterval: 30_000,
  });
}

/** Every set's view (the Sites page: which set each site names). */
export function useConfigSetViews(ids: string[]) {
  return useQueries({
    queries: ids.map((id) => ({
      queryKey: cfgKeys.set(id),
      queryFn: () => api.get<{ set: ConfigSetView }>(`/config-sets/${seg(id)}`),
      staleTime: 30_000,
    })),
  });
}

export function useConfigSetRevisions(id: string, enabled = true) {
  return useQuery({
    queryKey: cfgKeys.revisions(id),
    queryFn: () => api.get<{ revisions: ConfigSetRevision[] }>(`/config-sets/${seg(id)}/revisions`),
    select: (r) => r.revisions,
    enabled: enabled && !!id,
  });
}

export function useConfigSetRevision(id: string, rev: number | null) {
  return useQuery({
    queryKey: cfgKeys.revision(id, rev ?? 0),
    queryFn: () => api.get<{ revision: ConfigSetRevisionDetail }>(`/config-sets/${seg(id)}/revisions/${rev}`),
    select: (r) => r.revision,
    enabled: rev !== null && !!id,
    staleTime: Infinity,
  });
}

/** Each schedule's window now (open, next change), every minute (the server checks every minute). */
export function useScheduleStates(id: string, enabled = true) {
  return useQuery({
    queryKey: cfgKeys.schedules(id),
    queryFn: () => api.get<{ schedules: ScheduleState[] }>(`/config-sets/${seg(id)}/schedules`),
    select: (r) => r.schedules,
    enabled: enabled && !!id,
    refetchInterval: 60_000,
  });
}

/** A device's set (the device page's Config set card; the configuration editors run the same query themselves). */
export function useDeviceSetState(id: string, enabled = true) {
  return useQuery({
    queryKey: cfgKeys.deviceSet(id),
    queryFn: () => api.get<{ state: DeviceSetState }>(`/devices/${seg(id)}/config-set`),
    select: (r) => r.state,
    enabled: enabled && !!id,
    refetchInterval: 60_000,
    retry: false,
  });
}

export function useNodeSetState(id: string, enabled = true) {
  return useQuery({
    queryKey: cfgKeys.nodeSet(id),
    queryFn: () => api.get<{ state: NodeSetState }>(`/nodes/${seg(id)}/config-set`),
    select: (r) => r.state,
    enabled: enabled && !!id,
    refetchInterval: 60_000,
    retry: false,
  });
}

export function useMeshes() {
  return useQuery({
    queryKey: cfgKeys.meshes,
    queryFn: () => api.get<{ meshes: MeshSummary[] }>("/meshes"),
    select: (r) => r.meshes,
    refetchInterval: (q) => (q.state.data?.meshes.some((m) => m.status === "applying") ? 5_000 : 60_000),
  });
}

export function useMesh(id: string) {
  return useQuery({
    queryKey: cfgKeys.mesh(id),
    queryFn: () => api.get<{ mesh: MeshView }>(`/meshes/${seg(id)}`),
    select: (r) => r.mesh,
    enabled: !!id,
    refetchInterval: (q) => (q.state.data?.mesh.status === "applying" ? 5_000 : 60_000),
  });
}

/** What the members report now, every [intervalMs] while the Live tab is open. */
export function useMeshLive(id: string, intervalMs: number | false) {
  return useQuery({
    queryKey: cfgKeys.meshLive(id),
    queryFn: () => api.get<MeshLive>(`/meshes/${seg(id)}/live`),
    enabled: !!id,
    refetchInterval: intervalMs,
  });
}

export function useHalowNetworks() {
  return useQuery({
    queryKey: cfgKeys.halowNetworks,
    queryFn: () => api.get<{ networks: HalowNetworkSummary[] }>("/halow-networks"),
    select: (r) => r.networks,
    refetchInterval: 60_000,
  });
}
