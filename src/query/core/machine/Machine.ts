import { createPatches, processPatchState, replayPatchEntries } from "../patcher";

import type { TErrorRecord, TIdleRecord, TPendingRecord, TQueryInitialState, TQueryRecord } from "../cache/types";
import type { TPatchResult } from "../patcher";
import type { TPatchEntry, TPatchState } from "@/query/types";

/*
 *
 * Pure transitions of the internal query record.
 *
 */

export type TRunningRecord<TData> = Extract<TQueryRecord<TData>, { inFlight: Promise<TData> }>;
export type TDataRecord<TData> = Extract<TQueryRecord<TData>, { hasData: true }>;
export type TPatchedRecord<TData> = TDataRecord<TData> & { patchState: TPatchState<TData> };

export type TFlight<TData> = Pick<TRunningRecord<TData>, "inFlight" | "abortController" | "isStream">;

/** `violated`: the pending patches did not fit and were dropped, a server answer has to correct the data. */
export interface TOutcome<TData> {
  record: TQueryRecord<TData>;
  violated: boolean;
}

const NO_FLIGHT = { inFlight: null, abortController: null, isStream: false } as const;
const NO_DATA = { hasData: false, data: null, updatedAt: null, patchState: null } as const;
const NO_ERROR = { hasError: false, error: null } as const;

/**
 * Give up on the pending patches: drop them, flag the patch state and wait for
 * the load that corrects the data.
 *
 * The data they produced stays shown, and becomes the base (`originalData`)
 * until that load lands: with an empty stack, `data` must equal the base, or
 * the next patch settle — a dropped patch's own handle, or a patch made
 * afterwards — would recompute `data` from the old base and roll back changes
 * nobody undid. So `originalData` is no confirmed data any more: the flag
 * stays raised through later patches and settles until a server answer lands.
 *
 * `updatedAt` stays the timestamp of the last real settle, so no reader can
 * mistake the optimistic data for a fresh server answer.
 */
function violate<TData>(record: TDataRecord<TData>): TPendingRecord<TData> {
  const patchState = { originalData: record.data, patches: [], isConsistencyViolation: true };
  const failure = record.isPending ? {} : NO_ERROR;
  return record.inFlight
    ? { ...record, ...failure, isPending: true, patchState }
    : { ...record, ...failure, isPending: true, isStale: true, patchState };
}

/**
 * The record a patch settle leaves. After a consistency violation the data is
 * no server answer until one lands, so the flag — and with it the patch state,
 * however empty its stack — outlives every settle: only `receive` clears it.
 */
function foldPatches<TData>(record: TPatchedRecord<TData>, result: TPatchResult<TData>): TOutcome<TData> {
  if (!result.ok) return { record: violate(record), violated: true };

  const { data, patchState } = result;
  return {
    record: {
      ...record,
      data,
      patchState: record.patchState.isConsistencyViolation
        ? {
          originalData: patchState ? patchState.originalData : data,
          patches: patchState?.patches ?? [],
          isConsistencyViolation: true,
        }
        : patchState,
    },
    violated: false,
  };
}

