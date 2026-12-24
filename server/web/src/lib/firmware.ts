/*
 * Firmware images in the UI: the board as people say it, and why a unit can't take a server image now (the server's own
 * checks, services/images.ts imageProblemList, as far as a unit's summary tells them).
 */
import { IMAGE_BOARD_LABELS, imageBoardProblem, type FirmwareImage, type NodeSummary } from "@segap/shared";

/** The board as people say it. */
export const boardLabel = (b: string): string => (IMAGE_BOARD_LABELS as Record<string, string>)[b] ?? b;

/**
 * Why unit [n] can't take a firmware image from the server (any image, or [img] when given), or null: it must be managed
 * signed (paired), run HaLowRouter 1.10 (`caps.mgmt.ota`), be reached through a phone or router that holds images
 * (`node.blob`), and be of the image's board.
 */
export function imageInstallProblem(n: NodeSummary, img?: Pick<FirmwareImage, "board" | "halow" | "tagged"> | null): string | null {
  if (n.manage.path !== "signed") return n.mgmt.capable ? "not paired with this server" : "needs HaLowRouter 1.10 (signed management)";
  if (!n.mgmt.caps?.ota) return "its firmware takes no image from the server (HaLowRouter 1.10 adds signed uploads)";
  if (n.via?.blob === false) return `${n.via.deviceName} can't hold firmware images yet: update SegAP (or segapd) there`;
  if (img) return imageBoardProblem(img, n);
  return null;
}
