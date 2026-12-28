/*
 * The USB port's settings and a change of them. The board answers usb_port_set, then unplugs the port and plugs it in
 * with the new role, and goes back by itself unless the change is kept. The cable may be this page's own connection,
 * so a lost answer decides nothing: the board is asked again, and its `pending` and its settings tell what came of it.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { jsonEqual } from "@web/lib/json";
import { PiError, isLost, rpc } from "../../api";
import { type Network, type Outcome, type UsbPending, type UsbPort, type UsbPortConfig, type Watch, needsKeep, outcomeOf, toSend } from "./usbPort";

const KEY = ["usb_port"];
const POLL_MS = 2000;
const IDLE_MS = 10_000;
/** A connection that hangs, as one over the cable does after the change, is given up for a new one. */
const ANSWER_MS = 5000;
/** The board checks the change, and may first have to end something else, before it answers. */
const SET_MS = 30_000;
/** How long the board may refuse Keep because the port is still being plugged in again. */
const NOT_YET_MS = 15_000;
/** After a change the port is plugged in once more, or its state changes: look often. */
const SETTLE_MS = 15_000;

const loggedOut = (e: unknown): boolean => e instanceof PiError && (e.status === 401 || e.status === 403);

async function get(): Promise<UsbPort> {
  const p = await rpc<UsbPort>("usb_port_get", {}, ANSWER_MS);
  // an empty list may come as null from Go
  return p.supported && !p.config.lan.canReach ? { ...p, config: { ...p.config, lan: { ...p.config.lan, canReach: [] } } } : p;
}

export function useUsbPort(networks: Network[] | null) {
  const qc = useQueryClient();
  const [edit, setEdit] = useState<UsbPortConfig | null>(null);
  // the change under way; an answer the board gave before `since` says nothing about it
  const [watch, setWatch] = useState<(Watch & { since: number }) | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [fastUntil, setFastUntil] = useState(0);
  const finish = (came: Outcome) => {
    setOutcome(came);
    setFastUntil(Date.now() + SETTLE_MS);
  };

  const set = useMutation({
    mutationFn: async (config: UsbPortConfig) => {
      await qc.cancelQueries({ queryKey: KEY });
      return rpc<{ pending: UsbPending | null }>("usb_port_set", { config }, SET_MS).catch((e: unknown) => {
        if (isLost(e)) return null;
        throw e;
      });
    },
    onSuccess: (answer, config) => {
      if (answer && !answer.pending) {
        // stored at once, nothing waits
        qc.setQueryData<UsbPort>(KEY, (p) => p && { ...p, config, pending: null });
        setEdit(null);
        finish("saved");
        return;
      }
      if (answer) qc.setQueryData<UsbPort>(KEY, (p) => p && { ...p, pending: answer.pending });
      setWatch({ before: port.data?.config ?? null, taken: answer !== null, seen: null, goBack: false, since: Date.now() });
    },
  });

  const port = useQuery({
    queryKey: KEY,
    queryFn: get,
    retry: false,
    // an answer from before the change must not come in after it
    enabled: !set.isPending,
    refetchInterval: (q) => (watch || q.state.data?.pending || Date.now() < fastUntil ? POLL_MS : IDLE_MS),
  });
  const { data, dataUpdatedAt } = port;
  const pending = data?.pending ?? null;
  const deadline = pending ? dataUpdatedAt + pending.secondsLeft * 1000 : null;

  useEffect(() => {
    if (!data?.supported || (watch && dataUpdatedAt <= watch.since)) return;
    if (data.pending) {
      if (!watch) setOutcome(null); // of an earlier change
      const seen = { pending: data.pending, config: data.config };
      if (!watch?.seen || !jsonEqual(watch.seen.config, seen.config)) setWatch({ before: null, goBack: false, since: 0, ...watch, taken: true, seen });
    } else if (watch) {
      const came = outcomeOf(watch, data.config);
      setWatch(null);
      finish(came);
      // after a change that did not hold, the form still has it for the next try
      if (came === "kept" || came === "saved" || watch.goBack) setEdit(null);
    }
  }, [data, dataUpdatedAt, watch]);

  const end = useMutation({
    mutationFn: async (how: "keep" | "revert") => {
      if (how === "revert") setWatch((w) => w && { ...w, goBack: true });
      const giveUp = Date.now() + NOT_YET_MS;
      for (;;) {
        try {
          return void (await rpc(`usb_port_${how}`, {}, ANSWER_MS));
        } catch (e) {
          const notYet = how === "keep" && !loggedOut(e) && Date.now() < giveUp;
          if (!isLost(e) && !notYet) throw e;
        }
        // it may have done it, or not be ready for it: ask, and send it again only while the change still waits
        await new Promise((r) => setTimeout(r, POLL_MS));
        const now = await qc.fetchQuery({ queryKey: KEY, queryFn: get, retry: false }).catch(() => null);
        if (now ? !now.pending : deadline === null || Date.now() > deadline) return;
      }
    },
    onSettled: () => qc.invalidateQueries({ queryKey: KEY }),
  });

  const config = edit ?? data?.config ?? null;
  const next = data && config ? toSend(config, data.config, networks) : null;
  const waiting = set.isPending || watch !== null || pending !== null;
  const forget = () => {
    setOutcome(null);
    set.reset();
    end.reset();
  };
  return {
    data,
    loadError: port.error,
    /** What the form shows. */
    config,
    /** What Apply sends. */
    next,
    /** Whether Apply starts a change that has to be kept, or stores at once. */
    toKeep: !!data && !!next && needsKeep(data.config, next),
    dirty: !waiting && !!data && !!next && !jsonEqual(next, data.config),
    change: (c: UsbPortConfig) => {
      forget();
      setEdit(c);
    },
    discard: () => {
      forget();
      setEdit(null);
    },
    apply: () => {
      if (!next) return;
      forget();
      set.mutate(next);
    },
    sending: set.isPending,
    /** A change is being sent or waits for Keep. */
    waiting,
    pending,
    /** When the board goes back by itself (Date.now()). */
    deadline,
    /** The board does not answer at the moment. */
    silent: isLost(port.error) || (watch !== null && !watch.taken),
    /** The board answers, but not with the port's state (the session ended, say): what the card shows is old. */
    failed: data && !isLost(port.error) ? port.error : null,
    keep: () => end.mutate("keep"),
    goBack: () => end.mutate("revert"),
    ending: end.isPending ? end.variables : null,
    /** Refused by the board. */
    error: set.error ?? (pending ? end.error : null),
    outcome,
  };
}
