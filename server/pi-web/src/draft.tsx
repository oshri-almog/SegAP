/*
 * The settings being edited. Networks, Wi-Fi, Profiles and Fixed IPs share one draft (PI-DESIGN.md, 9.4): an editor
 * changes it, and Save & Apply sends it with the revision it started from. The Pi goes back to the old settings by
 * itself unless the change is kept, which this does as soon as the Pi answers and says it is running.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, createContext, useContext, useMemo, useState } from "react";
import { jsonEqual } from "@web/lib/json";
import { type PhoneConfig, readPhoneConfig } from "@web/lib/phoneConfig";
import { type Checked, type ConfigGet, PiError, type Status, isLost, post, rpc } from "./api";

/** Save refused by the checks of the page or the Pi. */
export class Refused extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super("The settings have problems");
    this.problems = problems;
  }
}

export interface Draft {
  /** The settings with the edits; null until loaded. */
  config: PhoneConfig | null;
  loadError: Error | null;
  dirty: boolean;
  change: (c: PhoneConfig) => void;
  discard: () => void;
  save: () => void;
  saving: boolean;
  /** While saving: the Pi does not answer at the moment. */
  silent: boolean;
  saveError: Error | null;
  /** The settings changed on the Pi since the edits began: send them anyway, on top of the new revision. */
  keepMine: () => void;
}

const DraftContext = createContext<Draft | null>(null);

export function useDraft(): Draft {
  const d = useContext(DraftContext);
  if (!d) throw new Error("no DraftProvider");
  return d;
}

const POLL_MS = 2000;
/** For the answers while the network may be changing: a connection that hangs is given up for a new one. */
const ANSWER_MS = 5000;
/** The Pi answers apply when it is done; after this long the page asks for the status instead. */
const APPLY_MS = 30_000;
/** Longer than the Pi waits for the confirm. */
const GIVE_UP_MS = 120_000;

const WENT_BACK = "The Pi went back to the old settings.";

/**
 * Waits until the applied change runs, then keeps it. The connection may break at any point while the network changes,
 * and a lost answer (of apply too: [answered] false) does not say whether the Pi did it. So the Pi is asked again, and
 * its `pending` and the settings' revision decide. [onSilent] hears whether it answers at the moment.
 */
async function settle(baseRev: string, answered: boolean, onSilent: (silent: boolean) => void): Promise<void> {
  let kept = false; // keep was sent
  for (const end = Date.now() + GIVE_UP_MS; Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    try {
      const s = await rpc<Status>("status", {}, ANSWER_MS);
      onSilent(false);
      if (s.pending?.confirmed) return;
      if (!s.pending) {
        if (answered && !kept) throw new Error(WENT_BACK);
        const { rev } = await rpc<ConfigGet>("config_get", {}, ANSWER_MS);
        if (rev === baseRev) throw new Error(answered || kept ? WENT_BACK : "The connection broke, and the Pi still has the old settings. Try again.");
        if (kept) return;
        // refused, or done and settled by someone else: the user has to look
        throw new PiError(409, "The settings changed meanwhile.");
      }
      if (s.state === "running" && !s.error) {
        kept = true;
        await post("/api/keep", { id: s.pending.id }, ANSWER_MS);
        return;
      }
    } catch (e) {
      if (!isLost(e)) throw e;
      onSilent(true);
    }
  }
  throw new Error(kept ? "The Pi does not answer. Load this page again to see which settings it uses." : "The Pi does not answer. It returns to the old settings by itself.");
}

export function DraftProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const loaded = useQuery({ queryKey: ["config"], queryFn: () => rpc<ConfigGet>("config_get") });
  const base = useMemo(() => (loaded.data ? readPhoneConfig(loaded.data.config) : null), [loaded.data]);
  // the edits, with the revision they started from
  const [edit, setEdit] = useState<{ rev: string; config: PhoneConfig } | null>(null);

  const [silent, setSilent] = useState(false);
  const save = useMutation({
    mutationFn: async (e: { rev: string; config: PhoneConfig }) => {
      setSilent(false);
      const refuse = (r: Checked) => {
        if (!r.ok) throw new Refused((r.problems ?? []).map((p) => p.message));
      };
      refuse(await rpc<Checked>("validate", { config: e.config }));
      const answer = await rpc<Checked>("apply", { config: e.config, baseRev: e.rev }, APPLY_MS).catch((err: unknown) => {
        if (isLost(err)) return null;
        throw err;
      });
      if (answer) refuse(answer);
      else setSilent(true);
      await settle(e.rev, answer !== null, setSilent);
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["config"] });
      setEdit(null);
    },
  });

  const value: Draft = {
    config: edit?.config ?? base,
    loadError: loaded.error,
    dirty: edit !== null && !jsonEqual(edit.config, base),
    change: (config) => {
      if (loaded.data) setEdit((e) => ({ rev: e?.rev ?? loaded.data.rev, config }));
    },
    discard: () => {
      setEdit(null);
      save.reset();
      void loaded.refetch();
    },
    save: () => {
      if (edit) save.mutate(edit);
    },
    saving: save.isPending,
    silent,
    saveError: save.error,
    keepMine: () => {
      void loaded.refetch().then((r) => {
        if (!r.data || !edit) return;
        const next = { rev: r.data.rev, config: edit.config };
        setEdit(next);
        save.mutate(next);
      });
    },
  };
  return <DraftContext.Provider value={value}>{children}</DraftContext.Provider>;
}
