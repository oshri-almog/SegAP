/* SegAP's accounts on Linux boards and their passwords (API.md "SegAP passwords on Linux boards"). */
import type { LinuxBoardView, LinuxPasswordChoices, LinuxPasswordsResult, LinuxUser } from "@segap/shared";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { openRequest } from "../lib/linuxUsers";
import { api, seg } from "./client";

const keys = { all: ["linux-passwords"] as const, board: (id: string) => ["linux-passwords", id] as const };

/** One device's accounts (null: a phone or an OpenWrt router); asked often while a password is on its way. */
export function useLinuxBoard(deviceId: string) {
  return useQuery({
    queryKey: keys.board(deviceId),
    queryFn: () => api.get<{ board: LinuxBoardView | null }>(`/devices/${seg(deviceId)}/linux-passwords`),
    select: (r) => r.board,
    refetchInterval: (q) => (q.state.data?.board && openRequest(q.state.data.board) ? 3_000 : 30_000),
  });
}

/** Every Linux board, for the device list's action. */
export function useLinuxBoards(enabled: boolean) {
  return useQuery({
    queryKey: keys.all,
    queryFn: () => api.get<{ boards: LinuxBoardView[] }>("/linux-passwords"),
    select: (r) => r.boards,
    enabled,
    refetchInterval: 60_000,
  });
}

/** The answer holds the generated passwords: nothing keeps it once the dialog that shows them is closed. */
export function useSetLinuxPasswords() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: { deviceIds: string[]; users: LinuxPasswordChoices }) => api.post<LinuxPasswordsResult>("/linux-passwords", b),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.all }),
    gcTime: 0,
  });
}

/** Cancels a password that waits, or dismisses one that was not sent. */
export function useCancelLinuxPassword(deviceId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (user: LinuxUser) => api.del(`/devices/${seg(deviceId)}/linux-passwords/${user}`),
    onSettled: () => void qc.invalidateQueries({ queryKey: keys.all }),
  });
}
