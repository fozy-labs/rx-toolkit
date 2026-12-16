import { isDataState } from "../machine/machine-helpers";

import type { TQueryEntryState } from "@/query/types";

type TState = TQueryEntryState<unknown, unknown>;

export const Predicate = {
  isDataState,

  isSuccess: ({ payload }: TState) => payload.status === "success",

  /** The initial load has ended, even if a refresh is in progress. */
  isLoaded: ({ payload }: TState) => payload.status !== "pending",

  /** An open stream settles on its first accepted emission. */
  isSettled: ({ payload }: TState) => payload.status !== "pending" && payload.status !== "invalidating",

  /** Skip both data and errors from a run marked for a trailing refresh. */
  isRevalidated: (state: TState): boolean => !state.payload.isStale && Predicate.isSettled(state),

  isNotRunning: ({ inFlight }: TState) => inFlight === null,
};
