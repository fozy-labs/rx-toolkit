import type { TLifecycleHookOption, TMapError, TOnUnhandledError } from "./api";
import type { IQueryCacheEntry, TCacheEntryAddedContext, TQueryStartedContext } from "./cache";
import type {
  TArgsOrKeyed,
  TArgsOrVoid,
  TInFlightPolicy,
  TInvalidateOptions,
  TKeyed,
  TQueryEntryState,
  TRetentionTime,
} from "./common";
import type { TInvalidateOnOptions } from "./invalidate-on";
import type { TDataSlotCurrent, TDataSlotNone, TErrorSlot, TResourceSwrState } from "./state";
import type { TArgsOrVoidOrSkip, TResourceSnapshot } from "@/query";
import type { ReadonlySignal, TBeforeDevtoolsPushFn } from "@/signals/types";
import type { Observable } from "rxjs";

// ==================== Resource Interface ====================

export interface IResource<TArgs, TData, TError = unknown> {
  /**
   * Mark the entry for these arguments stale and re-query it: at once when
   * the entry is held, on its next hold otherwise. With a run in flight,
   * `opts.inFlight` (else the resource's `invalidateInFlight`) decides whether
   * it is cancelled, trailed or joined.
   */
  invalidate(args: TArgsOrKeyed<TArgs>, opts?: TInvalidateOptions): void;
  getEntry(args: TArgsOrVoid<TArgs>, doInitiate: true): IQueryCacheEntry<TArgs, TData>;
  getEntry(args: TArgsOrVoid<TArgs>, doInitiate?: boolean): IQueryCacheEntry<TArgs, TData> | null;
  getEntry$(args: TArgsOrVoid<TArgs>, doInitiate: true): ReadonlySignal<IQueryCacheEntry<TArgs, TData>>;
  getEntry$(args: TArgsOrVoid<TArgs>, doInitiate?: boolean): ReadonlySignal<IQueryCacheEntry<TArgs, TData> | null>;
  getEntries(): IterableIterator<IQueryCacheEntry<TArgs, TData>>;
  createSwr(): IResourceSwr<TArgs, TData, TError>;
  /** @deprecated use `.createSwr()` instead */
  createClutch(): IResourceSwr<TArgs, TData, TError>;
  serialize(args: TArgsOrKeyed<TArgs>): string;
  toKeyed(args: TArgsOrKeyed<TArgs>): TKeyed<TArgs>;
  getState(args: TArgsOrVoid<TArgs>): TResourceEntryState<TArgs, TData, TError>;
  bind(args: TArgsOrKeyed<TArgs>): TBoundResource<TArgs, TData, TError>;
  /** Resolve with cached data, loading it first when absent. Rejects on failure/abort. */
  ensure(args: TArgsOrKeyed<TArgs>, options?: TResourceEnsureOptions): Promise<TData>;
  /** Resolve with the result of a fresh query. Rejects on failure/abort. */
  fetch(args: TArgsOrKeyed<TArgs>, options?: TResourceFetchOptions): Promise<TData>;
  /** Fire-and-forget cache warm-up; creates the entry synchronously, never rejects. */
  prefetch(args: TArgsOrKeyed<TArgs>, options?: TResourcePrefetchOptions): Promise<void>;
  /** Remove every entry of this resource, aborting the queries in flight. */
  reset(): void;
}

// ==================== Fetch Options ====================

/** Options for the imperative {@link IResource.ensure}. */
export interface TResourceEnsureOptions {
  /**
   * Detaches the caller from the awaited query when aborted: the returned
   * promise rejects with the signal's reason. The underlying query is left
   * running for any other consumers and is torn down by retention GC only once
   * no consumer remains — aborting one caller never cancels a shared in-flight
   * request. {@link IResource.prefetch} is intentionally not abort-aware.
   */
  signal?: AbortSignal;
}

/** Options for the imperative {@link IResource.fetch}. */
export interface TResourceFetchOptions extends TResourceEnsureOptions {
  /**
   * What `fetch` does with a query run already in flight for these args — a
   * promise not yet settled, or a stream whose subscription is open
   * (`success` included):
   *
   * - `"cancel"` — the run is aborted and `fetch` resolves with a fresh
   *   run's result;
   * - `"trail"` — the run is left to settle, then a fresh run goes out and
   *   `fetch` resolves with its result (on an open stream: once the stream
   *   ends);
   * - `"join"` — `fetch` resolves with the run in flight's result (an open
   *   stream at `success` already has it).
   *
   * With nothing in flight it makes no difference: the entry is re-queried
   * (or retried after an error) and the fresh result awaited. On a
   * projection resource an id-set whose load has landed has nothing in
   * flight: `fetch` reloads its ids under this policy, applied to the
   * wrapped resource's requests. Deliberately not the resource's
   * `invalidateInFlight`: a `fetch` asks for a fresh result.
   *
   * @default "cancel"
   */
  inFlight?: TInFlightPolicy;
}

