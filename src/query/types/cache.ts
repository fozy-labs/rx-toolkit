import type { Observable, Subject } from "rxjs";



import type { ReadonlySignal, TBeforeDevtoolsPushFn } from "@/signals/types";



import type { TMapError } from "./api";
import type { IPatchHandle, TInFlightPolicy, TInvalidateOptions, TKeyed, TQueryEntryPendingState, TQueryEntryState, TQueryEntrySuccessState } from "./common";


// ==================== Cache Options ====================

export interface ICacheEntryOptions<TState> {
    onActive: () => void;
    onMelting: () => void;
    retentionTime: number | false | ((state: TState) => number | false);
    devtoolsKey: string;
    beforeDevtoolsPush?: TBeforeDevtoolsPushFn<TState>;
}

// ==================== QueryCacheEntry Options & Interface ====================

export interface IQueryCacheEntryOptions<TArgs, TData> {
    queryFn: (keyedArgs: TKeyed<TArgs>, signal: AbortSignal) => Promise<TData> | Observable<TData>;
    /**
     * How long the entry survives its last subscriber. The function form is
     * evaluated on every `active → retention` transition and receives the
     * entry's own raw record as it stands then; the result is normalized like a
     * static value (see {@link ICacheEntryOptions.retentionTime}).
     */
    retentionTime: number | false | ((state: TQueryEntryState<TArgs, TData>) => number | false);
    keyedArgs: TKeyed<TArgs>;
    resourceKey?: string;
    /**
     * Normalizes a raw query rejection into the api's error type at the single
     * point it enters the entry's state. Defaults to identity.
     */
    mapError?: TMapError;
    /** Provenance forwarded to {@link mapError}'s context. Defaults to `"query"`. */
    errorSource?: "query" | "command";
    /**
     * State the entry starts in. Supplying it also suppresses the automatic
     * first run: a `pending` state is a load nobody has started yet (with
     * {@link isInvalidated} the first hold starts it), a data state is a
     * hydrated snapshot.
     */
    initialState?:
        | { status: "pending"; args: TArgs; isStale: boolean; data?: null }
        | { status: "success"; args: TArgs; isStale: boolean; data: TData; updatedAt?: number };
    /**
     * Start the entry marked for revalidation (a stale snapshot): it re-queries
     * on its first hold instead of at creation. Only meaningful together with
     * {@link initialState}: without it the automatic first run starts at
     * creation and clears the mark. Defaults to `false`.
     */
    isInvalidated?: boolean;
    /**
     * What `invalidate()` does to a run in flight when the call does not say.
     * See {@link TInFlightPolicy}. Defaults to `"cancel"`.
     */
    invalidateInFlight?: TInFlightPolicy;
    beforeDevtoolsPush?: TBeforeDevtoolsPushFn<TQueryEntryState<TArgs, TData>>;
    /**
     * Invoked on every `createPatch` made while a query stream is open. Lets
     * the owning resource surface the emissions-rebase-over-patches interplay
     * (a one-time warning unless `allowStreamPatches` is set).
     */
    onStreamPatch?: () => void;

    beforeInvalidate?: () => boolean | void;
}

export interface IQueryCacheEntry<TArgs, TData> {
    readonly keyedArgs: TKeyed<TArgs>;
    readonly $completed: Promise<void>;
    readonly value$: ReadonlySignal<TQueryEntryState<TArgs, TData>>;

    peek(): TQueryEntryState<TArgs, TData>;
    set(state: TQueryEntryState<TArgs, TData>, actionName?: string): void;
    invalidate(opts?: TInvalidateOptions, actionName?: string): void;

    retry(): void;
    createPatch(patchFn: (data: TData) => void): IPatchHandle | null;
    whenLoaded(signal?: AbortSignal): Promise<TData>;
    whenFetched(signal?: AbortSignal): Promise<TData>;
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
