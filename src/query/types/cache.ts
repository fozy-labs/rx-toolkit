import type { IPatchHandle, TInFlightPolicy, TInvalidateOptions, TKeyed, TQueryEntryState } from "./common";
import type { TQueryFnResult } from "./resource";
import type { ReadonlySignal, SignalLifecycleHook, TBeforeDevtoolsPushFn } from "@/signals/types";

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

// ==================== QueryCacheEntry Options & Interface ====================

export interface IQueryCacheEntryOptions<TArgs, TData> {
  keyedArgs: TKeyed<TArgs>;
  hooks?: SignalLifecycleHook<TQueryEntryState<TArgs, TData>>[];
  onActive?: () => void;
  onMelting?: () => void;
  retentionTime: number | false | ((state: TQueryEntryState<TArgs, TData>) => number | false);
  devtoolsKeyPrefix?: string;
  beforeDevtoolsPush?: TBeforeDevtoolsPushFn<TQueryEntryState<TArgs, TData>>;
  queryFn: (keyedArgs: TKeyed<TArgs>, signal: AbortSignal) => TQueryFnResult<TData>;
  onQueryStarted?: (args: TArgs, run: IQueryRun<TArgs, TData>) => void | Promise<void>;
  mapError?: (error: unknown) => unknown;
  /** Suppresses the initial request. A stale entry loads on its first hold. */
  initialState?:
    | { status: "pending"; args: TArgs; isStale: true }
    | { status: "success"; args: TArgs; isStale: boolean; data: TData; updatedAt?: number };
  invalidateInFlight?: TInFlightPolicy;
  /** Return false to skip invalidation. */
  beforeInvalidate?: () => boolean | void;
  onStreamPatch?: () => void;
}

export interface IQueryCacheEntry<TArgs, TData> {
  readonly keyedArgs: TKeyed<TArgs>;
  readonly $completed: Promise<void>;
  readonly value$: ReadonlySignal<TQueryEntryState<TArgs, TData>>;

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
  set(state: TQueryEntryState<TArgs, TData>, actionName?: string): void;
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