/**
 * Options for {@link IResource.prefetch}: a warm-up that reuses cached data,
 * or — with `force: true` — one that warms with fresh data. Discriminated by
 * `force`, so `inFlight` only type-checks together with `force: true` (it
 * would be ignored otherwise). A `force` held in a `boolean` variable is
 * accepted without `inFlight`.
 */
export type TResourcePrefetchOptions = TResourcePrefetchCachedOptions | TResourcePrefetchForceOptions;

/** {@link TResourcePrefetchOptions} of a warm-up that reuses cached data. */
export interface TResourcePrefetchCachedOptions {
  /** Reuse cached data as-is (the default). */
  force?: false;
  /** Only valid with `force: true`: without it there is no in-flight decision to make. */
  inFlight?: never;
}

/** {@link TResourcePrefetchOptions} of a warm-up with fresh data. */
export interface TResourcePrefetchForceOptions {
  /**
   * Warm the cache with *fresh* data: an existing entry is invalidated (or
   * retried after an error) instead of being reused as-is — the
   * fire-and-forget counterpart of {@link IResource.fetch}.
   */
  force: true;
  /**
   * What happens to a query run already in flight — see
   * {@link TResourceFetchOptions.inFlight}.
   *
   * @default "cancel"
   */
  inFlight?: TInFlightPolicy;
}

// ==================== Bound Descriptor ====================

/**
 * Inert descriptor binding a resource to a set of arguments. Produced by
 * {@link IResource.bind} — lets a consumer hand "what to read, with which args"
 * back to the library without executing anything. Discriminated by `kind`;
 * see {@link TBound} for the command counterpart.
 */
export interface TBoundResource<TArgs, TData, TError = unknown> {
  kind: "resource";
  resource: IResource<TArgs, TData, TError>;
  args: TArgsOrKeyed<TArgs>;
}

/** Row 1 — no cache entry exists for the given arguments. */
export interface TResourceEntryIdleState extends TDataSlotNone {
  status: "idle";
  args: null;
  hasError: false;
  error: null;
  isPending: false;
  isInitialLoading: false;
  isSwitching: false;
  isInvalidating: false;
}

/** Rows 2 / 10 — initial load in flight; with `hasError`, a retry of a failed one. */
export type TResourceEntryPendingNoneState<TArgs, TError = unknown> = {
  status: "pending";
  args: TArgs;
  isPending: true;
  isInitialLoading: true;
  isSwitching: false;
  isInvalidating: false;
} & TDataSlotNone
& TErrorSlot<TError>;

/** Rows 6 / 12 — the entry is being re-queried behind its own data. */
export type TResourceEntryPendingCurrentState<TArgs, TData, TError = unknown> = {
  status: "pending";
  args: TArgs;
  isPending: true;
  isInitialLoading: false;
  isSwitching: false;
  isInvalidating: true;
} & TDataSlotCurrent<TArgs, TData>
& TErrorSlot<TError>;

/** A query is in flight for this entry (rows 2, 6, 10, 12). */
export type TResourceEntryPendingState<TArgs, TData, TError = unknown>
  = TResourceEntryPendingNoneState<TArgs, TError> | TResourceEntryPendingCurrentState<TArgs, TData, TError>;

/** Row 5 — the query succeeded: fresh data, no error. */
export interface TResourceEntrySuccessState<TArgs, TData> extends TDataSlotCurrent<TArgs, TData> {
  status: "success";
  args: TArgs;
  hasError: false;
  error: null;
  isPending: false;
  isInitialLoading: false;
  isSwitching: false;
  isInvalidating: false;
}

/** Fields shared by both error entry variants; exported so consumer declarations can name them. */
export interface TResourceEntryErrorBase<TArgs, TError> {
  status: "error";
  args: TArgs;
  hasError: true;
  error: TError;
  isPending: false;
  isInitialLoading: false;
  isSwitching: false;
  isInvalidating: false;
}

/**
 * Rows 7 / 9 — the query failed. A failed invalidation keeps the entry's data
 * (`dataSource: "current"`); a failed first load has none.
 */
export type TResourceEntryErrorState<TArgs, TData, TError = unknown> = TResourceEntryErrorBase<TArgs, TError>
  & (TDataSlotNone | TDataSlotCurrent<TArgs, TData>);

