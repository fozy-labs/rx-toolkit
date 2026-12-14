import { isObservable } from "rxjs";

import { processAllSettledPatches, processPatchState, replayPatchEntries } from "../patcher";

import type { TPatchResult } from "../patcher";
import type { TErrorSlot, TPatchEntry, TPatchState, TQueryEntryInvalidateErrorState, TQueryEntryInvalidatingState, TQueryEntryPendingState, TQueryEntryState, TQueryEntrySuccessState } from "@/query/types";
import type { Observable } from "rxjs";

export function inFlightMeta<TData>(abortController: AbortController, inFlight: Promise<TData> | Observable<TData>) {
  return isObservable(inFlight)
    ? { inFlightType: "stream" as const, inFlight, abortController }
    : { inFlightType: "req" as const, inFlight, abortController };
}

// ==================== Initial states ====================

export function pendingEntryPayload<TArgs, TData>(args: TArgs): TQueryEntryPendingState<TArgs, TData>["payload"] {
  return {
    status: "pending",
    args,
    data: null,
    error: null,
    updatedAt: null,
    isStale: false,
  };
}

/**
 * The state a cache entry hydrated from a snapshot starts in: its data, as a
 * settled `success`.
 */
export function snapshotEntryState<TArgs, TData>(snapshot: {
  args: TArgs;
  data: TData;
  updatedAt: number;
}): TQueryEntrySuccessState<TArgs, TData> {
  return {
    payload: { ...snapshot, status: "success", error: null, patchState: null, isStale: false },
    inFlightMeta: null,
  };
}

// ==================== State predicates ====================

// States that carry data and support patching
export type TDataState<TArgs, TData>
  = | TQueryEntrySuccessState<TArgs, TData>
    | TQueryEntryInvalidatingState<TArgs, TData>
    | TQueryEntryInvalidateErrorState<TArgs, TData>;

/** The statuses a data-bearing entry state can have. */
export type TDataStatus = TDataState<unknown, unknown>["payload"]["status"];

/** The single data-bearing state of a given status. */
export type TDataStateOf<TArgs, TData, TStatus extends TDataStatus> = Extract<
  TDataState<TArgs, TData>,
  { payload: { status: TStatus } }
>;

export function isDataState<TArgs, TData>(state: TQueryEntryState<TArgs, TData>): state is TDataState<TArgs, TData> {
  const { status } = state.payload;
  return status === "success" || status === "invalidating" || status === "invalidate-error";
}

/**
 * The error slot of a derived (clutch / entry) state built from a machine
 * state's `error`. In an in-flight state a non-null `error` is the failure the
 * run retries, and it survives into the next load — so `isPending && hasError`
 * is a retry in flight.
 *
 * The cast is sound per the mapError contract: the machine only ever holds
 * errors already normalized to `TError` at the queryFn boundary.
 */
export function errorSlotOf<TError>(error: unknown): TErrorSlot<TError> {
  return error !== null ? { hasError: true, error: error as TError } : { hasError: false, error: null };
}

export function buildDataState<TArgs, TData>(
  status: TDataStatus,
  base: TQueryEntryState<TArgs, TData>,
  data: TData,
  patchState: TPatchState<TData> | null,
  updatedAt?: number,
): TDataState<TArgs, TData> {
  const { payload, inFlightMeta } = base;
  const fields = {
    args: payload.args,
    data,
    patchState,
    updatedAt: updatedAt ?? payload.updatedAt ?? Date.now(),
    isStale: payload.isStale,
  };

  switch (status) {
    case "success": {
      return {
        payload: { ...fields, status, error: null },
        inFlightMeta: inFlightMeta?.inFlightType === "stream" ? inFlightMeta : null,
      };
    }
    case "invalidating": {
      // Patch operations rebuild the state in place: a retry in flight is
      // `error !== null`, so rebuilding an invalidating state on top of an
      // invalidating one must not lose the retried failure.
      return {
        payload: { ...fields, status, error: payload.status === "invalidating" ? payload.error : null },
        inFlightMeta,
      };
    }
    case "invalidate-error": {
      if (!isDataState(base)) {
        throw new Error("Cannot build invalidate-error from non-data state");
      }
      return { payload: { ...fields, status, error: payload.error }, inFlightMeta: null };
    }
  }
}

export function withDataState<TArgs, TData>(
  currentState: TQueryEntryState<TArgs, TData>,
  data: TData,
  patchState: TPatchState<TData> | null,
): TDataState<TArgs, TData> {
  if (!isDataState(currentState)) {
    throw new Error("withDataState called on non-data state");
  }
  return buildDataState(currentState.payload.status, currentState, data, patchState);
}

/**
 * Give up on the pending patches: drop them, flag the patch state and land in
 * `invalidating`, so the owner re-queries.
 *
 * The data they produced stays shown, and becomes the base (`originalData`)
 * until the re-query lands: with an empty stack, `data` must equal the base,
 * or the next patch settle — a dropped patch's own handle, or a patch made
 * afterwards — would recompute `data` from the old base and roll back changes
 * nobody undid. So `originalData` is no confirmed data any more: the flag
 * stays raised through later patches and settles until a server answer
 * lands, and {@link confirmedData} has none to give meanwhile.
 *
 * The status is `invalidating` whatever it was: the data shown is no longer a
 * server answer the entry vouches for — a `success` (a stream emission, a
 * patch settle) must not keep claiming it is — and the entry now waits for
 * the load that corrects it. `updatedAt` stays the timestamp of the last real
 * settle, so no reader can mistake the optimistic data it still shows for a
 * fresh server answer.
 */
