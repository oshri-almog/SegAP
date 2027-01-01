/*
 * react-query hooks for every Phase 1 endpoint (API.md). Query keys are grouped by resource so live updates and
 * mutations can update or invalidate them by prefix.
 */
import type {
  LoginHolder,
  AddressPlanView,
  ApRecommendation,
  AuditEntry,
  BestApCell,
  CoverageCell,
  GeoMap,
  TrackPoint,
  ConfigRevision,
  DeviceAclView,
  DeviceDetail,
  DeviceTsInfo,
  DeviceSummary,
  Enrollment,
  NodeSummary,
  Overview,
  PolicyRevisionDetail,
  PolicyRevisionSummary,
  PolicyTargetOption,
  PolicyView,
  RevisionSummary,
  SeriesPoint,
  Settings,
  Site,
  Topology,
  TsCredentials,
  TsDevicesResponse,
  MachinesView,
  TsFunnelStatus,
  TsStatus,
  User,
} from "@segap/shared";
import { installTexts, type InstallKind, type InstallTexts } from "@segap/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ApiError, api, seg } from "./client";

/* ---------------------------------------------------------------- response shapes not named in @segap/shared */

/** GET /nodes/:id */
export interface NodeDetail {
  node: NodeSummary;
  /** The board's raw `/api/status`. */
  status: unknown;
  statusAt: string | null;
  /** Rows of the network's raw `/api/clients` attached to this unit. */
  devices: unknown[];
  /** Who was given the unit's login (admins; absent from an older server). */
  loginHolders?: LoginHolder[];
}

/**
 * GET /nodes/:id/config and /config/history/:key. `id` names the stored row, `rev` its content (it repeats after a
 * rollback). `fetchError` (GET /config only): the board was not read now (offline, unreachable, or reached through
 * a phone not approved for it), so this is the last stored revision; the server's reason.
 */
export interface NodeConfig {
  id: string;
  rev: string;
  config: Record<string, unknown>;
  source: string;
  createdAt: string;
  user: { id: string; username: string } | null;
  comment?: string | null;
  fetchError?: string;
}

/** A row of GET /nodes/:id/config/history: `id` names the row (what history/:key and rollback take). */
export interface NodeRevisionSummary {
  id: string;
  rev: string;
  source: string;
  createdAt: string;
  user: { id: string; username: string } | null;
  comment: string | null;
  summary?: string;
}

export interface AuditFilters {
  limit?: number;
  before?: string;
  userId?: string;
  targetType?: string;
  targetId?: string;
}

/* ---------------------------------------------------------------- keys */

