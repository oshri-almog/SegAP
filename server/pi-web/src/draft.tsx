/*
 * The settings being edited. Networks, Wi-Fi, Profiles and Fixed IPs share one draft (PI-DESIGN.md, 9.4), the country
 * and the choice of radios included. An editor changes it; Save & Apply lets the Pi check it, shows what changes, and
 * sends it with the revision it started from. The Pi goes back to the old settings by itself unless the change is kept,
 * which this does as soon as the Pi answers and says it is running. Otherwise the user decides (PendingBar).
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { jsonEqual } from "@web/lib/json";
import { type PhoneConfig, readPhoneConfig } from "@web/lib/phoneConfig";
import { PiError, getConfig, isLost, post, rpc } from "./api";
import { type Change, describeChanges } from "./lib/changes";
import { plain } from "./lib/words";
import { STATUS, usePending, usePlatform, useStatus } from "./status";
import type { Checked, ConfigGet, PlatformSettings, Status } from "./types";

/** Save refused by the checks of the Pi. */
export class Refused extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super("The settings have problems");
    this.problems = problems;
  }
}

/** The edits, with what they started from. */
interface Edit {
  rev: string;
  base: PhoneConfig;
  config: PhoneConfig;
  /** Country and radios, once they are edited: without them the networks can be changed all the same. */
  own?: { base: PlatformSettings; now: PlatformSettings };
  /** The Pi has not looked at them yet. */
  unchecked?: boolean;
}

/** What is about to be applied, for the user's yes. */
export interface Review {
  changes: Change[];
  warnings: string[];
}

export interface Draft {
  /** The settings with the edits; null until loaded. */
  config: PhoneConfig | null;
  /** The Pi's settings. */
  stored: PhoneConfig | null;
  /** Country and radios, with the edits. */
  platform: PlatformSettings | null;
  loadError: Error | null;
  dirty: boolean;
  change: (c: PhoneConfig) => void;
  changePlatform: (p: PlatformSettings) => void;
  discard: () => void;
  /** Lets the Pi check the edits; then `review` waits for the yes. */
  save: () => void;
  checking: boolean;
  review: Review | null;
  apply: () => void;
  cancel: () => void;
  /** Checks and applies these settings at once, without the question (the first steps are one). */
  submit: (config: PhoneConfig, platform: PlatformSettings) => void;
  saving: boolean;
  /** The edits are on the Pi, which says that something is wrong with them: the user decides (PendingBar). */
  onTrial: boolean;
  /** While saving: the Pi does not answer at the moment. */
  silent: boolean;
  saveError: Error | null;
  /** The settings changed on the Pi since the edits began. */
  overtaken: boolean;
  /** Goes on with the edits on top of the Pi's new settings, whose other changes they replace. */
  keepMine: () => void;
  /** What Save & Apply came to, until the next edit. */
  saved: boolean;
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
/** Refusals of an answer that say nothing about the change: no login (the page asks for it), or the Pi is too busy. */
const NOT_NOW = [401, 423, 503];
const notNow = (e: unknown) => isLost(e) || (e instanceof PiError && NOT_NOW.includes(e.status));
/** So often the Pi may say that something is wrong with the new settings before the user is asked. */
const DOUBTS = 2;

const WENT_BACK = "The Pi went back to the old settings.";

/**
 * Waits until the applied change runs, then keeps it; false: the Pi says that something is wrong, so the user decides.
 * The connection may break at any point while the network changes, and a lost answer (of apply too: [answered] false)
 * does not say whether the Pi did it. So the Pi is asked again, and its `pending` and the settings' revision decide.
 * [onSilent] hears whether it answers at the moment.
 */
async function settle(baseRev: string, answered: boolean, onSilent: (silent: boolean) => void): Promise<boolean> {
  let kept = false; // keep was sent
  let doubts = 0;
  for (const end = Date.now() + GIVE_UP_MS; Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    try {
      const s = await rpc<Status>("status", {}, ANSWER_MS);
      onSilent(false);
      if (s.pending?.confirmed) return true;
      if (!s.pending) {
        const { rev } = await getConfig(ANSWER_MS);
        if (rev === baseRev) {
          const why = s.error ? ` ${plain(s.error)}` : "";
          throw new Error(answered || kept ? WENT_BACK + why : "The connection broke, and the Pi still has the old settings. Try again.");
        }
        if (kept) return true;
        // refused, or done and settled by someone else: the user has to look
        throw new PiError(409, "The settings changed meanwhile.");
      }
      if (s.state === "running" && !s.error) {
        kept = true;
        await post("/api/keep", { id: s.pending.id }, ANSWER_MS);
        return true;
      }
      if (++doubts >= DOUBTS) return false;
    } catch (e) {
      if (!notNow(e)) throw e;
      onSilent(isLost(e));
    }
  }
  throw new Error(kept ? "The Pi does not answer. Load this page again to see which settings it uses." : "The Pi does not answer. It returns to the old settings by itself.");
}

const refuse = (r: Checked) => {
  if (!r.ok) throw new Refused((r.problems ?? []).map((p) => p.message));
};
const ownChanged = (e: Edit) => e.own !== undefined && !jsonEqual(e.own.now, e.own.base);
/** What validate and apply get. The country and radios only when they changed. */
const sent = (e: Edit) => ({ config: e.config, ...(ownChanged(e) ? { platform: e.own!.now } : {}) });
const NO_PLATFORM: PlatformSettings = { country: "", radios: {} };

export function DraftProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const loaded = useQuery({ queryKey: ["config"], queryFn: () => getConfig(20_000), refetchInterval: 30_000 });
  const info = usePlatform();
  const status = useStatus().data;
  const pending = usePending();
  const stored = useMemo(() => (loaded.data ? readPhoneConfig(loaded.data.config) : null), [loaded.data]);
  const platform = useMemo<PlatformSettings | null>(() => (info.data ? { country: info.data.platform.country, radios: info.data.platform.radios ?? {} } : null), [info.data]);
  const [edit, setEdit] = useState<Edit | null>(null);
  const [silent, setSilent] = useState(false);
  const [saved, setSaved] = useState(false);
  const dirty = edit !== null && (!jsonEqual(edit.config, edit.base) || ownChanged(edit));

