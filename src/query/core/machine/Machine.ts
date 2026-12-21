import { QueryEntryStateError } from "../errors";
import { createPatches } from "../patcher";

import { isDataState, processAllPatches, processPatches, replayPatches, withDataState } from "./machine-helpers";

import type { TDataState, TDataStatus, TReplayOutcome } from "./machine-helpers";
import type {
  IPatchHandle,
  TInFlight,
  TPatchEntry,
  TPatchState,
  TQueryEntryErrorState,
  TQueryEntryInvalidateErrorState,
  TQueryEntryInvalidatingState,
  TQueryEntryPendingState,
  TQueryEntryState,
  TQueryEntrySuccessState,
} from "@/query/types";

export type TStartableState<TArgs, TData>
  = TQueryEntryPendingState<TArgs> | TQueryEntryInvalidatingState<TArgs, TData>;

type TReceivableState<TArgs, TData> = TStartableState<TArgs, TData> | TQueryEntrySuccessState<TArgs, TData>;
type TRetryableState<TArgs, TData> = TQueryEntryErrorState<TArgs> | TQueryEntryInvalidateErrorState<TArgs, TData>;
type TInvalidatableState<TArgs, TData> = TRetryableState<TArgs, TData> | TQueryEntrySuccessState<TArgs, TData>;

export type TRunningState<TArgs, TData> = TReceivableState<TArgs, TData> & { inFlight: TInFlight };

// Replace the run without losing the payload variant or intersecting two incompatible runs.
type TWithFlight<TState, TFlight> = { [K in keyof TState]: K extends "inFlight" ? TFlight : TState[K] };

// A caller may have narrowed a field (e.g. patchState to null) before a transition replaces it.
type TWithPayload<TState, TChanges> = {
  [K in keyof TState]: K extends "payload" ? Omit<TState[K], keyof TChanges> & TChanges : TState[K];
};

type TPatched<TState extends TDataState<unknown, unknown>> = TWithPayload<TState, {
  patchState: TPatchState<TState["payload"]["data"]> | null;
}>;

function withStale<TState extends TQueryEntryState<unknown, unknown>, TStale extends boolean>(
  state: TState,
  isStale: TStale,
): TWithPayload<TState, { isStale: TStale }> {
  return { ...state, payload: { ...state.payload, isStale } } as TWithPayload<TState, { isStale: TStale }>;
}

function invalidate<TArgs>(state: TQueryEntryErrorState<TArgs>): TQueryEntryPendingState<TArgs>;
function invalidate<TArgs, TData>(
  state: TQueryEntrySuccessState<TArgs, TData> | TQueryEntryInvalidateErrorState<TArgs, TData>,
): TQueryEntryInvalidatingState<TArgs, TData>;
function invalidate<TArgs, TData>(state: TInvalidatableState<TArgs, TData>): TStartableState<TArgs, TData>;
function invalidate<TArgs, TData>(state: TInvalidatableState<TArgs, TData>): TStartableState<TArgs, TData> {
  const { payload, inFlight } = state;
  return payload.status === "error"
    ? { payload: { ...payload, status: "pending", error: null, isStale: false }, inFlight: null }
    : { payload: { ...payload, status: "invalidating", error: null, isStale: false }, inFlight };
}

/** A retry carries the previous failure until the run settles. */
function retry<TArgs>(state: TQueryEntryErrorState<TArgs>): TQueryEntryPendingState<TArgs>;
function retry<TArgs, TData>(
  state: TQueryEntryInvalidateErrorState<TArgs, TData>,
): TQueryEntryInvalidatingState<TArgs, TData>;
function retry<TArgs, TData>(state: TRetryableState<TArgs, TData>): TStartableState<TArgs, TData>;
function retry<TArgs, TData>({ payload }: TRetryableState<TArgs, TData>): TStartableState<TArgs, TData> {
  return payload.status === "error"
    ? { payload: { ...payload, status: "pending", isStale: false }, inFlight: null }
    : { payload: { ...payload, status: "invalidating", isStale: false }, inFlight: null };
}

function fail<TArgs>(state: TQueryEntryPendingState<TArgs>, error: unknown): TQueryEntryErrorState<TArgs>;
function fail<TArgs, TData>(
  state: TQueryEntrySuccessState<TArgs, TData> | TQueryEntryInvalidatingState<TArgs, TData>,
  error: unknown,
): TQueryEntryInvalidateErrorState<TArgs, TData>;
function fail<TArgs, TData>(state: TRunningState<TArgs, TData>, error: unknown): TRetryableState<TArgs, TData>;
function fail<TArgs, TData>(state: TReceivableState<TArgs, TData>, error: unknown): TRetryableState<TArgs, TData>;
function fail<TArgs, TData>(state: TReceivableState<TArgs, TData>, error: unknown): TRetryableState<TArgs, TData> {
  const { payload } = state;
  return payload.status === "pending"
    ? { payload: { ...payload, status: "error", error }, inFlight: null }
    : { payload: { ...payload, status: "invalidate-error", error }, inFlight: null };
}