export type TResourceEntryState<TArgs, TData, TError = unknown>
  = | TResourceEntryIdleState
    | TResourceEntryPendingState<TArgs, TData, TError>
    | TResourceEntrySuccessState<TArgs, TData>
    | TResourceEntryErrorState<TArgs, TData, TError>;

// ==================== Resource SWR Interface ====================

/** Options of {@link IResourceSwr.switch}. */
export interface TSwrSwitchOptions {
  /**
   * Report `pending` instead of `idle` while the SWR has not been started
   * yet and no entry exists. React hooks set the args during render and start
   * the SWR in a layout effect; marking hides that gap.
   */
  markPending?: boolean;
}

/** Options of {@link IResourceSwr.whenSettled}. */
export interface TSwrWhenSettledOptions {
  /**
   * Wait until no query is in flight (`!isPending`) instead of until there
   * is something to render: data on screen — previous, placeholder or the
   * entry's own during an invalidation — does not end the wait. `idle` is
   * done at once. Default `false`.
   */
  waitForDone?: boolean;
}

export interface IResourceSwr<TArgs, TData, TError = unknown> {
  state$: ReadonlySignal<TResourceSwrState<TArgs, TData, TError>>;
  start(): void;
  /**
   * Engage the SWR on another set of arguments (or disengage it with
   * `SKIP`). The previous entry's data is kept as the SWR fallback while the
   * new one loads.
   */
  switch(args: TArgsOrVoidOrSkip<TArgs>, options?: TSwrSwitchOptions): void;
  /**
   * Take over `source`'s data as this SWR's stale fallback — what `switch`
   * keeps from the previous args on a single SWR, for consumers that
   * replace the SWR instead (one SWR per args). Reads `source` once; it
   * is not kept.
   */
  adoptPrevious(source: IResourceSwr<TArgs, TData, TError>): void;
  retry(): void;
  /**
   * Re-query the current args and clear the failure. With a run in flight,
   * `opts.inFlight` (else the resource's `invalidateInFlight`) decides whether
   * it is cancelled, trailed or joined.
   */
  invalidate(opts?: TInvalidateOptions): void;
  /**
   * Promise resolving once the SWR has something to render: any data
   * became available (`hasData` — fresh, previous or placeholder) or the
   * query failed with nothing to show (`status === "error"`). With
   * `waitForDone` — once no query is in flight. Never rejects. Used by the
   * Suspense hook to wake React after a suspended render. Holds the entry
   * while waiting. Resolving with data or a failure defers eviction for
   * 5 s, even if the state was already renderable at the time of the call.
   */
  whenSettled(options?: TSwrWhenSettledOptions): Promise<void>;
  get args(): TArgs | null;
}

/** @deprecated use {@link TSwrSwitchOptions} instead */
export type TClutchSwitchOptions = TSwrSwitchOptions;
/** @deprecated use {@link TSwrWhenSettledOptions} instead */
export type TClutchWhenSettledOptions = TSwrWhenSettledOptions;
/** @deprecated use {@link IResourceSwr} instead */
export type IResourceClutch<TArgs, TData, TError = unknown> = IResourceSwr<TArgs, TData, TError>;

// ==================== Query Function ====================

/**
 * What a resource's queryFn may return.
 *
 * - `Promise<TData>` — a one-shot query: resolves once, settles the run.
 * - `Observable<TData>` — a streaming query: the first emission settles the
 *   run (pending → success), every subsequent emission updates the entry's
 *   data in place (active optimistic patches are rebased onto it), an error
 *   after data lands in `invalidate-error` with the data kept, and completion
 *   simply ends the live phase — the entry keeps the last emission. The
 *   subscription is torn down when the entry is evicted or the run is
 *   superseded (invalidate / retry resubscribe); completing without a single
 *   emission fails the run with `EmptyStreamError`.
 */
export type TQueryFnResult<TData> = Promise<TData> | Observable<TData>;

// ==================== Resource Config (internal) ====================