export const qk = {
  me: ["auth", "me"] as const,
  setup: ["setup"] as const,
  overview: ["overview"] as const,
  devices: (siteId?: string | null) => ["devices", "list", siteId ?? null] as const,
  deviceLists: ["devices", "list"] as const,
  device: (id: string) => ["devices", "detail", id] as const,
  deviceConfig: (id: string, secrets: boolean) => ["devices", "config", id, secrets] as const,
  deviceConfigAll: (id: string) => ["devices", "config", id] as const,
  deviceHistory: (id: string) => ["devices", "history", id] as const,
  deviceTs: (id: string) => ["devices", "ts", id] as const,
  deviceRevision: (id: string, key: string, secrets: boolean) => ["devices", "revision", id, key, secrets] as const,
  deviceSeries: (id: string, metric: string, from: number, to: number, bucket: string) =>
    ["devices", "series", id, metric, from, to, bucket] as const,
  nodes: (params: { siteId?: string | null; deviceId?: string | null }) =>
    ["nodes", "list", params.siteId ?? null, params.deviceId ?? null] as const,
  nodeLists: ["nodes", "list"] as const,
  node: (id: string) => ["nodes", "detail", id] as const,
  nodeConfig: (id: string, secrets: boolean) => ["nodes", "config", id, secrets] as const,
  nodeConfigAll: (id: string) => ["nodes", "config", id] as const,
  nodeHistory: (id: string) => ["nodes", "history", id] as const,
  nodeRevision: (id: string, key: string, secrets: boolean) => ["nodes", "revision", id, key, secrets] as const,
  nodeSeries: (id: string, metric: string, from: number, to: number, bucket: string) =>
    ["nodes", "series", id, metric, from, to, bucket] as const,
  topology: (params: { siteId?: string | null; deviceId?: string | null }) =>
    ["topology", params.siteId ?? null, params.deviceId ?? null] as const,
  users: ["users"] as const,
  sites: ["sites"] as const,
  enrollments: ["enrollments"] as const,
  audit: (f: AuditFilters) => ["audit", f] as const,
  auditAll: ["audit"] as const,
  settings: ["settings"] as const,
  geoMap: ["geo", "map"] as const,
  coverage: (p: CoverageParams) => ["geo", "coverage", p] as const,
  bestAp: (p: BestApParams) => ["geo", "best-ap", p] as const,
  recommendations: (p: RecommendationParams) => ["geo", "recommendations", p] as const,
  recommendationsAll: ["geo", "recommendations"] as const,
  track: (id: string, from: number, to: number) => ["nodes", "track", id, from, to] as const,
  tailscaleAll: ["tailscale"] as const,
  tailscaleStatus: ["tailscale", "status"] as const,
  tailscaleDevices: ["tailscale", "devices"] as const,
  tailscaleCredentials: ["tailscale", "credentials"] as const,
  tailscaleFunnel: ["tailscale", "funnel"] as const,
  tailscaleSegapMachines: ["tailscale", "segap-machines"] as const,
  /* Phase 2: jobs (network changes, templates in waves, rotations, firmware rollouts) and templates */
  jobsAll: ["jobs"] as const,
  jobLists: ["jobs", "list"] as const,
  jobs: (f: JobFilters) => ["jobs", "list", f.kind ?? null, f.state ?? null, f.nodeId ?? null] as const,
  job: (id: string) => ["jobs", "detail", id] as const,
  templates: ["templates", "list"] as const,
  template: (id: string) => ["templates", "detail", id] as const,
  channels: (nodeId: string, region: string) => ["nodes", "channels", nodeId, region] as const,
  /* the fleet-wide access policy (ACCESS-POLICY.md) */
  policyAll: ["policy"] as const,
  policy: ["policy", "current"] as const,
  policyTargets: ["policy", "targets"] as const,
  policyRevisions: ["policy", "revisions"] as const,
  policyRevision: (rev: number) => ["policy", "revision", rev] as const,
  deviceAcl: (id: string) => ["devices", "acl", id] as const,
  /* the address plan (ADDRESS-PLAN.md) */
  addressing: ["addressing"] as const,
};

/** GET /jobs filters. */
export interface JobFilters {
  kind?: string | null;
  state?: string | null;
  nodeId?: string | null;
}

export interface CoverageParams {
  cellM: number;
  ap: string;
  minSamples?: number;
  from: number;
  to: number;
}
export interface BestApParams {
  cellM: number;
  minSamples?: number;
  from: number;
  to: number;
}
export interface RecommendationParams {
  radiusM?: number;
  marginDb?: number;
  minSamples?: number;
}

/* ---------------------------------------------------------------- session */

/** The signed-in user, or null when not signed in (401). */
export async function fetchMe(): Promise<User | null> {
  try {
    const r = await api.get<{ user: User }>("/auth/me", undefined, { noAuthRedirect: true });
    return r.user;
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return null;
    throw e;
  }
}

export function useMe() {
  return useQuery({ queryKey: qk.me, queryFn: fetchMe, staleTime: 60_000, retry: 1 });
}

/** `console: "local"`: this page is served by the local console on the server's own computer (Admin → Tailscale only). */
export interface SetupStatus {
  needsSetup: boolean;
  console?: "local";
  /** The Debian package; missing: Docker. */
  install?: InstallKind;
}

export function useSetupStatus() {
  return useQuery({
    queryKey: qk.setup,
    queryFn: () => api.get<SetupStatus>("/setup/status", undefined, { noAuthRedirect: true }),
    staleTime: 30_000,
    retry: 1,
  });
}

/** The commands and places this page names, as the server was installed (shared/src/install.ts). */
export function useInstall(): InstallTexts & { kind: InstallKind } {
  const kind = useSetupStatus().data?.install === "deb" ? "deb" : "docker";
  return { ...installTexts(kind), kind };
}

