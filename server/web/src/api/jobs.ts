/*
 * react-query hooks for jobs and templates (API.md "Jobs"): changes to several HaLowRouter units at once. A running
 * job is polled every few seconds besides its live messages (`{ type: "job" }`), so its page follows each unit's step
 * also while the live socket is down.
 */
import type { HalowChannels, JobDetail, JobSummary, NodeTemplate } from "@segap/shared";
import { useQuery } from "@tanstack/react-query";
import { api, seg } from "./client";
import { type JobFilters, qk } from "./hooks";

/** A job that is still moving (running, or failed/cancelled while its units settle). */
export const jobActive = (j: Pick<JobSummary, "state" | "settled">): boolean => j.state === "running" || !j.settled;

export function useJobs(f: JobFilters = {}) {
  return useQuery({
    queryKey: qk.jobs(f),
    queryFn: () => api.get<{ jobs: JobSummary[] }>("/jobs", { kind: f.kind, state: f.state, nodeId: f.nodeId }),
    select: (r) => r.jobs,
    refetchInterval: (q) => (q.state.data?.jobs.some(jobActive) ? 5_000 : 30_000),
  });
}

export function useJob(id: string) {
  return useQuery({
    queryKey: qk.job(id),
    queryFn: () => api.get<{ job: JobDetail }>(`/jobs/${seg(id)}`),
    select: (r) => r.job,
    refetchInterval: (q) => (q.state.data && jobActive(q.state.data.job) ? 3_000 : false),
  });
}

export function useTemplates() {
  return useQuery({
    queryKey: qk.templates,
    queryFn: () => api.get<{ templates: NodeTemplate[] }>("/templates"),
    select: (r) => r.templates,
  });
}

/** The HaLow channels of [region] for unit [nodeId] (its own list when it can be asked, else the firmware's table). */
export function useChannels(nodeId: string | null, region: string | null) {
  return useQuery({
    queryKey: qk.channels(nodeId ?? "", region ?? ""),
    queryFn: () => api.get<HalowChannels>(`/nodes/${seg(nodeId!)}/channels`, { region: region! }),
    enabled: !!nodeId && !!region,
    staleTime: 5 * 60_000,
    retry: false,
  });
}