/** Only the transition that discarded a replay reports a violation. */
type TOutcome<TState extends { payload: { args: unknown; data: unknown } }>
  = | { state: TState; violated: false }
    | { state: TQueryEntryInvalidatingState<TState["payload"]["args"], TState["payload"]["data"]>; violated: true };

function outcome<TArgs, TData, TStatus extends TDataStatus>(result: TReplayOutcome<TArgs, TData, TStatus>) {
  return result.ok
    ? { state: result.state, violated: false as const }
    : { state: result.state, violated: true as const };
}

type TReceived<TArgs, TData> = TOutcome<TQueryEntrySuccessState<TArgs, TData>>;

function receive<TArgs, TData>(
  state: TQueryEntryPendingState<TArgs>,
  data: TData,
): { state: TQueryEntrySuccessState<TArgs, TData>; violated: false };
function receive<TArgs, TData>(state: TRunningState<TArgs, TData>, data: TData): TReceived<TArgs, TData>;
function receive<TArgs, TData>(state: TReceivableState<TArgs, TData>, data: TData): TReceived<TArgs, TData>;
function receive<TArgs, TData>(state: TReceivableState<TArgs, TData>, data: TData): TReceived<TArgs, TData> {
  const { payload, inFlight } = state;
  const updatedAt = Date.now();
  if (isDataState(state) && state.payload.patchState) {
    return outcome(replayPatches(state, "success", data, state.payload.patchState.patches, updatedAt));
  }

  const next: TQueryEntrySuccessState<TArgs, TData> = {
    payload: { ...payload, status: "success", data, error: null, updatedAt, patchState: null },
    inFlight: inFlight?.isStream ? inFlight : null,
  };
  return { state: next, violated: false };
}

function finish<TState extends TDataState<unknown, unknown>>(
  state: TState,
  method: "finishPatch" | "finishAllPatches",
): TOutcome<TPatched<TState>> {
  const { patchState } = state.payload;
  if (!patchState) throw new QueryEntryStateError(method, "no active patchState");
  const process = method === "finishPatch" ? processPatches : processAllPatches;
  // A successful settle rebuilds the same status and preserves the run.
  return outcome(process(state, patchState)) as TOutcome<TPatched<TState>>;
}

export const Machine = {
  hasData: isDataState,

  isRunning<TArgs, TData>(state: TQueryEntryState<TArgs, TData>): state is TRunningState<TArgs, TData> {
    return state.inFlight !== null;
  },

  canRetry<TArgs, TData>(state: TQueryEntryState<TArgs, TData>): state is TRetryableState<TArgs, TData> {
    return state.payload.status === "error" || state.payload.status === "invalidate-error";
  },

  canStart<TArgs, TData>(state: TQueryEntryState<TArgs, TData>): state is TStartableState<TArgs, TData> {
    return state.payload.status === "pending" || state.payload.status === "invalidating";
  },

  markStale<TState extends TQueryEntryState<unknown, unknown>>(state: TState) {
    return withStale(state, true);
  },

  unmarkStale<TState extends TQueryEntryState<unknown, unknown>>(state: TState) {
    return withStale(state, false);
  },

  abort<TState extends TRunningState<unknown, unknown>>(state: TState): TWithFlight<TState, null> {
    return { ...state, inFlight: null };
  },

  closeStream<TState extends TRunningState<unknown, unknown>>(
    state: TState,
  ): TWithFlight<TWithPayload<TState, { isStale: boolean }>, null> {
    const { payload } = state;
    const isStale = payload.isStale || payload.status === "pending" || payload.status === "invalidating";
    return { ...state, payload: { ...payload, isStale }, inFlight: null };
  },

  invalidate,
  retry,

  start<TState extends TStartableState<unknown, unknown>, TFlight extends TInFlight>(
    state: TState,
    inFlight: TFlight,
  ): TWithFlight<TState, TFlight> {
    return { ...state, inFlight } as TWithFlight<TState, TFlight>;
  },

  fail,
  receive,

  createPatch<TState extends TDataState<unknown, unknown>>(
    state: TState,
    patchFn: (data: TState["payload"]["data"]) => void,
    onSettle?: () => void,
  ): { state: TPatched<TState>; handle: IPatchHandle } {
    const { data, patchState } = state.payload;
    const [nextData, forward, inverse] = createPatches(data, patchFn);
    const entry: TPatchEntry = { forward, inverse, status: "pending", recipe: patchFn };
    const next = withDataState(state, nextData, {
      originalData: patchState?.originalData ?? data,
      patches: [...(patchState?.patches ?? []), entry],
      isConsistencyViolation: patchState?.isConsistencyViolation ?? false,
    });

    function settle(status: "committed" | "aborted") {
      if (entry.status !== "pending") return;
      entry.status = status;
      onSettle?.();
    }

    return {
      // withDataState preserves the status and the current run.
      state: next as TPatched<TState>,
      handle: { commit: () => settle("committed"), abort: () => settle("aborted") },
    };
  },

  finishPatch<TState extends TDataState<unknown, unknown>>(state: TState) {
    return finish(state, "finishPatch");
  },

  finishAllPatches<TState extends TDataState<unknown, unknown>>(state: TState) {
    return finish(state, "finishAllPatches");
  },
};