  const check = useMutation({
    mutationFn: async (e: Edit): Promise<Review> => {
      const r = await rpc<Checked>("validate", sent(e), APPLY_MS);
      refuse(r);
      const { base, now } = e.own ?? { base: NO_PLATFORM, now: NO_PLATFORM };
      const single = status?.radios.some((x) => x.segmented === false) ?? false;
      return { changes: describeChanges(e.base, e.config, base, now, single), warnings: (r.warnings ?? []).map(plain) };
    },
  });
  const save = useMutation({
    mutationFn: async (e: Edit) => {
      setSilent(false);
      if (e.unchecked) refuse(await rpc<Checked>("validate", sent(e), APPLY_MS));
      const answer = await rpc<Checked>("apply", { ...sent(e), baseRev: e.rev }, APPLY_MS).catch((err: unknown) => {
        if (isLost(err)) return null;
        throw err;
      });
      if (answer) refuse(answer);
      else setSilent(true);
      return settle(e.rev, answer !== null, setSilent);
    },
    onSuccess: async (kept) => {
      await qc.invalidateQueries();
      if (!kept) return; // the edits stay for the case that the Pi goes back
      setEdit(null);
      setSaved(true);
    },
    onError: () => void qc.invalidateQueries({ queryKey: STATUS }),
  });
  const forget = () => {
    check.reset();
    save.reset();
    setSaved(false);
  };

  // A change that is over leaves the new settings or the old ones: read them. So does one made elsewhere.
  const pendingId = pending?.id ?? null;
  const before = useRef(pendingId);
  useEffect(() => {
    if (before.current && !pendingId) void qc.invalidateQueries();
    before.current = pendingId;
  }, [pendingId, qc]);
  const applied = status?.state === "running" && !pendingId ? status.applied : "";
  useEffect(() => {
    if (applied && loaded.data && applied !== loaded.data.rev) void qc.invalidateQueries({ queryKey: ["config"] });
    // only when the Pi runs something else than before: settings stored without being applied would ask for ever
  }, [applied]);

  // The user kept the edits by hand (PendingBar): they are the Pi's settings now, passwords aside.
  const kept = edit !== null && !save.isPending && save.data === false && loaded.data !== undefined && loaded.data.rev !== edit.rev && (!pending || pending.confirmed);
  useEffect(() => {
    if (kept) {
      setEdit(null);
      forget();
    }
  }, [kept]);

  const start = (): Edit | null =>
    edit && dirty ? edit : loaded.data && stored ? { rev: loaded.data.rev, base: stored, config: stored } : null;
  const set = (patch: Partial<Edit>) => {
    forget();
    const e = start();
    if (e) setEdit({ ...e, ...patch });
  };

  const value: Draft = {
    config: (dirty ? edit.config : stored) ?? null,
    stored,
    platform: (dirty ? edit.own?.now : undefined) ?? platform,
    loadError: loaded.error ?? info.error,
    dirty,
    change: (config) => set({ config }),
    changePlatform: (now) => platform && set({ own: { base: (dirty ? edit.own?.base : undefined) ?? platform, now } }),
    discard: () => {
      forget();
      setEdit(null);
      void qc.invalidateQueries({ queryKey: ["config"] });
    },
    save: () => {
      if (!edit || !dirty) return;
      forget();
      check.mutate(edit);
    },
    checking: check.isPending,
    review: check.data ?? null,
    apply: () => {
      if (!edit) return;
      check.reset();
      save.mutate(edit);
    },
    cancel: () => check.reset(),
    submit: (config, p) => {
      if (!loaded.data || !stored || !platform) return;
      forget();
      save.mutate({ rev: loaded.data.rev, base: stored, config, own: { base: platform, now: p }, unchecked: true });
    },
    saving: save.isPending,
    onTrial: save.data === false && pending !== null,
    silent,
    saveError: check.error ?? save.error,
    overtaken: dirty && !save.isPending && !pending && save.data !== false && loaded.data !== undefined && loaded.data.rev !== edit.rev,
    keepMine: () => {
      forget();
      void qc.fetchQuery<ConfigGet>({ queryKey: ["config"], queryFn: () => getConfig(20_000) }).then((r) => {
        if (!edit) return;
        const next = { ...edit, rev: r.rev, base: readPhoneConfig(r.config) };
        setEdit(next);
        check.mutate(next);
      }, () => {});
    },
    // not if the connection check undid it since
    saved: saved && !status?.error,
  };
  return <DraftContext.Provider value={value}>{children}</DraftContext.Provider>;
}
