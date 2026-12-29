/* What the pages ask the Pi for again and again, each once for all of them. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNow } from "@web/components/basics";
import { isLost, rpc } from "./api";
import type { NetInfo, Pending, PlatformInfo, Status } from "./types";

/** An answer that takes longer is given up: the connection may hang after a change of the network. */
export const ANSWER_MS = 8000;

export const STATUS = ["status"];

export function useStatus() {
  return useQuery({
    queryKey: STATUS,
    queryFn: () => rpc<Status>("status", {}, ANSWER_MS),
    refetchInterval: (q) => (q.state.data?.pending || q.state.error ? 2000 : 5000),
    retry: false,
  });
}

export const usePlatform = () =>
  useQuery({ queryKey: ["platform"], queryFn: () => rpc<PlatformInfo>("platform_get", {}, 20_000), refetchInterval: 15_000 });

export const useNetInfo = () => useQuery({ queryKey: ["net_info"], queryFn: () => rpc<NetInfo>("net_info", {}, ANSWER_MS), refetchInterval: 15_000 });

/** The change that can still be undone, with the seconds left now. */
export function usePending(): Pending | null {
  const { data, dataUpdatedAt } = useStatus();
  const now = useNow(1000);
  const p = data?.pending;
  return p ? { ...p, secondsLeft: Math.max(0, p.secondsLeft - Math.max(0, Math.floor((now - dataUpdatedAt) / 1000))) } : null;
}

/** Whether the Pi does not answer at the moment. */
export function useSilent(): boolean {
  return isLost(useStatus().error);
}

/** Reads again everything that a change can have touched. */
export function useRefresh(): () => Promise<void> {
  const qc = useQueryClient();
  return () => qc.invalidateQueries();
}
