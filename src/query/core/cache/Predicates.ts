import { isDataState } from "../machine/machine-helpers";

import type { TQueryEntryState } from "@/query/types";

type TState = TQueryEntryState<unknown, unknown>;

export const Predicate = {
  isDataState,

  isSuccess: ({ status }: TState) => status === "success",

  /** The initial load has ended, even if a refresh is in progress. */
  isLoaded: ({ status }: TState) => status !== "pending",

  /** An open stream settles on its first accepted emission. */
  isSettled: ({ status }: TState) => status !== "pending" && status !== "invalidating",

  /** Skip both data and errors from a run marked for a trailing refresh. */
  isRevalidated: (state: TState): boolean => !state.isStale && Predicate.isSettled(state),
};