export function consistencyViolation<TArgs, TData>(
  currentState: TDataState<TArgs, TData>,
): TQueryEntryInvalidatingState<TArgs, TData> {
  const { payload, inFlightMeta } = currentState;
  return {
    payload: {
      ...payload,
      status: "invalidating",
      error: payload.status === "invalidating" ? payload.error : null,
      patchState: { originalData: payload.data, patches: [], isConsistencyViolation: true },
    },
    inFlightMeta,
  };
}

/**
 * Outcome of replaying optimistic patches over freshly received data.
 *
 * `ok` — they applied, and the transition settles in `targetStatus`.
 * Otherwise the run is discarded: `state` is the caller's own state gone
 * `invalidating`, with the patches dropped and
 * {@link TPatchState.isConsistencyViolation} raised, and it is up to the caller
 * to start another run.
 */
export type TReplayOutcome<TArgs, TData, TStatus extends TDataStatus>
  = | { ok: true; state: TDataStateOf<TArgs, TData, TStatus> }
    | { ok: false; state: TQueryEntryInvalidatingState<TArgs, TData> };

/**
 * Replay the pending patches over `baseData` — fresh server data — landing in
 * `targetStatus` if they apply.
 *
 * Only the pending ones: the server is the source of truth, and its data
 * supersedes every settled patch — a committed one is already in it, an
 * aborted one never happened. A committed patch still in the stack (behind a
 * pending one) is dropped here, just as a lone one, folded into the base on
 * settle, is replaced with it; replaying it would apply the change twice.
 *
 * The pending ones may not apply: a patch can address a path the server data no longer has. The
 * server answer is then unusable — it would have to be presented either with
 * patches that do not fit it or without patches the caller believes are
 * applied — so the run is thrown away rather than settled. See
 * {@link consistencyViolation} for what the entry looks like meanwhile.
 */
export function replayPatches<TArgs, TData, TStatus extends TDataStatus>(
  currentState: TDataState<TArgs, TData>,
  targetStatus: TStatus,
  baseData: TData,
  patches: TPatchEntry[],
  updatedAt?: number,
): TReplayOutcome<TArgs, TData, TStatus> {
  const result = replayPatchEntries(
    baseData,
    patches.filter((patch) => patch.status === "pending"),
  );

  if (!result.ok) {
    const state = consistencyViolation(currentState);
    if (state.inFlightMeta?.inFlightType === "req") {
      state.inFlightMeta = null;
      state.payload.isStale = true;
    }
    return { ok: false, state };
  }

  // `buildDataState` constructs exactly `targetStatus`; its union return type
  // cannot express that dependency on its own argument.
  const state = buildDataState(targetStatus, currentState, result.data, result.patchState, updatedAt);
  return { ok: true, state: state as TDataStateOf<TArgs, TData, TStatus> };
}

/**
 * Outcome of a patch settle: `ok` keeps the status, otherwise the stack could
 * not be replayed and the state is a fresh {@link consistencyViolation}.
 */
export type TSettleOutcome<TArgs, TData> = TReplayOutcome<TArgs, TData, TDataStatus>;

/**
 * The state a patch settle leaves. After a consistency violation the data is
 * no server answer until one lands, so the flag — and with it the patch
 * state, however empty its stack — outlives every settle: only a server
 * answer (`replayPatches`) clears it.
 */
function settled<TArgs, TData>(
  currentState: TDataState<TArgs, TData>,
  result: TPatchResult<TData>,
): TSettleOutcome<TArgs, TData> {
  if (!result.ok) return { ok: false, state: consistencyViolation(currentState) };

  const patchState: TPatchState<TData> | null = currentState.payload.patchState?.isConsistencyViolation
    ? {
      originalData: result.patchState?.originalData ?? result.data,
      patches: result.patchState?.patches ?? [],
      isConsistencyViolation: true,
    }
    : result.patchState;
  return { ok: true, state: withDataState(currentState, result.data, patchState) };
}

export function processPatches<TArgs, TData>(
  currentState: TDataState<TArgs, TData>,
  patchState: TPatchState<TData>,
): TSettleOutcome<TArgs, TData> {
  return settled(currentState, processPatchState(patchState));
}

export function processAllPatches<TArgs, TData>(
  currentState: TDataState<TArgs, TData>,
  patchState: TPatchState<TData>,
): TSettleOutcome<TArgs, TData> {
  return settled(currentState, processAllSettledPatches(patchState));
}

/**
 * The data an entry vouches for: the server's answer with its committed
 * patches folded in, without the pending ones — what a snapshot persists.
 * `null` when there is none: no data yet, or a consistency violation made the
 * data shown something other than a server answer until the next one lands.
 */
export function confirmedData<TArgs, TData>(state: TQueryEntryState<TArgs, TData>): { data: TData } | null {
  if (!isDataState(state)) return null;
  const patchState = state.payload.patchState;
  if (!patchState) return { data: state.payload.data };
  if (patchState.isConsistencyViolation) return null;
  return { data: patchState.originalData };
}