/** What a `Resource` is constructed with; {@link TResourceOptions} builds on it. */
export interface IResourceConfig<TArgs, TData> {
  queryFn: (args: TArgs, abortSignal: AbortSignal) => TQueryFnResult<TData>;
  key?: string;
  /** See {@link TResourceOptions.retentionTime}. The Api always supplies one. */
  retentionTime: TRetentionTime<TArgs, Exclude<TResourceEntryState<TArgs, TData>, TResourceEntryIdleState>>;
  serializeArgs: (args: TArgs) => string;
  /**
   * Normalizes raw query errors before they enter the entry's state. The Api always
   * supplies one (identity when the consumer configured no `mapError`);
   * defaults to identity if constructed directly. See {@link TMapError}.
   */
  mapError?: TMapError;
  /** See {@link TCreateApiOptions.onUnhandledError}. Must not throw; the Api supplies a safe wrapper. */
  onUnhandledError?: TOnUnhandledError;
  onCacheEntryAdded?: (args: TArgs, ctx: TCacheEntryAddedContext<TArgs, TData>) => void;
  onQueryStarted?: (args: TArgs, ctx: TQueryStartedContext<TArgs, TData>) => void | Promise<void>;
  /**
   * Data to show while the arguments have nothing cached yet — rendered as
   * `dataSource: "placeholder"` and never written to the cache.
   *
   * Called once per argument key: a retry or an invalidation of the same
   * arguments reuses the first result, and a cache hit never calls it at all.
   * `previous` is the SWR fallback at that moment (the data of the arguments
   * the SWR observed before, with those arguments), snapshotted together
   * with the result — a background update of the previous entry does not
   * recompute it.
   *
   * Return `{ data }` to show `data`, or `null` for the behaviour without the
   * option: the previous arguments' data if there is any, otherwise nothing.
   * A placeholder outranks previous data; returning `null` when `previous` is
   * present is how you keep the opposite order.
   */
  placeholderData?: (args: TArgs, previous: { data: TData; args: TArgs } | null) => { data: TData } | null;
  /** Pre-populated entries from snapshot hydration (key → snapshot meta). */
  snapshot?: TResourceSnapshot;
  /**
   * When `false`, the resource neither contributes entries to `getSnapshot()`
   * nor hydrates from `initialSnapshot`, regardless of its `key`. For derived
   * resources whose data is owned elsewhere (projection resources set this
   * automatically). Defaults to `true`.
   */
  snapshotable?: boolean;
  /**
   * Suppresses the one-time warning logged when an optimistic patch is
   * created while a query stream is open. While the stream lives, every
   * emission rebases over active patches and a committed patch dissolves
   * into the next emission's data — set this to `true` once that interplay
   * is intended. Defaults to `false`.
   */
  allowStreamPatches?: boolean;
  /**
   * What `invalidate()` does to a query run in flight — from a call, a
   * command link or a consistency violation — unless the call says otherwise.
   * See {@link TInFlightPolicy}.
   *
   * @default "cancel"
   */
  invalidateInFlight?: TInFlightPolicy;
  /**
   * Intercepts what each cache entry of this resource reports to the
   * devtools — e.g. to redact sensitive data. Call `push` with the value to
   * show (the state as is or a transformed copy) and the action name; skip
   * the call to leave that update out. Only the devtools see the result, the
   * entry's state is untouched. Defaults to pushing every state as is.
   */
  beforeDevtoolsPush?: TBeforeDevtoolsPushFn<TQueryEntryState<TArgs, TData>>;
}

// ==================== Resource Options ====================

export interface TResourceOptions<TArgs, TData>
  extends Pick<
    IResourceConfig<TArgs, TData>,
    | "queryFn"
    | "key"
    | "placeholderData"
    | "snapshotable"
    | "allowStreamPatches"
    | "invalidateInFlight"
    | "beforeDevtoolsPush"
  >,
  Partial<Pick<IResourceConfig<TArgs, TData>, "serializeArgs">> {
  /**
   * How long an entry of this resource is kept after its last subscriber
   * leaves; falls back to the api-level `resourceRetentionTime`. The function
   * form decides per entry — see {@link TRetentionTime} for when it runs and
   * how its result is normalized. `state` is the row {@link IResource.getState}
   * reports for those arguments; the entry exists whenever the function runs,
   * so the `idle` row is excluded.
   */
  retentionTime?: IResourceConfig<TArgs, TData>["retentionTime"];
  /**
   * Revalidate this resource when the environment changes or on an interval.
   * Each supplied key replaces the api default for that key; `false` disables
   * all automatic revalidation for this resource.
   */
  invalidateOn?: TInvalidateOnOptions<TArgs, TData> | false;
  /** See {@link TLifecycleHookOption} for the array form. */
  onCacheEntryAdded?: TLifecycleHookOption<NonNullable<IResourceConfig<TArgs, TData>["onCacheEntryAdded"]>>;
  /** See {@link TLifecycleHookOption} for the array form. */
  onQueryStarted?: TLifecycleHookOption<NonNullable<IResourceConfig<TArgs, TData>["onQueryStarted"]>>;
  snapshotValidTime?: number | false;
}
