import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Clock,
  ExternalLink,
  Minimize2,
  Pause,
  Play,
  RotateCcw,
  Square,
  X,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ApiError,
  apiGet,
  apiSend,
  invalidateResource,
  useCreateResource,
  useResourceList,
  useUpdateResource,
} from "../../lib/api";
import type { GenericRow } from "../../lib/api";
import { useClientNames } from "../../lib/client-picker";
import { useBusinessProfile } from "../../lib/business";
import { formatDayLabel } from "../../lib/format";
import { useSession } from "../../lib/session";
import { readStorage, removeStorage, writeStorage } from "../../lib/storage";
import { businessStorageKey, tabBusiness } from "../../lib/tab-business";
import { isFlatRateProject } from "../../../shared/time-rates";
import { timerMinuteSeconds } from "../../../shared/time-entry-times";
import type { ServerTimerState, TimerPreset, TimerResponse } from "../../../shared/timer";
import { ClientPicker } from "../client-picker";
import { noServiceLabel, serviceIsBillable } from "../../pages/ops/project-services";
import { NoteField } from "../form-bits";
import { useToast } from "../toast";
import { acceptsIncoming, newTabId, readTimerStamp, stampTimer } from "./timer-tab-sync";

export type { TimerPreset } from "../../../shared/timer";

const STORAGE_KEY = "bosbooks:timer:v2";
const LEGACY_STORAGE_KEY = "fb:floating-timer:v1";
const SERVER_POLL_MS = 15_000;
const NOTE_SYNC_DEBOUNCE_MS = 350;
/** One timer per business: its client, project and entry ids are that business's (#747). */
const storageKey = () => businessStorageKey(STORAGE_KEY);
const handoffKey = () => businessStorageKey("bosbooks:timer-handoff");
const OPEN_EVENT = "bosbooks:open-timer";

/**
 * One tab at a time saves or clears the timer on the server, in the order they asked: a slow clear
 * from the tab that logged its time would otherwise delete the timer another tab just started.
 */
async function inTabOrder(send: () => Promise<void>): Promise<void> {
  let acquired = false;
  try {
    if (navigator.locks) {
      await navigator.locks.request(storageKey(), () => {
        acquired = true;
        return send();
      });
      return;
    }
  } catch (error) {
    if (acquired) throw error;
  }
  // With locks unavailable or denied, keep this tab's own queue moving.
  await send();
}

type StoredTimerState = {
  open: boolean;
  minimized: boolean;
  running: boolean;
  elapsedSec: number;
  startedAtMs: number | null;
  clientSourceId: string;
  projectSourceId: string;
  serviceSourceId: string;
  note: string;
  billable: boolean;
  /** Billable was set by hand: a new client or project no longer changes it. */
  billableByHand: boolean;
  /** "Apply to retainer" when the client or project has one (FreshBooks' timer checkbox). */
  applyToRetainer: boolean;
  /** Resuming a logged entry ("Resume Timer on [Day]"): logging adds to it instead of a new one. */
  resumeEntryId: string | null;
  /** The resumed entry's day. Kept without its id when that entry is gone: the timer says so. */
  resumeLabel: string;
  /** What the resumed entry filled the timer with: logging saves only what differs from it. */
  resumedAs: TimerPreset | null;
  /** Monotonic server timestamp of the last synced state. */
  serverUpdatedAtMs?: number;
  /** true once persisted on the server; false/undefined when local edits haven't synced yet. */
  syncedToServer?: boolean;
  /** Signed-in user who owns this cached localStorage entry. */
  ownerUserId?: string;
};

const DEFAULT_STATE: StoredTimerState = {
  open: false,
  minimized: false,
  running: false,
  elapsedSec: 0,
  startedAtMs: null,
  clientSourceId: "",
  projectSourceId: "",
  serviceSourceId: "",
  note: "",
  // No client yet: internal time is Non-Billable (FreshBooks).
  billable: false,
  billableByHand: false,
  applyToRetainer: true,
  resumeEntryId: null,
  resumeLabel: "",
  resumedAs: null,
};

function loadTimerState(userId?: string): StoredTimerState {
  // A timer saved before timers were per business moves to the first business that opens.
  return parseTimerState(
    readStorage(storageKey(), STORAGE_KEY) ?? readStorage(STORAGE_KEY, LEGACY_STORAGE_KEY),
    userId,
  );
}

function parseTimerState(raw: string | null, userId?: string): StoredTimerState {
  if (!raw) return DEFAULT_STATE;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredTimerState> & {
      serviceName?: string;
      rev?: unknown;
      tabId?: unknown;
    };
    if (parsed.ownerUserId && userId && parsed.ownerUserId !== userId) return DEFAULT_STATE;
    // rev and tabId stamp the stored copy (#1245); they aren't part of the timer.
    const { serviceName: _legacyServiceName, rev: _rev, tabId: _tabId, ...rest } = parsed;
    return { ...DEFAULT_STATE, ...rest };
  } catch {
    return DEFAULT_STATE;
  }
}

function toServerPayload(state: StoredTimerState): Omit<ServerTimerState, "updatedAtMs"> {
  return {
    running: state.running,
    elapsedSec: Math.max(0, Math.floor(state.elapsedSec)),
    startedAtMs: state.running ? state.startedAtMs : null,
    clientSourceId: state.clientSourceId,
    projectSourceId: state.projectSourceId,
    serviceSourceId: state.serviceSourceId,
    note: state.note,
    billable: state.billable,
    billableByHand: state.billableByHand,
    applyToRetainer: state.applyToRetainer,
    resumeEntryId: state.resumeEntryId,
    resumeLabel: state.resumeLabel,
    resumedAs: state.resumedAs,
  };
}

function isActiveTimer(state: Pick<StoredTimerState, "running" | "elapsedSec">): boolean {
  return state.running || state.elapsedSec > 0;
}