/* ---------------------------------------------------------------- overview, devices */

export function useOverview() {
  return useQuery({ queryKey: qk.overview, queryFn: () => api.get<Overview>("/overview"), refetchInterval: 60_000 });
}

/* Live updates keep these fresh; the intervals are the fallback while the live socket is down. */

export function useDevices(siteId?: string | null) {
  return useQuery({
    queryKey: qk.devices(siteId),
    queryFn: () => api.get<{ devices: DeviceSummary[] }>("/devices", { siteId }),
    select: (r) => r.devices,
    refetchInterval: 60_000,
  });
}

export function useDevice(id: string) {
  return useQuery({ queryKey: qk.device(id), queryFn: () => api.get<DeviceDetail>(`/devices/${seg(id)}`), refetchInterval: 30_000 });
}

export function useDeviceConfig(id: string, secrets: boolean, enabled = true) {
  return useQuery({
    queryKey: qk.deviceConfig(id, secrets),
    queryFn: () => api.get<ConfigRevision>(`/devices/${seg(id)}/config`, { secrets: secrets ? 1 : undefined }),
    enabled,
    staleTime: 30_000,
  });
}

/** Admins: automatic login of a router's per-network Tailscale nodes (GET /devices/:id/ts). */
export function useDeviceTs(id: string, enabled = true) {
  return useQuery({ queryKey: qk.deviceTs(id), queryFn: () => api.get<DeviceTsInfo>(`/devices/${seg(id)}/ts`), enabled, refetchInterval: 30_000 });
}

export function useDeviceHistory(id: string) {
  return useQuery({
    queryKey: qk.deviceHistory(id),
    queryFn: () => api.get<{ revisions: RevisionSummary[] }>(`/devices/${seg(id)}/config/history`),
    select: (r) => r.revisions,
  });
}

/** One stored revision by its row `id` (a revision id also works, but names the newest row with that content). */
export function fetchDeviceRevision(id: string, key: string, secrets: boolean): Promise<ConfigRevision> {
  return api.get<ConfigRevision>(`/devices/${seg(id)}/config/history/${seg(key)}`, { secrets: secrets ? 1 : undefined });
}

