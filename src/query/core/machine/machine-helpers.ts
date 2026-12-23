import type {
  TErrorSlot,
  TQueryEntryInvalidateErrorState,
  TQueryEntryInvalidatingState,
  TQueryEntryState,
  TQueryEntrySuccessState,
} from "@/query/types";

/*
 *
 * Helpers over the public entry state. Transitions of the internal record live in Machine.
 *
 */

// States that carry data and support patching
export type TDataState<TArgs, TData>
  = | TQueryEntrySuccessState<TArgs, TData>
    | TQueryEntryInvalidatingState<TArgs, TData>
    | TQueryEntryInvalidateErrorState<TArgs, TData>;

export function isDataState<TArgs, TData>(state: TQueryEntryState<TArgs, TData>): state is TDataState<TArgs, TData> {
  const { status } = state;
  return status === "success" || status === "invalidating" || status === "invalidate-error";
}

/**
 * The error slot of a derived (clutch / entry) state built from an entry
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

/**
 * The data an entry vouches for: the server's answer with its committed
 * patches folded in, without the pending ones — what a snapshot persists.
 * `null` when there is none: no data yet, or a consistency violation made the
 * data shown something other than a server answer until the next one lands.
 */
export function confirmedData<TArgs, TData>(state: TQueryEntryState<TArgs, TData>): { data: TData } | null {
  if (!isDataState(state)) return null;
  const { data, patchState } = state;
  if (!patchState) return { data };
  if (patchState.isConsistencyViolation) return null;
  return { data: patchState.originalData };
}
