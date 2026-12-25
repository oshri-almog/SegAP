import type { ConfigSetView } from "@segap/shared";
import type { SetDraft } from "../../../lib/configSets";

/** What every editing tab of a set page gets: the draft, its setter, whether the user may edit, and the saved set. */
export interface SetTabProps {
  draft: SetDraft;
  onChange: (d: SetDraft) => void;
  canEdit: boolean;
  view: ConfigSetView;
}

/** "Device's own" in a select: the field is left to each device. */
export const OWN = "";
