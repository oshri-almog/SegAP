/*
 * Firmware for ESP32 devices (API.md "Firmware for ESP32 devices"): the files on this server with what it offers, SegAP's releases on
 * GitHub, and one device's updates and sensors.
 */
import type { DeviceSummary, SegapImage, SegapImagesAnswer, SegapRelease, Things, UpdatesState } from "@segap/shared";
import { useQuery } from "@tanstack/react-query";
import { DEMO } from "../demo/flag";
import { api, seg, uploadBinary } from "./client";

export const updateKeys = {
  images: ["segap-images"] as const,
  releases: ["segap-releases"] as const,
  device: (id: string) => ["devices", "updates", id] as const,
  things: (id: string) => ["devices", "things", id] as const,
};

export const useSegapImages = () => useQuery({ queryKey: updateKeys.images, queryFn: () => api.get<SegapImagesAnswer>("/segap-images") });

export const useSegapReleases = (enabled: boolean) =>
  useQuery({ queryKey: updateKeys.releases, queryFn: () => api.get<{ releases: SegapRelease[] }>("/segap-images/releases"), select: (r) => r.releases, enabled, staleTime: 5 * 60_000, retry: false });

export const uploadSegapImage = (file: File, meta: { notes: string; test: boolean }, onProgress: (f: number) => void) =>
  uploadBinary<{ image: SegapImage }>("/segap-images", file, { filename: file.name, notes: meta.notes || undefined, test: meta.test ? 1 : 0 }, onProgress, { demo: DEMO });

const BUSY = ["CHECKING", "LOADING", "READY"];
export const updateRuns = (u: UpdatesState | undefined): boolean => BUSY.includes(u?.now.state ?? "");

/** What the device says about its updates; asked every 3 s while it looks or loads. */
export const useDeviceUpdates = (d: DeviceSummary, enabled: boolean) =>
  useQuery({
    queryKey: updateKeys.device(d.id), queryFn: () => api.get<UpdatesState>(`/devices/${seg(d.id)}/updates`), enabled: enabled && d.online, staleTime: 30_000,
    refetchInterval: (q) => (updateRuns(q.state.data) ? 3000 : false),
  });

/** Its sensors, as it has them now. */
export const useDeviceThings = (d: DeviceSummary, enabled: boolean) =>
  useQuery({ queryKey: updateKeys.things(d.id), queryFn: () => api.get<Things>(`/devices/${seg(d.id)}/things`), enabled: enabled && d.online, refetchInterval: 5000 });
