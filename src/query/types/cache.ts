import type { IPatchHandle, TInFlightPolicy, TInvalidateOptions, TKeyed, TQueryEntryState } from "./common";
import type { TQueryFnResult } from "./resource";
import type { ReadonlySignal, SignalLifecycleHook, TBeforeDevtoolsPushFn } from "@/signals/types";

// ==================== Cache Options ====================

export interface ICacheEntryOptions<TState> {
  hooks?: SignalLifecycleHook<TState>[];
  onActive?: () => void;
  onMelting?: () => void;
  retentionTime: number | false | ((state: TState) => number | false);
  devtoolsKey: string;
  beforeDevtoolsPush?: TBeforeDevtoolsPushFn<TState>;
}

// ==================== QueryCacheEntry Options & Interface ====================

export interface IQueryCacheEntryOptions<TArgs, TData>
  extends Omit<ICacheEntryOptions<TQueryEntryState<TArgs, TData>>, "devtoolsKey"> {
  keyedArgs: TKeyed<TArgs>;
  resourceKey?: string;
  queryFn: (keyedArgs: TKeyed<TArgs>, signal: AbortSignal) => TQueryFnResult<TData>;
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
  waitFor(predicate: (state: TQueryEntryState<TArgs, TData>) => boolean): Promise<TQueryEntryState<TArgs, TData>>;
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

export interface TQueryStartedContext<TArgs, TData> {
  entry: IQueryCacheEntry<TArgs, TData>;
  $queryFulfilled: Promise<{ data: TData }>;
  $queryStream: TQueryStreamContext<TData>;
}