export function useSeries(kind: "devices" | "nodes", id: string, metric: string, from: number, to: number, bucket: string, enabled = true) {
  return useQuery({
    queryKey: kind === "devices" ? qk.deviceSeries(id, metric, from, to, bucket) : qk.nodeSeries(id, metric, from, to, bucket),
    queryFn: () =>
      api.get<{ points: SeriesPoint[] }>(`/${kind}/${seg(id)}/series`, {
        metric,
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        bucket,
      }),
    select: (r) => r.points,
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}

/* ---------------------------------------------------------------- nodes */

export function useNodes(params: { siteId?: string | null; deviceId?: string | null } = {}) {
  return useQuery({
    queryKey: qk.nodes(params),
    queryFn: () => api.get<{ nodes: NodeSummary[] }>("/nodes", { siteId: params.siteId, deviceId: params.deviceId }),
    select: (r) => r.nodes,
    refetchInterval: 60_000,
  });
}

export function useNode(id: string) {
  return useQuery({ queryKey: qk.node(id), queryFn: () => api.get<NodeDetail>(`/nodes/${seg(id)}`), refetchInterval: 30_000 });
}

export function useNodeConfig(id: string, secrets: boolean, enabled = true) {
  return useQuery({
    queryKey: qk.nodeConfig(id, secrets),
    queryFn: () => api.get<NodeConfig>(`/nodes/${seg(id)}/config`, { secrets: secrets ? 1 : undefined }),
    enabled,
    staleTime: 30_000,
    retry: false,
  });
}

export function useNodeHistory(id: string) {
  return useQuery({
    queryKey: qk.nodeHistory(id),
    queryFn: () => api.get<{ revisions: NodeRevisionSummary[] }>(`/nodes/${seg(id)}/config/history`),
    select: (r) => r.revisions,
  });
}

/** One stored revision by its row `id` (as fetchDeviceRevision). */
export function fetchNodeRevision(id: string, key: string, secrets: boolean): Promise<NodeConfig> {
  return api.get<NodeConfig>(`/nodes/${seg(id)}/config/history/${seg(key)}`, { secrets: secrets ? 1 : undefined });
}

/* ---------------------------------------------------------------- topology, admin */

/** `enabled`: false fetches nothing (the map's Topology layer while it is off). */
export function useTopology(params: { siteId?: string | null; deviceId?: string | null }, enabled = true) {
  return useQuery({
    queryKey: qk.topology(params),
    queryFn: () => api.get<Topology>("/topology", { siteId: params.siteId, deviceId: params.deviceId }),
    refetchInterval: 30_000,
    enabled,
  });
}

export function useUsers(enabled = true) {
  return useQuery({ queryKey: qk.users, queryFn: () => api.get<{ users: User[] }>("/users"), select: (r) => r.users, enabled });
}

export function useSites() {
  return useQuery({ queryKey: qk.sites, queryFn: () => api.get<{ sites: Site[] }>("/sites"), select: (r) => r.sites, staleTime: 60_000 });
}

export function useEnrollments() {
  return useQuery({
    queryKey: qk.enrollments,
    queryFn: () => api.get<{ enrollments: Enrollment[] }>("/enrollments"),
    select: (r) => r.enrollments,
  });
}

export function fetchAudit(f: AuditFilters) {
  return api.get<{ entries: AuditEntry[] }>("/audit", {
    limit: f.limit,
    before: f.before,
    userId: f.userId,
    targetType: f.targetType,
    targetId: f.targetId,
  });
}

export function useSettings() {
  return useQuery({ queryKey: qk.settings, queryFn: () => api.get<Settings>("/settings") });
}

/* ---------------------------------------------------------------- Phase 2: maps */

const isoOf = (ms: number) => new Date(ms).toISOString();

export function useGeoMap() {
  return useQuery({ queryKey: qk.geoMap, queryFn: () => api.get<GeoMap>("/geo/map"), refetchInterval: 60_000 });
}

export function useCoverage(p: CoverageParams, enabled = true) {
  return useQuery({
    queryKey: qk.coverage(p),
    queryFn: () =>
      api.get<{ cells: CoverageCell[] }>("/geo/coverage", { cellM: p.cellM, ap: p.ap, minSamples: p.minSamples, from: isoOf(p.from), to: isoOf(p.to) }),
    select: (r) => r.cells,
    enabled: enabled && p.ap !== "",
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
}

export function useBestAp(p: BestApParams, enabled = true) {
  return useQuery({
    queryKey: qk.bestAp(p),
    queryFn: () => api.get<{ cells: BestApCell[] }>("/geo/best-ap", { cellM: p.cellM, minSamples: p.minSamples, from: isoOf(p.from), to: isoOf(p.to) }),
    select: (r) => r.cells,
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
  });
}

export function useRecommendations(p: RecommendationParams) {
  return useQuery({
    queryKey: qk.recommendations(p),
    queryFn: () => api.get<{ recommendations: ApRecommendation[] }>("/geo/recommendations", { radiusM: p.radiusM, marginDb: p.marginDb, minSamples: p.minSamples }),
    select: (r) => r.recommendations,
    placeholderData: keepPreviousData,
  });
}

/** A unit's track, with the telemetry interval set in Settings (which tells a gap in it from the time between two reports). */
export function useTrack(id: string, from: number, to: number) {
  return useQuery({
    queryKey: qk.track(id, from, to),
    queryFn: () =>
      api.get<{ points: TrackPoint[]; telemetryIntervalS: number }>(`/nodes/${seg(id)}/track`, { from: isoOf(from), to: isoOf(to) }),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
}

/* ---------------------------------------------------------------- Admin → Tailscale (admin only) */

/**
 * This server's Tailscale state. Polls every 5 s while it is not connected (30 s once it is); `background` (the
 * admin banner) every 60 s. `page`: the Tailscale page is open, which asks the server to hold off its automatic
 * re-login while the page shows the login link. React Query does not poll in background tabs, so a tab left open
 * out of sight does not keep that hold.
 */
export function useTailscaleStatus(opts: { enabled?: boolean; background?: boolean; page?: boolean } = {}) {
  return useQuery({
    queryKey: qk.tailscaleStatus,
    queryFn: () => api.get<TsStatus>("/tailscale/status", { page: opts.page ? 1 : undefined }),
    enabled: opts.enabled ?? true,
    refetchInterval: (q) => (opts.background ? 60_000 : q.state.data?.state === "Running" ? 30_000 : 5_000),
    meta: opts.background ? { silent: true } : undefined,
  });
}

/** The tailnet's machines (from the Tailscale API, else what this server sees), every 30 s. */
export function useTailnetDevices(enabled = true) {
  return useQuery({
    queryKey: qk.tailscaleDevices,
    queryFn: () => fetchTailnetDevices(false),
    enabled,
    refetchInterval: 30_000,
  });
}

/** `refresh`: skip the server's 30 s cache of the Tailscale API's machine list. */
export function fetchTailnetDevices(refresh: boolean): Promise<TsDevicesResponse> {
  return api.get<TsDevicesResponse>("/tailscale/devices", { refresh: refresh ? 1 : undefined });
}

/** Stored Tailscale API access and auth key (secrets masked), and the re-login settings. */
export function useTailscaleCredentials(enabled = true) {
  return useQuery({
    queryKey: qk.tailscaleCredentials,
    queryFn: () => api.get<TsCredentials>("/tailscale/credentials"),
    enabled,
  });
}

/** Public enrollment (Tailscale Funnel): the setting, what Tailscale has and the request counts, every 30 s. */
export function useTailscaleFunnel(enabled = true) {
  return useQuery({
    queryKey: qk.tailscaleFunnel,
    queryFn: () => api.get<TsFunnelStatus>("/tailscale/funnel"),
    enabled,
    refetchInterval: 30_000,
  });
}

/* ---------------------------------------------------------------- the access policy (everyone reads it) */

/** The saved access policy, its revision, the applied revision and the tailnet block's state. */
export function usePolicy() {
  return useQuery({ queryKey: qk.policy, queryFn: () => api.get<PolicyView>("/policy"), staleTime: 30_000 });
}

/** What rules can name: networks, clients, SegAP devices, boards, tailnet users, groups and tags. */
export function usePolicyTargets(enabled = true) {
  return useQuery({
    queryKey: qk.policyTargets,
    queryFn: () => api.get<{ targets: PolicyTargetOption[] }>("/policy/targets"),
    select: (r) => r.targets,
    enabled,
    staleTime: 60_000,
  });
}

export function usePolicyRevisions(enabled = true) {
  return useQuery({
    queryKey: qk.policyRevisions,
    queryFn: () => api.get<{ revisions: PolicyRevisionSummary[] }>("/policy/revisions"),
    select: (r) => r.revisions,
    enabled,
  });
}

export function usePolicyRevision(rev: number | null) {
  return useQuery({
    queryKey: qk.policyRevision(rev ?? 0),
    queryFn: () => api.get<PolicyRevisionDetail>(`/policy/revisions/${rev}`),
    enabled: rev !== null,
    staleTime: Infinity,
  });
}

/** A device's share of the applied access policy and what it reported. */
export function useDeviceAcl(id: string, enabled = true) {
  return useQuery({ queryKey: qk.deviceAcl(id), queryFn: () => api.get<DeviceAclView>(`/devices/${seg(id)}/acl`), enabled, refetchInterval: 60_000 });
}

/* ---------------------------------------------------------------- the address plan (everyone reads it) */

/** The pool, each SegAP device's block and its networks with what is wrong with them. */
export function useAddressPlan(enabled = true) {
  return useQuery({ queryKey: qk.addressing, queryFn: () => api.get<AddressPlanView>("/addressing"), enabled, staleTime: 30_000, refetchInterval: 60_000 });
}

/** SegAP's Tailscale machines (admins): their names, owners, what the next tidy changes, the auto-approver. */
export function useSegapMachines(enabled = true) {
  return useQuery({
    queryKey: qk.tailscaleSegapMachines,
    queryFn: () => api.get<MachinesView>("/tailscale/segap-machines"),
    enabled,
    staleTime: 60_000,
  });
}
