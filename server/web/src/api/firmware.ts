/*
 * Firmware images on the server (API.md "Firmware images"): the list (every role), and for admins the upload (with its
 * progress), the import of a HaLowRouter release from GitHub, the notes and the delete; installing one on a unit
 * (operators, POST /nodes/:id/install-image).
 */
import type { FirmwareImage } from "@segap/shared";
import { useQuery } from "@tanstack/react-query";
import { DEMO } from "../demo/flag";
import { API_BASE, api, uploadBinary } from "./client";

export const firmwareKeys = {
  all: ["firmware-images"] as const,
  list: ["firmware-images", "list"] as const,
};

export function useFirmwareImages() {
  return useQuery({
    queryKey: firmwareKeys.list,
    queryFn: () => api.get<{ images: FirmwareImage[] }>("/firmware-images"),
    select: (r) => r.images,
    refetchInterval: (q) => (q.state.data?.images.some((i) => i.inUse > 0) ? 10_000 : false),
  });
}

/** Uploads [file] (the .bin) with its name, version, board and notes; [onProgress] 0-1. */
export function uploadFirmwareImage(file: Blob, meta: { filename: string; version?: string; board?: string; notes?: string }, onProgress: (f: number) => void,
  signal?: AbortSignal): Promise<{ image: FirmwareImage }> {
  return uploadBinary<{ image: FirmwareImage }>("/firmware-images", file, {
    filename: meta.filename, version: meta.version || undefined, board: meta.board || undefined, notes: meta.notes || undefined,
  }, onProgress, { demo: DEMO, ...(signal ? { signal } : {}) });
}

/** Where an admin's browser downloads an image. */
export const firmwareDownloadUrl = (id: string) => `${API_BASE}/firmware-images/${encodeURIComponent(id)}/download`;