export const Machine = {
  create<TData>(initial?: TQueryInitialState<unknown, TData>): TQueryRecord<TData> {
    if (!initial) return { isPending: false, isStale: false, ...NO_DATA, ...NO_ERROR, ...NO_FLIGHT };
    if (initial.status === "pending") return { isPending: true, isStale: true, ...NO_DATA, ...NO_ERROR, ...NO_FLIGHT };

    const { data, isStale, updatedAt = Date.now() } = initial;
    return { isPending: false, isStale, hasData: true, data, updatedAt, patchState: null, ...NO_ERROR, ...NO_FLIGHT };
  },

  isIdle<TData>(record: TQueryRecord<TData>): record is TIdleRecord {
    return !record.isPending && !record.hasData && !record.hasError;
  },

  isRunning<TData>(record: TQueryRecord<TData>): record is TRunningRecord<TData> {
    return record.inFlight !== null;
  },

  hasData<TData>(record: TQueryRecord<TData>): record is TDataRecord<TData> {
    return record.hasData;
  },

  hasPatches<TData>(record: TQueryRecord<TData>): record is TPatchedRecord<TData> {
    return record.patchState !== null;
  },

  canRetry<TData>(record: TQueryRecord<TData>): record is TErrorRecord<TData> {
    return !record.isPending && record.hasError;
  },

  /** Owe a load: after the current run, or on the next activation. */
  markStale<TData>(record: TQueryRecord<TData>): Exclude<TQueryRecord<TData>, TIdleRecord> {
    return Machine.isIdle(record)
      ? { ...record, isPending: true, isStale: true }
      : { ...record, isStale: true };
  },

  start<TData>(record: TIdleRecord, flight: TFlight<TData>): TPendingRecord<TData> {
    return { ...record, ...flight, isPending: true };
  },

  /** The producer returned a stream: the run stays open after an answer. */
  openStream<TData>(record: TRunningRecord<TData>): TRunningRecord<TData> {
    return { ...record, isStream: true };
  },

  /** Load a fresh result, replacing the current run. A retry still waiting keeps the failure it retries. */
  invalidate<TData>(record: TQueryRecord<TData>, flight: TFlight<TData>): TPendingRecord<TData> {
    return record.isPending
      ? { ...record, ...flight, isStale: false }
      : { ...record, ...NO_ERROR, ...flight, isPending: true, isStale: false };
  },

  /** Load again, carrying the failure until the run settles. */
  retry<TData>(record: TErrorRecord<TData>, flight: TFlight<TData>): TPendingRecord<TData> {
    return { ...record, ...flight, isPending: true, isStale: false };
  },

  /** Drop the run: the load it was making is still owed. */
  cancel<TData>(record: TRunningRecord<TData>): TQueryRecord<TData> {
    return { ...record, ...NO_FLIGHT, isStale: true };
  },

  /** The stream completed. Still waiting for its data means that a load is owed. */
  closeStream<TData>(record: TRunningRecord<TData>): TQueryRecord<TData> {
    return record.isPending
      ? { ...record, ...NO_FLIGHT, isStale: true }
      : { ...record, ...NO_FLIGHT };
  },

  fail<TData>(record: TRunningRecord<TData>, error: unknown): TErrorRecord<TData> {
    return { ...record, ...NO_FLIGHT, isPending: false, hasError: true, error };
  },

  /**
   * Accept a server answer. It supersedes every settled patch — a committed one
   * is already in it, an aborted one never happened — so only the pending ones
   * are replayed. If they do not fit, the answer is unusable: a one-shot run is
   * spent and a new load is owed, a stream corrects the data with its next emission.
   */
  receive<TData>(record: TRunningRecord<TData>, answer: TData): TOutcome<TData> {
    const accept = (data: TData, patchState: TPatchState<TData> | null): TOutcome<TData> => {
      const next = { ...NO_ERROR, isPending: false, isStale: record.isStale, hasData: true, data, patchState } as const;
      const updatedAt = Date.now();
      return {
        record: record.isStream
          ? { ...next, updatedAt, inFlight: record.inFlight, abortController: record.abortController, isStream: true }
          : { ...next, updatedAt, ...NO_FLIGHT },
        violated: false,
      };
    };

    if (!Machine.hasPatches(record)) return accept(answer, null);

    const pending = record.patchState.patches.filter((patch) => patch.status === "pending");
    const result = replayPatchEntries(answer, pending);
    if (result.ok) return accept(result.data, result.patchState);

    const waiting = violate(record);
    return {
      record: record.isStream ? waiting : { ...waiting, ...NO_FLIGHT, isStale: true },
      violated: true,
    };
  },

  createPatch<TData>(
    record: TDataRecord<TData>,
    recipe: (data: TData) => void,
  ): { record: TPatchedRecord<TData>; id: symbol } {
    const { patchState } = record;
    const [data, forward, inverse] = createPatches(record.data, recipe);
    const id = Symbol("patch");
    const entry: TPatchEntry = { id, forward, inverse, status: "pending", recipe };

    return {
      record: {
        ...record,
        data,
        patchState: {
          originalData: patchState ? patchState.originalData : record.data,
          patches: [...(patchState?.patches ?? []), entry],
          isConsistencyViolation: patchState?.isConsistencyViolation ?? false,
        },
      },
      id,
    };
  },

  /** `null`: the patch is no longer pending — already settled, or dropped by a violation. */
  settlePatch<TData>(
    record: TQueryRecord<TData>,
    id: symbol,
    status: "committed" | "aborted",
  ): TOutcome<TData> | null {
    if (!Machine.hasPatches(record)) return null;
    const { patches } = record.patchState;
    if (!patches.some((patch) => patch.id === id && patch.status === "pending")) return null;

    const patchState = {
      ...record.patchState,
      patches: patches.map((patch) => patch.id === id ? { ...patch, status } : patch),
    };
    return foldPatches(record, processPatchState(patchState));
  },
};
