import type { IPatchHandle, TInvalidateOptions, TKeyed, TQueryEntryState } from "./common";
import type { ReadonlySignal } from "@/signals/types";

/*
 *
 * Only public types of Query module lives here.
 *
 */

// ==================== Cache Options ====================

export interface TWaitForOptions {
  /**
   * Hold the entry while waiting, as a subscriber does: it turns active — a
   * stale entry revalidates — and is not evicted until the wait settles.
   * By default the wait only observes: it neither activates the entry nor
   * delays its eviction.
   */
  hold?: boolean;
  /** Abort this wait and release its hold without cancelling the underlying query. */
  signal?: AbortSignal;
}

// ==================== QueryCacheEntry ====================

export interface IQueryCacheEntry<TArgs, TData> {
  readonly keyedArgs: TKeyed<TArgs>;
  readonly value$: ReadonlySignal<TQueryEntryState<TArgs, TData>>;
  /** Resolves once the entry is removed from the cache. Never rejects. */
  readonly $completed: Promise<void>;

  peek(): TQueryEntryState<TArgs, TData>;
  /**
   * Resolve with the first state — the current one included — that matches
   * `predicate`. Rejects with `CacheEntryRemovedError` once the entry is
   * removed, or with what the predicate throws. Pending waits share a promise
   * when the predicate, hold mode and abort signal are the same.
   */
  waitFor(
    predicate: (state: TQueryEntryState<TArgs, TData>) => boolean,
    options?: TWaitForOptions,
  ): Promise<TQueryEntryState<TArgs, TData>>;
  invalidate(opts?: TInvalidateOptions, actionName?: string): void;

  retry(actionName?: string): void;
  createPatch(patchFn: (data: TData) => void, actionName?: string): IPatchHandle | null;
}

// ==================== Lifecycle Contexts ====================

export interface TCacheEntryAddedContext<TArgs, TData> {
  entry: IQueryCacheEntry<TArgs, TData>;
  $cacheDataLoaded: Promise<TData>;
  $cacheEntryRemoved: Promise<void>;
}

/**
 * Fine-grained stream milestones of a single query run, available alongside
 * `$queryFulfilled` in the `onQueryStarted` context.
 *
 * For a promise-returning queryFn both promises settle together with the run's
 * result. For a stream-returning queryFn, `firstReceived` settles with the
 * first emission (≙ `$queryFulfilled`) and `allReceived` with the last
 * emission once the stream completes; both reject with the raw producer error.
 * If the run is torn down before the milestone (invalidate / retry / eviction),
 * the promise rejects with the teardown reason.
 */
export interface TQueryStreamContext<TData> {
  firstReceived: Promise<TData>;
  allReceived: Promise<TData>;
}

export interface IQueryRun<TArgs, TData> {
  entry: IQueryCacheEntry<TArgs, TData>;
  $queryFulfilled: Promise<{ data: TData }>;
  $queryStream: TQueryStreamContext<TData>;
}

export type TQueryStartedContext<TArgs, TData> = IQueryRun<TArgs, TData>;
