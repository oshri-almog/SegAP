/*
 * The settings being edited. Networks, Wi-Fi, Profiles and Fixed IPs share one draft (PI-DESIGN.md, 9.4): an editor
 * changes it, and Save & Apply sends it with the revision it started from. The Pi goes back to the old settings by
 * itself unless the change is kept, which this does as soon as the Pi answers and says it is running.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, createContext, useContext, useMemo, useState } from "react";
import { jsonEqual } from "@web/lib/json";
import { type PhoneConfig, readPhoneConfig } from "@web/lib/phoneConfig";
import { type Checked, type ConfigGet, PiError, type Status, post, rpc } from "./api";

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
/** Longer than the Pi waits for the confirm. */
const GIVE_UP_MS = 120_000;

/** Waits until the applied change runs, then keeps it. */
async function settle(): Promise<void> {
  for (const end = Date.now() + GIVE_UP_MS; Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    const s = await rpc<Status>("status").catch((e: unknown) => {
      // the connection may be away for a moment while the network changes
      if (e instanceof PiError && e.status === 0) return null;
      throw e;
    });
    if (!s) continue;
    if (!s.pending) throw new Error("The Pi went back to the old settings.");
    if (s.pending.confirmed) return;
    if (s.state === "running" && !s.error) {
      await post("/api/keep", { id: s.pending.id });
      return;
    }
  }
  throw new Error("The Pi does not answer. It returns to the old settings by itself.");
}

export function DraftProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const loaded = useQuery({ queryKey: ["config"], queryFn: () => rpc<ConfigGet>("config_get") });
  const base = useMemo(() => (loaded.data ? readPhoneConfig(loaded.data.config) : null), [loaded.data]);
  // the edits, with the revision they started from
  const [edit, setEdit] = useState<{ rev: string; config: PhoneConfig } | null>(null);

  const save = useMutation({
    mutationFn: async (e: { rev: string; config: PhoneConfig }) => {
      const refuse = (r: Checked) => {
        if (!r.ok) throw new Refused((r.problems ?? []).map((p) => p.message));
      };
      refuse(await rpc<Checked>("validate", { config: e.config }));
      refuse(await rpc<Checked>("apply", { config: e.config, baseRev: e.rev }));
      await settle();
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