/** Whether a saved timer has time that isn't logged. */
function holdsTime(raw: string | null): boolean {
  const saved = parseTimerState(raw);
  return isActiveTimer(saved);
}

/** Seconds accumulated by a running segment, folded into elapsedSec when the timer stops. */
function runningDelta(state: StoredTimerState, now = Date.now()): number {
  return state.running && state.startedAtMs
    ? Math.max(0, Math.floor((now - state.startedAtMs) / 1000))
    : 0;
}

/** Stop the timer without losing the running segment. */
function pauseState(prev: StoredTimerState): StoredTimerState {
  return {
    ...prev,
    running: false,
    elapsedSec: prev.elapsedSec + runningDelta(prev),
    startedAtMs: null,
  };
}

/** Wall-clock date-time (YYYY-MM-DDTHH:mm:ss, no offset) in the given IANA timezone. */
function localDateTime(timeZone: string, now = new Date()): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
    return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}:${get("second")}`;
  } catch {
    const d = now;
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
}

function projectClientId(p: GenericRow): string {
  const raw = (p.rawJson ?? {}) as Record<string, unknown>;
  return String(p.clientSourceId ?? raw.client_id ?? "");
}

export function formatHMS(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** The timer opened: filled from a logged entry when there's a preset, and started when asked. */
function openedState(
  prev: StoredTimerState,
  autoStart = false,
  preset?: TimerPreset,
): StoredTimerState {
  const base = preset
    ? {
        ...prev,
        clientSourceId: preset.clientSourceId ?? "",
        projectSourceId: preset.projectSourceId ?? "",
        serviceSourceId: preset.serviceSourceId ?? "",
        note: preset.note ?? "",
        billable: preset.billable ?? prev.billable,
        billableByHand: false,
        applyToRetainer: preset.applyToRetainer ?? true,
        resumeEntryId: preset.resumeEntryId ?? null,
        resumeLabel: preset.resumeLabel ?? "",
        resumedAs: preset,
        elapsedSec: preset.elapsedSec ?? 0,
        running: false,
        startedAtMs: null,
      }
    : prev;
  const shouldStart = autoStart && !base.running;
  return {
    ...base,
    open: true,
    minimized: false,
    running: shouldStart ? true : base.running,
    startedAtMs: shouldStart ? Date.now() : base.startedAtMs,
  };
}

/**
 * Trigger opening and optionally starting the persistent bottom-right timer from anywhere. A preset
 * fills it from a logged entry ("Start Timer Today" / "Resume Timer on [Day]").
 */
export function openFloatingTimer(autoStart = false, preset?: TimerPreset) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: { autoStart, preset } }));
}

/** "HH:MM" for a timestamp, in the browser's clock (the time input's). */
function clockOf(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

const NEW = "__new__";

/**
 * Persistent bottom-right floating timer widget:
 * Live `00:00:00` counter, Client/Project/Service picker, Note, Start/Pause, and Log Time CTA.
 */
export function FloatingTimer({ popout = false }: { popout?: boolean } = {}) {
  const toast = useToast();
  const qc = useQueryClient();
  const session = useSession();
  const userId = session.state?.user?.id;
  // Read once: whether this business already has a stored timer, and its stamp (#1245).
  const [initial] = useState(() => {
    const raw = readStorage(storageKey());
    return { raw, state: raw === null ? loadTimerState(userId) : parseTimerState(raw, userId) };
  });
  const [state, setState] = useState<StoredTimerState>(initial.state);
  const stateRef = useRef(state);
  /** Ties are decided by the writer of the winning copy, which may be another tab. */
  const [tabId] = useState(newTabId);
  const winnerRef = useRef({
    state: initial.state,
    stamp: readTimerStamp(initial.raw) ?? { rev: 0, tabId },
  });
  /**
   * States that storage has held: loaded on open, received from another tab, or written here. They
   * never count as local edits, so they can't overwrite another tab's newer edits (#1245).
   * All of them, not only the last: another copy can arrive before the effects of this one run.
   */
  const inStorageRef = useRef(new WeakSet(initial.raw !== null ? [initial.state] : []));
  // A local edit can arrive as soon as the new note is visible, before passive effects run.
  useLayoutEffect(() => {
    stateRef.current = state;
  }, [state]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  /** Inline "+ New client / project / service" (FreshBooks creates them from the timer). */
  const [creating, setCreating] = useState<"client" | "project" | "service" | null>(null);
  const [newName, setNewName] = useState("");
  const creatingInline = useRef(false);

  // Serialized, coalesced client -> server sync so PUT and DELETE never race out of order (#695).
  const localSeqRef = useRef(0);
  const pendingSyncRef = useRef<{
    state: StoredTimerState;
    seq: number;
    handoff?: string;
    /** A clear sent again: only the timer the server saved at this moment. */
    clearOnlyMs?: number;
  } | null>(null);
  const syncLoopActiveRef = useRef(false);
  const syncDebounceRef = useRef<number | null>(null);

  const flushServerSync = useCallback(async () => {
    if (syncDebounceRef.current !== null) {
      window.clearTimeout(syncDebounceRef.current);
      syncDebounceRef.current = null;
    }
    if (syncLoopActiveRef.current) return;
    syncLoopActiveRef.current = true;
    try {
      while (pendingSyncRef.current) {
        await inTabOrder(async () => {
          // Another tab may have changed the timer while this one waited its turn.
          const job = pendingSyncRef.current;
          if (!job) return;
          pendingSyncRef.current = null;
          if (job.handoff) {
            // Only one remaining tab takes over, and only while the same edit is still current.
            if (readStorage(handoffKey()) !== job.handoff) return;
            removeStorage(handoffKey());
            if (JSON.stringify(readTimerStamp(readStorage(storageKey()))) !== job.handoff) return;
          }
          try {
            // A stalled response mustn't hold every tab's writes past the next poll.
            const signal = AbortSignal.timeout?.(SERVER_POLL_MS);
            if (isActiveTimer(job.state)) {
              const res = await apiSend<TimerResponse>(
                "/api/timer",
                "PUT",
                toServerPayload(job.state),
                signal,
              );
              if (localSeqRef.current === job.seq) {
                setState((prev) => ({
                  ...prev,
                  syncedToServer: true,
                  serverUpdatedAtMs: res.data?.updatedAtMs ?? prev.serverUpdatedAtMs,
                  ownerUserId: userId ?? prev.ownerUserId,
                }));
              }
            } else {
              const only = job.clearOnlyMs === undefined ? "" : `?updatedAtMs=${job.clearOnlyMs}`;
              await apiSend(`/api/timer${only}`, "DELETE", undefined, signal);
              if (localSeqRef.current === job.seq) {
                setState((prev) => ({
                  ...prev,
                  syncedToServer: true,
                  serverUpdatedAtMs: 0,
                  ownerUserId: userId ?? prev.ownerUserId,
                }));
              }
            }
          } catch {
            // Offline or transient error: keep syncedToServer=false so the next focus/poll retries.
          }
        });
      }
    } finally {
      syncLoopActiveRef.current = false;
    }
  }, [userId]);

  const takeOverSync = useCallback(() => {
    const handoff = readStorage(handoffKey());
    if (!handoff || !userId || pendingSyncRef.current) return false;
    if (JSON.stringify(readTimerStamp(readStorage(storageKey()))) !== handoff) return false;
    const local = loadTimerState(userId);
    if (local.ownerUserId !== userId || local.syncedToServer !== false) return false;
    pendingSyncRef.current = { state: local, seq: ++localSeqRef.current, handoff };
    void flushServerSync();
    return true;
  }, [flushServerSync, userId]);

  const enqueueServerSync = useCallback(
    (next: StoredTimerState, debounceMs = 0) => {
      const seq = ++localSeqRef.current;
      pendingSyncRef.current = { state: next, seq };
      if (syncDebounceRef.current !== null) {
        window.clearTimeout(syncDebounceRef.current);
        syncDebounceRef.current = null;
      }
      if (debounceMs > 0) {
        syncDebounceRef.current = window.setTimeout(() => {
          syncDebounceRef.current = null;
          void flushServerSync();
        }, debounceMs);
      } else {
        void flushServerSync();
      }
    },
    [flushServerSync],
  );

  /** Update local state from a user action and sync to the server when active or clearing. */
  const updateLocal = useCallback(
    (
      updater: (prev: StoredTimerState) => StoredTimerState,
      opts: { sync?: boolean; debounceMs?: number } = {},
    ) => {
      const prev = stateRef.current;
      const rawNext = updater(prev);
      const wasActive = isActiveTimer(prev);
      const nowActive = isActiveTimer(rawNext);
      const shouldSync = opts.sync !== false && (nowActive || (wasActive && !nowActive));
      const next: StoredTimerState = {
        ...rawNext,
        ownerUserId: userId ?? rawNext.ownerUserId,
        ...(shouldSync ? { syncedToServer: false } : {}),
      };
      stateRef.current = next;
      setState(next);
      if (shouldSync) enqueueServerSync(next, opts.debounceMs ?? 0);
    },
    [enqueueServerSync, userId],
  );

  /** Pull the signed-in member's timer from the server so it follows across browsers and devices. */
  const pullFromServer = useCallback(async () => {
    if (!userId) return;
    if (syncLoopActiveRef.current || pendingSyncRef.current || syncDebounceRef.current !== null)
      return;
    const seqAtStart = localSeqRef.current;
    try {
      const res = await apiGet<TimerResponse>("/api/timer");
      if (
        localSeqRef.current !== seqAtStart ||
        syncLoopActiveRef.current ||
        pendingSyncRef.current ||
        syncDebounceRef.current !== null
      ) {
        return;
      }
      const localRaw = readStorage(storageKey());
      const local = loadTimerState(userId);
      const localActive = isActiveTimer(local);
      // If every tab closed, don't replay a queued clear over a newer timer from another device.
      if (
        local.syncedToServer === false &&
        (localActive || (res.data?.updatedAtMs ?? 0) <= (local.serverUpdatedAtMs ?? 0)) &&
        takeOverSync()
      )
        return;
      // Unsynced local timer (offline edit, pre-#695 localStorage, or test seed): push it up.
      if (localActive && local.syncedToServer !== true) {
        // Another open tab wrote it and is syncing it: pushing its copy from here could land on
        // the server after that tab's newer one (#1245).
        const writer = readTimerStamp(localRaw)?.tabId;
        if (writer && writer !== tabId) return;
        const toPush: StoredTimerState = {
          ...local,
          ownerUserId: userId,
          syncedToServer: false,
        };
        stateRef.current = toPush;
        setState(toPush);
        enqueueServerSync(toPush, 0);
        return;
      }

      const remote = res.data;
      if (!remote) {
        if (localActive && local.syncedToServer === true) {
          // Logged or discarded on another device (or via MCP): clear this browser's mirror.
          const cleared: StoredTimerState = {
            ...stateRef.current,
            running: false,
            elapsedSec: 0,
            startedAtMs: null,
            note: "",
            billableByHand: false,
            resumeEntryId: null,
            resumeLabel: "",
            resumedAs: null,
            syncedToServer: false,
            serverUpdatedAtMs: 0,
            ownerUserId: userId,
          };
          stateRef.current = cleared;
          setState(cleared);
          invalidateResource(qc, "timeEntries");
        }
        return;
      }

      const prevUpdatedAt = local.serverUpdatedAtMs ?? 0;
      // The server still holds the very timer this browser ended: that clear didn't get through.
      if (!localActive && local.syncedToServer === false && remote.updatedAtMs === prevUpdatedAt) {
        const seq = ++localSeqRef.current;
        pendingSyncRef.current = { state: local, seq, clearOnlyMs: prevUpdatedAt };
        void flushServerSync();
        return;
      }
      // A reset in another tab keeps the old timestamp until DELETE finishes. A focus or poll
      // mustn't reopen that same timer in the meantime.
      if (remote.updatedAtMs > prevUpdatedAt) {
        const now = Date.now();
        const clockOffsetMs = now - res.serverNowMs;
        const adjustedStart =
          remote.running && remote.startedAtMs !== null ? remote.startedAtMs + clockOffsetMs : null;
        const current = stateRef.current;
        const shouldOpen =
          popout || current.open || remote.updatedAtMs !== (current.serverUpdatedAtMs ?? 0);
        const adopted: StoredTimerState = {
          ...current,
          open: shouldOpen,
          minimized: popout ? false : current.open ? current.minimized : false,
          running: remote.running,
          elapsedSec: remote.elapsedSec,
          startedAtMs: adjustedStart,
          clientSourceId: remote.clientSourceId,
          projectSourceId: remote.projectSourceId,
          serviceSourceId: remote.serviceSourceId,
          note: remote.note,
          billable: remote.billable,
          billableByHand: remote.billableByHand,
          applyToRetainer: remote.applyToRetainer,
          resumeEntryId: remote.resumeEntryId,
          resumeLabel: remote.resumeLabel,
          resumedAs: remote.resumedAs,
          serverUpdatedAtMs: remote.updatedAtMs,
          syncedToServer: true,
          ownerUserId: userId,
        };
        stateRef.current = adopted;
        setState(adopted);
        setNowMs(now);
      }
    } catch {
      // Offline or session expired: keep local cache as-is.
    }
  }, [enqueueServerSync, flushServerSync, popout, qc, tabId, takeOverSync, userId]);

  const { timezone, timeEntryFormat } = useBusinessProfile();
  // Settings → Time Tracking → Start and end times: the timer has an editable start and no Pause.
  const startEndMode = timeEntryFormat === "startEnd";

  // Only load pickers while the timer panel is actually visible.
  const listsEnabled = popout || (state.open && !state.minimized);
  const { data: projects } = useResourceList<GenericRow>("projects", undefined, {
    enabled: listsEnabled,
  });
  const servicesQuery = useResourceList<GenericRow>("services", undefined, {
    enabled: listsEnabled,
  });
  const services = servicesQuery.data;
  const { data: retainers } = useResourceList<GenericRow>("retainers", undefined, {
    enabled: listsEnabled,
  });
  const createTimeEntry = useCreateResource("timeEntries");
  const updateTimeEntry =
    useUpdateResource<Record<"localStartedAt" | "startedAt", string | null>>("timeEntries");
  const createClient = useCreateResource<{ sourceId: string }>("clients");
  const createProject = useCreateResource<{ sourceId: string }>("projects");
  const createService = useCreateResource<{ sourceId: string }>("services");

  // The chosen client's name (the clients are searched on the server, #492).
  const selectedProject = (projects ?? []).find((p) => p.sourceId === state.projectSourceId);
  const cMap = useClientNames([
    state.clientSourceId,
    selectedProject ? projectClientId(selectedProject) : null,
  ]);

  const visibleProjects = useMemo(
    () =>
      (projects ?? []).filter(
        (p) => !state.clientSourceId || projectClientId(p) === state.clientSourceId,
      ),
    [projects, state.clientSourceId],
  );

  // A project that moved to another client (#682): the timer shows, and logs, its client now.
  const movedClient =
    selectedProject && projectClientId(selectedProject) !== state.clientSourceId
      ? projectClientId(selectedProject)
      : null;
  useEffect(() => {
    if (movedClient) updateLocal((prev) => ({ ...prev, clientSourceId: movedClient }));
  }, [movedClient, updateLocal]);

  // Persist this tab's own changes to the localStorage mirror, stamped with the next revision.
  // A state that came from storage (on open, or from another tab) is not written back (#1245).
  useEffect(() => {
    if (inStorageRef.current.has(state)) return;
    inStorageRef.current.add(state);
    const stamp = { rev: winnerRef.current.stamp.rev + 1, tabId };
    winnerRef.current = { state, stamp };
    writeStorage(storageKey(), stampTimer(state, stamp));
  }, [state, tabId]);

  // Pull from server on mount, window focus, tab visibility restore, and periodically while visible.
  useEffect(() => {
    void pullFromServer();
    const onFocus = () => void pullFromServer();
    const onVisibility = () => {
      if (document.visibilityState === "visible") void pullFromServer();
    };
    const onPageHide = () => {
      const pending = pendingSyncRef.current;
      // A clear sent again isn't handed over: the next refresh finds that timer again by itself.
      if (!pending || pending.clearOnlyMs !== undefined) return;
      const debounced = syncDebounceRef.current !== null;
      if (syncDebounceRef.current !== null) window.clearTimeout(syncDebounceRef.current);
      syncDebounceRef.current = null;
      pendingSyncRef.current = null;
      const stamp = readTimerStamp(readStorage(storageKey()));
      if (!stamp || stamp.tabId !== tabId || stamp.rev !== winnerRef.current.stamp.rev) return;
      if (!debounced || syncLoopActiveRef.current) {
        // A keepalive here would jump ahead of the tab holding the lock. Leave this edit
        // for a remaining tab (or the next load) to send in order.
        writeStorage(handoffKey(), JSON.stringify(stamp));
        return;
      }
      void fetch("/api/timer", {
        method: "PUT",
        credentials: "same-origin",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(toServerPayload(pending.state)),
      });
    };
    const intervalId = window.setInterval(() => {
      if (document.visibilityState === "visible") void pullFromServer();
    }, SERVER_POLL_MS);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [pullFromServer, tabId]);

  // One timer across tabs: another tab starting, pausing or logging it updates this one, so two
  // tabs never each keep their own running timer and log the same time twice (#275).
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === handoffKey() && e.newValue) takeOverSync();
      if (e.key !== storageKey()) return;
      const incoming = readTimerStamp(e.newValue);
      const winner = winnerRef.current;
      if (incoming && !acceptsIncoming(incoming, winner.stamp)) {
        // Only repair a strictly older write that's still in storage. Keep the winning stamp
        // so the repair can't outrank the next letter or cancel the writer's pending save.
        if (acceptsIncoming(winner.stamp, incoming) && readStorage(e.key) === e.newValue) {
          writeStorage(e.key, stampTimer(winner.state, winner.stamp));
        }
        return;
      }
      // A server sync this tab started no longer applies: its result mustn't change the new state.
      localSeqRef.current += 1;
      if (syncDebounceRef.current !== null) {
        window.clearTimeout(syncDebounceRef.current);
        syncDebounceRef.current = null;
      }
      pendingSyncRef.current = null;
      // Keep the note paired with its stamp even if another tab has written again.
      const next = parseTimerState(e.newValue, userId);
      winnerRef.current = { state: next, stamp: incoming ?? winner.stamp };
      inStorageRef.current.add(next);
      stateRef.current = next;
      setState(next);
      // The other tab logged its time (or reset it): show the entry in this tab's lists too.
      if (holdsTime(e.oldValue) && !holdsTime(e.newValue)) invalidateResource(qc, "timeEntries");
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [qc, takeOverSync, userId]);

  /** ▶ on a logged entry while the timer holds time that isn't logged: waits for Log or Discard. */
  const [pending, setPending] = useState<{ autoStart?: boolean; preset: TimerPreset } | null>(null);
  const pendingAlertRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  // Move focus into the prompt when it opens (the panel sits after <main> in the DOM).
  useEffect(() => {
    if (pending) pendingAlertRef.current?.focus();
  }, [pending]);

  const cancelPending = () => {
    setPending(null);
    const opener = openerRef.current;
    openerRef.current = null;
    if (opener?.isConnected) opener.focus();
  };

  // Listen for the global open-timer event
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ autoStart?: boolean; preset?: TimerPreset }>).detail;
      const held = loadTimerState(userId);
      // ▶ again on the entry the timer is resuming carries on with it.
      const preset =
        detail?.preset?.resumeEntryId && detail.preset.resumeEntryId === held.resumeEntryId
          ? undefined
          : detail?.preset;
      if (preset && (held.running || held.elapsedSec > 0)) {
        // Never drop that time unasked: load held from storage so stale React state can't wipe it.
        openerRef.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setPending({ autoStart: detail?.autoStart, preset });
        updateLocal(() => ({ ...held, open: true, minimized: false }), {
          sync: held.syncedToServer !== true,
        });
        return;
      }
      setPending(null);
      updateLocal((prev) => openedState(prev, detail?.autoStart, preset));
    };
    window.addEventListener(OPEN_EVENT, handler);
    return () => window.removeEventListener(OPEN_EVENT, handler);
  }, [updateLocal, userId]);

  // Once the held time is logged or discarded (here or in another tab), the entry whose ▶ was
  // pressed starts.
  useEffect(() => {
    if (!pending || state.running || state.elapsedSec > 0) return;
    // Focus on Log it first or Discard it (or on the page, as Log it first was disabled while
    // logging) would be lost with the prompt: back to the ▶ that was pressed, as on Cancel.
    const focused = document.activeElement;
    if (!focused || focused === document.body || pendingAlertRef.current?.contains(focused)) {
      if (openerRef.current?.isConnected) openerRef.current.focus();
    }
    openerRef.current = null;
    setPending(null);
    updateLocal((prev) => openedState(prev, pending.autoStart, pending.preset));
  }, [pending, state.running, state.elapsedSec, updateLocal]);

  // Tick every second while running
  useEffect(() => {
    if (!state.running) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [state.running]);

  const liveSeconds = state.elapsedSec + runningDelta(state, nowMs);

  const toggleRun = () => {
    // Resuming carries on with the held time, answering the question. Pausing leaves it open.
    if (!state.running) setPending(null);
    updateLocal((prev) =>
      prev.running ? pauseState(prev) : { ...prev, running: true, startedAtMs: Date.now() },
    );
  };

  const resetTimer = () => {
    updateLocal((prev) => ({
      ...prev,
      running: false,
      elapsedSec: 0,
      startedAtMs: null,
      billableByHand: false,
      resumeEntryId: null,
      resumeLabel: "",
      resumedAs: null,
    }));
  };

  /** Start and End Time mode: the start time can be typed (today, in this browser's clock). */
  const setStartClock = (hhmm: string) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
    if (!m) return;
    const d = new Date();
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (d.getTime() > Date.now()) return;
    updateLocal((prev) => ({ ...prev, running: true, elapsedSec: 0, startedAtMs: d.getTime() }));
  };

  /** The retainer this time draws down (same rule as the server), or null: hides the checkbox. */
  const retainerFor = (clientId: string, projectId: string): GenericRow | null => {
    const today = localDateTime(timezone).slice(0, 10);
    const live = (r: GenericRow | undefined) =>
      r &&
      Number((r as Record<string, unknown>).visibilityState ?? 0) === 0 &&
      String(r.status ?? "active").toLowerCase() === "active" &&
      (!r.startDate || String(r.startDate).slice(0, 10) <= today);
    const all = retainers ?? [];
    const project = projectId ? (projects ?? []).find((p) => p.sourceId === projectId) : undefined;
    if (project) {
      const rid = String((project as Record<string, unknown>).retainerId ?? "");
      const r = rid ? all.find((x) => x.sourceId === rid) : undefined;
      return live(r) ? r! : null;
    }
    if (!clientId) return null;
    return all.find((r) => String(r.clientSourceId ?? "") === clientId && live(r)) ?? null;
  };

  /** FreshBooks: internal time (no client), flat-rate projects and Non-Billable services start Non-Billable. */
  const defaultBillable = (clientId: string, projectId: string, serviceId: string): boolean => {
    if (!serviceIsBillable(services, serviceId)) return false;
    const project = projectId ? (projects ?? []).find((p) => p.sourceId === projectId) : undefined;
    if (project && isFlatRateProject(project as { projectType?: string | null })) return false;
    return Boolean(clientId || (project ? projectClientId(project) : ""));
  };

  const createInline = async () => {
    const name = newName.trim();
    if (!name || !creating || creatingInline.current) return;
    creatingInline.current = true;
    try {
      if (creating === "client") {
        const res = await createClient.mutateAsync({ organization: name });
        updateLocal((prev) => ({
          ...prev,
          clientSourceId: res.data.sourceId,
          projectSourceId: "",
          billable: prev.billableByHand
            ? prev.billable
            : defaultBillable(res.data.sourceId, "", prev.serviceSourceId),
        }));
      } else if (creating === "project") {
        const res = await createProject.mutateAsync({
          title: name,
          clientSourceId: state.clientSourceId || null,
          projectType: "hourly_rate",
        });
        updateLocal((prev) => ({
          ...prev,
          projectSourceId: res.data.sourceId,
          billable: prev.billableByHand
            ? prev.billable
            : defaultBillable(prev.clientSourceId, "", prev.serviceSourceId),
        }));
      } else {
        const res = await createService.mutateAsync({ name, billable: true });
        updateLocal((prev) => ({
          ...prev,
          serviceSourceId: res.data.sourceId,
          billable: prev.billableByHand
            ? prev.billable
            : defaultBillable(prev.clientSourceId, prev.projectSourceId, res.data.sourceId),
        }));
      }
      toast(`Created ${creating} “${name}”`, "success");
      setCreating(null);
      setNewName("");
    } catch (err) {
      toast(`Couldn't create the ${creating}: ${(err as Error).message}`, "error");
    } finally {
      creatingInline.current = false;
    }
  };

  const popOut = () => {
    const business = tabBusiness();
    // The window is reused and keeps the tab it was first opened from: name this tab's business.
    const w = window.open(
      business ? `/timer?business=${encodeURIComponent(business)}` : "/timer",
      "bosbooks-timer",
      "popup=yes,width=380,height=560,resizable=yes,scrollbars=yes",
    );
    if (!w) {
      toast("Your browser blocked the pop-out window. Allow pop-ups for this site.", "error");
      return;
    }
    // The pop-out shows the same timer (shared through storage); hide this one.
    setState((prev) => ({ ...prev, open: false }));
  };

  const handleLogTime = async () => {
    const tracked = state.elapsedSec + runningDelta(state);
    if (tracked <= 0) return;
    // FreshBooks' timer logs whole minutes (nearest minute, at least one).
    const duration = timerMinuteSeconds(tracked);
    const done = () =>
      updateLocal((prev) => ({
        ...prev,
        running: false,
        elapsedSec: 0,
        startedAtMs: null,
        note: "",
        billableByHand: false,
        resumeEntryId: null,
        resumeLabel: "",
        resumedAs: null,
      }));
    const project = (projects ?? []).find((p) => p.sourceId === state.projectSourceId);
    // The project's client wins: it may have moved to another client since the timer started (#682).
    const clientSourceId = (project ? projectClientId(project) : "") || state.clientSourceId;
    const retainer = state.billable ? retainerFor(clientSourceId, state.projectSourceId) : null;
    if (state.resumeEntryId) {
      // Only what was changed in the timer, so an edit made to the entry meanwhile is kept.
      // "" takes the client, project or service off.
      const shown: TimerPreset = {
        note: state.note,
        clientSourceId,
        projectSourceId: state.projectSourceId,
        serviceSourceId: state.serviceSourceId,
        billable: state.billable,
        ...(retainer ? { applyToRetainer: state.applyToRetainer } : {}),
      };
      const changed = Object.fromEntries(
        Object.entries(shown).filter(
          ([key, value]) => value !== state.resumedAs?.[key as keyof TimerPreset],
        ),
      );
      // A project belongs to one client: a new client never keeps a project set elsewhere meanwhile.
      if ("clientSourceId" in changed) changed.projectSourceId = state.projectSourceId;
      try {
        const { data } = await updateTimeEntry.mutateAsync({
          sourceId: state.resumeEntryId,
          body: { duration, ...changed },
        });
        // The saved entry's day: it may have been moved since the timer started.
        const started = data.localStartedAt || data.startedAt;
        const day = started ? formatDayLabel(started) : state.resumeLabel;
        toast(`Updated the entry on ${day} to ${formatHMS(duration)}`, "success");
        done();
      } catch (err) {
        // The entry itself is gone (a missing client or project has its own message): keep the time
        // and let Log Time save it as a new entry.
        if (err instanceof ApiError && err.status === 404 && err.message === "Not found") {
          updateLocal((prev) => ({ ...prev, resumeEntryId: null }));
          invalidateResource(qc, "timeEntries");
        } else toast(`Failed to log time: ${(err as Error).message}`, "error");
      }
      return;
    }
    const clientName = clientSourceId ? cMap.get(clientSourceId) : undefined;
    const service = (services ?? []).find((s) => s.sourceId === state.serviceSourceId);
    const serviceName = service?.title ?? "";
    const startedAt = localDateTime(timezone, new Date(Date.now() - tracked * 1000));

    try {
      await createTimeEntry.mutateAsync({
        title: state.note || serviceName || "Time entry",
        clientSourceId: clientSourceId || null,
        projectSourceId: state.projectSourceId || null,
        serviceSourceId: state.serviceSourceId || null,
        status: state.billable ? "unbilled" : "non-billable",
        duration,
        note: state.note,
        billable: state.billable,
        ...(retainer ? { applyToRetainer: state.applyToRetainer } : {}),
        isLogged: true,
        startedAt,
        issueDate: startedAt.slice(0, 10),
        rawJson: {
          duration,
          note: state.note,
          billable: state.billable,
          service_name: serviceName || undefined,
          client_name: clientName,
          local_started_at: startedAt,
          is_logged: true,
        },
      });
      toast(`Logged ${formatHMS(duration)} on ${formatDayLabel(startedAt)}`, "success");
      done();
    } catch (err) {
      toast(`Failed to log time: ${(err as Error).message}`, "error");
    }
  };

  if (!state.open && !popout) return null;

  if (state.minimized && !popout) {
    return (
      <button
        type="button"
        className="ui-floating-timer-pill"
        onClick={() => setState((prev) => ({ ...prev, minimized: false }))}
        title="Expand Timer"
      >
        <Clock size={15} style={{ color: state.running ? "#4ade80" : "#94a3b8" }} />
        <span style={{ fontVariantNumeric: "tabular-nums" }}>{formatHMS(liveSeconds)}</span>
      </button>
    );
  }

  return (
    <aside
      className={popout ? "ui-floating-timer ui-floating-timer-popout" : "ui-floating-timer"}
      aria-label="Time Tracking Timer"
    >
      <div
        style={{
          background: "var(--sidebar)",
          color: "#fff",
          padding: "10px 14px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <div
          style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, fontSize: 13.5 }}
        >
          <Clock size={16} />
          <span>Timer</span>
        </div>
        <div
          style={{
            display: popout ? "none" : "flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          <button
            type="button"
            style={{
              background: "transparent",
              border: 0,
              color: "#fff",
              cursor: "pointer",
              padding: 5,
            }}
            title="Pop out the timer into its own window"
            aria-label="Pop out timer"
            onClick={popOut}
          >
            <ExternalLink size={14} />
          </button>
          <button
            type="button"
            style={{
              background: "transparent",
              border: 0,
              color: "#fff",
              cursor: "pointer",
              padding: 5,
            }}
            title="Minimize"
            onClick={() => setState((prev) => ({ ...prev, minimized: true }))}
          >
            <Minimize2 size={14} />
          </button>
          <button
            type="button"
            style={{
              background: "transparent",
              border: 0,
              color: "#fff",
              cursor: "pointer",
              padding: 5,
            }}
            title="Close timer (tracked time is kept)"
            onClick={() => {
              setPending(null);
              updateLocal((prev) => ({ ...pauseState(prev), open: false }));
            }}
          >
            <X size={15} />
          </button>
        </div>
      </div>

      <div style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
        {/* Big Clock Readout + Controls */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            background: "var(--surface-subtle)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            padding: "10px 12px",
          }}
        >
          <div
            style={{
              fontSize: 26,
              fontWeight: 800,
              color: "var(--ui-navy)",
              fontVariantNumeric: "tabular-nums",
              letterSpacing: "-0.02em",
            }}
          >
            {formatHMS(liveSeconds)}
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="btn sm"
              onClick={resetTimer}
              title="Reset Timer"
              disabled={liveSeconds === 0 && !state.running}
            >
              <RotateCcw size={14} />
            </button>
            {startEndMode && state.running ? (
              // Start and End Time mode has no Pause: stopping logs the time from start to now.
              <button
                type="button"
                className="btn sm"
                onClick={handleLogTime}
                disabled={createTimeEntry.isPending || updateTimeEntry.isPending}
              >
                <Square size={13} /> Stop
              </button>
            ) : (
              <button
                type="button"
                className={`btn sm ${state.running ? "" : "primary"}`}
                onClick={toggleRun}
              >
                {state.running ? (
                  <>
                    <Pause size={14} /> Pause
                  </>
                ) : (
                  <>
                    <Play size={14} /> {state.elapsedSec > 0 ? "Resume" : "Start"}
                  </>
                )}
              </button>
            )}
          </div>
        </div>

        {pending ? (
          <div
            ref={pendingAlertRef}
            tabIndex={-1}
            className="notice warn"
            role="alert"
            style={{ padding: "10px 12px", fontSize: 13 }}
          >
            {/* No ticking clock in here: an alert is read out again each time its text changes. */}
            {state.running
              ? "The timer is still running, and that time isn't logged."
              : state.resumeEntryId
                ? `The timer is still resuming the entry on ${state.resumeLabel || "its day"}, and that time isn't logged.`
                : `The timer still has ${formatHMS(state.elapsedSec)} from earlier that isn't logged.`}{" "}
            Log it first, or discard it and start timing this entry.
            <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
              <button
                type="button"
                className="btn primary sm"
                onClick={handleLogTime}
                disabled={
                  createTimeEntry.isPending || updateTimeEntry.isPending || liveSeconds <= 0
                }
                title={liveSeconds <= 0 ? "Wait a second for time to record" : undefined}
              >
                Log it first
              </button>
              <button type="button" className="btn sm" onClick={resetTimer}>
                Discard it
              </button>
              <button type="button" className="btn ghost sm" onClick={cancelPending}>
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {state.resumeEntryId ? (
          <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
            Resuming the entry on {state.resumeLabel || "its day"}: logging updates it.
          </p>
        ) : state.resumeLabel ? (
          <div className="notice warn" role="alert" style={{ padding: "10px 12px", fontSize: 13 }}>
            The entry on {state.resumeLabel} is gone. Log Time saves this time as a new entry.
          </div>
        ) : null}

        {startEndMode && !state.resumeEntryId ? (
          <div className="field">
            <label htmlFor="timer-start-time">Start time</label>
            <input
              id="timer-start-time"
              type="time"
              className="input"
              value={state.startedAtMs ? clockOf(state.startedAtMs) : ""}
              onChange={(e) => setStartClock(e.target.value)}
            />
          </div>
        ) : null}

        {/* Client / Project Picker */}
        <div className="field">
          <label>Client</label>
          <ClientPicker
            ariaLabel="Client"
            value={state.clientSourceId}
            placeholder="Select a client…"
            options={[{ value: "", label: "No client" }]}
            createLabel="New Client"
            onCreate={() => {
              setCreating("client");
              setNewName("");
            }}
            onChange={(v) => {
              updateLocal((prev) => {
                const keepProject = (projects ?? []).some(
                  (p) => p.sourceId === prev.projectSourceId && (!v || projectClientId(p) === v),
                );
                const projectSourceId = keepProject ? prev.projectSourceId : "";
                return {
                  ...prev,
                  clientSourceId: v,
                  projectSourceId,
                  billable: prev.billableByHand
                    ? prev.billable
                    : defaultBillable(v, projectSourceId, prev.serviceSourceId),
                };
              });
            }}
          />
        </div>

        {creating ? (
          <div className="field">
            <label htmlFor="timer-new-name">
              New {creating} {creating === "client" ? "(company or name)" : "name"}
            </label>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                id="timer-new-name"
                className="input"
                autoFocus
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void createInline();
                  if (e.key === "Escape") setCreating(null);
                }}
              />
              <button
                type="button"
                className="btn primary sm"
                onClick={() => void createInline()}
                disabled={
                  !newName.trim() ||
                  createClient.isPending ||
                  createProject.isPending ||
                  createService.isPending
                }
              >
                Add
              </button>
              <button type="button" className="btn sm" onClick={() => setCreating(null)}>
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        <div
          style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: 8 }}
        >
          <div className="field">
            <label htmlFor="timer-project">Project</label>
            <select
              id="timer-project"
              className="select"
              value={state.projectSourceId}
              onChange={(e) => {
                const pid = e.target.value;
                if (pid === NEW) {
                  setCreating("project");
                  setNewName("");
                  return;
                }
                // Choosing a project fills in its client.
                const project = (projects ?? []).find((p) => p.sourceId === pid);
                const cid = project ? projectClientId(project) : "";
                updateLocal((prev) => ({
                  ...prev,
                  projectSourceId: pid,
                  clientSourceId: cid || prev.clientSourceId,
                  billable: prev.billableByHand
                    ? prev.billable
                    : defaultBillable(cid || prev.clientSourceId, pid, prev.serviceSourceId),
                }));
              }}
            >
              <option value="">Internal / None</option>
              {visibleProjects.map((p) => (
                <option key={p.sourceId} value={p.sourceId}>
                  {p.title || p.sourceId}
                </option>
              ))}
              <option value={NEW}>+ New Project</option>
            </select>
          </div>

          <div className="field">
            <label htmlFor="timer-service">Service</label>
            <select
              id="timer-service"
              className="select"
              value={state.serviceSourceId}
              onChange={(e) => {
                const sid = e.target.value;
                if (sid === NEW) {
                  setCreating("service");
                  setNewName("");
                  return;
                }
                updateLocal((prev) => ({
                  ...prev,
                  serviceSourceId: sid,
                  billable: prev.billableByHand
                    ? prev.billable
                    : defaultBillable(prev.clientSourceId, prev.projectSourceId, sid),
                }));
              }}
            >
              <option value="">{noServiceLabel(servicesQuery)}</option>
              {(services ?? []).map((s) => (
                <option key={s.sourceId} value={s.sourceId}>
                  {s.title ?? s.sourceId}
                </option>
              ))}
              <option value={NEW}>+ New Service</option>
            </select>
          </div>
        </div>

        <div className="field">
          <label htmlFor="timer-note">Note</label>
          <NoteField
            id="timer-note"
            placeholder="What are you working on?"
            value={state.note}
            onChange={(e) =>
              updateLocal((prev) => ({ ...prev, note: e.target.value }), {
                debounceMs: NOTE_SYNC_DEBOUNCE_MS,
              })
            }
          />
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            marginTop: 2,
          }}
        >
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: 13,
              cursor: "pointer",
            }}
          >
            <input
              type="checkbox"
              className="ui-checkbox"
              checked={state.billable}
              onChange={(e) =>
                updateLocal((prev) => ({
                  ...prev,
                  billable: e.target.checked,
                  billableByHand: true,
                }))
              }
            />
            <span>Billable</span>
          </label>
          {state.billable && retainerFor(state.clientSourceId, state.projectSourceId) ? (
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                fontSize: 13,
                cursor: "pointer",
              }}
              title="Draws down the client's retainer hours instead of billing this time hourly"
            >
              <input
                type="checkbox"
                className="ui-checkbox"
                checked={state.applyToRetainer}
                onChange={(e) =>
                  updateLocal((prev) => ({ ...prev, applyToRetainer: e.target.checked }))
                }
              />
              <span>Apply to retainer</span>
            </label>
          ) : null}

          <button
            type="button"
            className="btn primary sm"
            onClick={handleLogTime}
            disabled={createTimeEntry.isPending || updateTimeEntry.isPending || liveSeconds <= 0}
            title={liveSeconds <= 0 ? "Start the timer to track time" : undefined}
          >
            <Check size={14} /> Log Time
          </button>
        </div>
      </div>
    </aside>
  );
}

/** The timer's pop-out window (/timer): the same timer, shared with the app's tabs via storage. */
export function TimerPopoutPage() {
  const allowed = useSession().state?.permissions.modules.timeTracking === true;
  if (!allowed)
    return (
      <p className="muted" style={{ padding: 20 }}>
        Your role doesn't include Time Tracking.
      </p>
    );
  return <FloatingTimer popout />;
}
