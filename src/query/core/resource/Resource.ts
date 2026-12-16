import { ResourceClutch as ResourceSwr } from "@/query/core";
import { Signal, unstable_KeyedSignal } from "@/signals";
import { untracked } from "@/signals/base/untracked";

import { abortReason } from "../../lib/abortReason";
import { toKeyed as toKeyedUtil } from "../../lib/toKeyed";
import { QueryCacheEntry } from "../cache/QueryCacheEntry";

import { buildEntryState, IDLE_ENTRY_STATE } from "./entry-state";

import type {
  IQueryCacheEntryOptions,
  IResource,
  IResourceClutch,
  IResourceConfig,
  TArgsOrKeyed,
  TArgsOrVoid,
  TBoundResource,
  TCacheEntryAddedContext,
  TInFlightPolicy,
  TInvalidateOptions,
  TKeyed,
  TMapError,
  TQueryFnResult,
  TResourceEnsureOptions,
  TResourceEntryState,
  TResourceFetchOptions,
  TResourcePrefetchOptions,
} from "@/query/types";
import type { ReadonlySignal } from "@/signals";

/**
 * Data-fetching abstraction with caching and SWR.
 */
class Resource<TArgs, TData, TError = unknown> implements IResource<TArgs, TData, TError> {
  private readonly _cache = unstable_KeyedSignal.state<QueryCacheEntry<TArgs, TData>>();

  private readonly _queryFn: (args: TArgs, abortSignal: AbortSignal) => TQueryFnResult<TData>;
  readonly _key: string | undefined;
  /** @internal Read by Snapshotter.getSnapshot to skip non-snapshotable resources. */
  readonly _snapshotable: boolean;
  private readonly _retentionTime: IResourceConfig<TArgs, TData>["retentionTime"];
  private readonly _serializeArgs: (args: TArgs) => string;
  private readonly _mapError: TMapError;
  private readonly _onCacheEntryAdded;
  private readonly _onQueryStarted;
  private readonly _allowStreamPatches: boolean;
  private readonly _invalidateInFlight: TInFlightPolicy | undefined;
  private readonly _beforeDevtoolsPush: IResourceConfig<TArgs, TData>["beforeDevtoolsPush"];

  // One time error flag.
  private _streamPatchWarned = false;

  constructor(
    config: IResourceConfig<TArgs, TData>,
  ) {
    this._queryFn = config.queryFn;
    this._key = config.key;
    this._snapshotable = config.snapshotable ?? true;
    this._retentionTime = config.retentionTime;
    this._serializeArgs = config.serializeArgs;
    this._mapError = config.mapError ?? ((error) => error);
    this._onCacheEntryAdded = config.onCacheEntryAdded;
    this._onQueryStarted = config.onQueryStarted;
    this._allowStreamPatches = config.allowStreamPatches ?? false;
    this._invalidateInFlight = config.invalidateInFlight;
    this._beforeDevtoolsPush = config.beforeDevtoolsPush;

    if (config.snapshot) {
      for (const [key, snap] of Object.entries(config.snapshot.entries)) {
        this._hydrateEntry(key, {
          args: snap.args as TArgs,
          data: snap.data as TData,
          updatedAt: snap.updatedAt,
          isStale: snap.isStale ?? false,
        });
      }
    }
  }

  invalidate(args: TArgsOrKeyed<TArgs>, opts?: TInvalidateOptions): void {
    const keyed = this.toKeyed(args);

    const entry = this._cache.get(keyed.key);

    if (entry) {
      entry.invalidate(opts);
    }
  }

  /**
   * Synchronously return the cache entry for the given arguments.`.
   */
  getEntry(args: TArgsOrVoid<TArgs>, doInitiate: true): QueryCacheEntry<TArgs, TData>;
  getEntry(args: TArgsOrVoid<TArgs>, doInitiate?: boolean): QueryCacheEntry<TArgs, TData> | null;
  getEntry(args: TKeyed<TArgs>, doInitiate: true): QueryCacheEntry<TArgs, TData>;
  getEntry(args: TArgsOrVoid<TArgs> | TKeyed<TArgs>, doInitiate = false): QueryCacheEntry<TArgs, TData> | null {
    const keyed = this.toKeyed(args as TArgsOrKeyed<TArgs>);

    const entry = this._cache.get(keyed.key);

    if (entry) {
      return entry;
    }

    if (doInitiate) {
      return this._getOrCreate(keyed);
    }
    return null;
  }

  /**
   * Synchronously return the cache entry for an already-serialized key.
   */
  getEntryByKey(key: string): QueryCacheEntry<TArgs, TData> | null {
    return this._cache.get(key) ?? null;
  }

  /**
   * Reactive variant of {@link getEntry}.
   */
  getEntry$(args: TArgsOrVoid<TArgs>, doInitiate: true): ReadonlySignal<QueryCacheEntry<TArgs, TData>>;
  getEntry$(args: TArgsOrVoid<TArgs>, doInitiate?: boolean): ReadonlySignal<QueryCacheEntry<TArgs, TData> | null>;
  getEntry$(args: TKeyed<TArgs>, doInitiate?: boolean): ReadonlySignal<QueryCacheEntry<TArgs, TData> | null>;
  getEntry$(
    args: TArgsOrVoid<TArgs> | TKeyed<TArgs>,
    doInitiate = false,
  ): ReadonlySignal<QueryCacheEntry<TArgs, TData> | null> {
    const keyed = this.toKeyed(args as TArgsOrKeyed<TArgs>);

    return Signal.compute(
      () => {
        const entry = this._cache.get$(keyed.key);

        if (entry) {
          return entry;
        }

        if (doInitiate) {
          return this._getOrCreate(keyed);
        }

        return null;
      },
      { isDisabled: true },
    );
  }

  /**
   * @deprecated use `.createSwr()` instead
   */
  createClutch(): IResourceClutch<TArgs, TData, TError> {
    return new ResourceSwr<TArgs, TData, TError>(this);
  }

  createSwr(): IResourceClutch<TArgs, TData, TError> {
    return new ResourceSwr<TArgs, TData, TError>(this);
  }

  serialize(args: TArgsOrKeyed<TArgs>): string {
    return this.toKeyed(args).key;
  }

  toKeyed(args: TArgsOrKeyed<TArgs>): TKeyed<TArgs> {
    return toKeyedUtil(args, this._serializeArgs);
  }

  getEntries(): IterableIterator<QueryCacheEntry<TArgs, TData>> {
    return this._cache.values();
  }

  bind(args: TArgsOrKeyed<TArgs>): TBoundResource<TArgs, TData, TError> {
    return { kind: "resource", resource: this, args };
  }

  /**
   * Ensure data is available for the given arguments and resolve with it.
   */
  ensure(args: TArgsOrKeyed<TArgs>, options?: TResourceEnsureOptions): Promise<TData> {
    if (options?.signal?.aborted) {
      return Promise.reject(abortReason(options.signal));
    }

    // A user-supplied serializeArgs may throw synchronously; convert it into
    // a rejection so the promise contract holds (prefetch then swallows it,
    // keeping its never-rejects guarantee).
    let keyed: TKeyed<TArgs>;
    try {
      keyed = this.toKeyed(args);
    } catch (error) {
      return Promise.reject(error);
    }
    const existing = this._cache.get(keyed.key);

    if (!existing) {
      return this._getOrCreate(keyed).whenLoaded(options?.signal);
    }

    // A failed entry has no data to hand back — kick off a retry before
    // awaiting. A marked (lazily invalidated) entry resolves with the data
    // it has; the hold `whenLoaded` takes starts its revalidation behind.
    if (existing.peek().status === "error") {
      existing.retry();
    }

    return existing.whenLoaded(options?.signal);
  }

  /**
   * Fetch fresh data for the given arguments and resolve with it.
   */
  fetch(args: TArgsOrKeyed<TArgs>, options?: TResourceFetchOptions): Promise<TData> {
    if (options?.signal?.aborted) {
      return Promise.reject(abortReason(options.signal));
    }

    // See ensure: a throwing serializeArgs must reject, not throw.
    let keyed: TKeyed<TArgs>;
    try {
      keyed = this.toKeyed(args);
    } catch (error) {
      return Promise.reject(error);
    }
    const existing = this._cache.get(keyed.key);

    if (!existing) {
      return this._getOrCreate(keyed).whenFetched(options?.signal);
    }

    // The in-flight policy is the call's own — `cancel` unless it says
    // otherwise — never the resource's `invalidateInFlight`: a fetch asks
    // for a fresh result. See `QueryCacheEntry._fetch`.
    return existing._fetch(options?.inFlight ?? "cancel", options?.signal);
  }

  /**
   * Warm the cache for the given arguments without surfacing the result.
   *
   * A fire-and-forget {@link ensure}: reuses cached data when present, creates
   * the entry synchronously, never rejects, and — unlike {@link ensure} — is
   * intentionally not abort-aware so speculative warm-ups survive navigation.
   * With `options.force` it warms with *fresh* data instead (a fire-and-forget
   * {@link fetch}, `options.inFlight` included): an existing entry is
   * invalidated, or retried after an error.
   *
   * @param args - Query arguments (or a {@link TKeyed} wrapper).
   * @param options - See {@link TResourcePrefetchOptions}.
   */
  prefetch(args: TArgsOrKeyed<TArgs>, options?: TResourcePrefetchOptions): Promise<void> {
    const settled = options?.force ? this.fetch(args, { inFlight: options.inFlight }) : this.ensure(args);
    return settled.then(
      () => undefined,
      () => undefined,
    );
  }

  /**
   * State of the cache entry for the given arguments.
   *
   * The clutch state of a single entry: the same fields and flags, with
   * `dataSource` narrowed to `none | current` (one entry has neither previous
   * nor placeholder data) and no methods. Its matrix rows are 1, 2, 5, 6, 7,
   * 9, 10 and 12 — see `docs/query/api/resource-clutch.md`.
   */
  getState(args: TArgsOrVoid<TArgs>): TResourceEntryState<TArgs, TData, TError> {
    const entry = this.getEntry(args, false);

    // Row 1 — no entry for these arguments.
    if (!entry) return IDLE_ENTRY_STATE;

    // A plain read of the stored record: no hold, so it neither counts as
    // a retention cycle nor starts the revalidation a marked entry owes.
    return buildEntryState<TArgs, TData, TError>(entry.keyedArgs.value, entry.peek());
  }

  /**
   * Clear all cache entries. Each entry is completed and leaves the cache on
   * its own completion; an entry a reader re-creates meanwhile (e.g. an
   * effect over `getEntry$(args, true)`) belongs to the fresh cache and stays.
   */
  reset(): void {
    // Iterate a snapshot: completing an entry can re-create one in the live map.
    for (const entry of [...this._cache.values()]) {
      entry.complete();
    }
  }

  // ==================== Private ====================

  /**
   * One-time warning for optimistic patches created while a query stream is
   * open (see `allowStreamPatches`). Wired into every entry as `onStreamPatch`.
   */
  private _warnStreamPatch = (): void => {
    if (this._streamPatchWarned) return;
    this._streamPatchWarned = true;
    console.warn(
      `[rx-toolkit] createPatch() on resource "${this._key ?? "<unnamed>"}" while its query stream is open: `
      + "every emission rebases over active patches, and a committed patch dissolves into the next "
      + "emission's data. Set `allowStreamPatches: true` on the resource to acknowledge this and "
      + "suppress the warning.",
    );
  };

  /** Get the existing cache entry or create a new one. */
  private _getOrCreate(args: TArgsOrKeyed<TArgs>): QueryCacheEntry<TArgs, TData> {
    const keyed = this.toKeyed(args);
    return this._cache.get(keyed.key) ?? this._createEntry(keyed);
  }

  /**
   * The retention option bound to one entry: the function form is re-expressed
   * as a function of the entry's own raw record, which the entry evaluates on
   * every `active → retention` transition.
   */
  private _entryRetentionTime(keyed: TKeyed<TArgs>): IQueryCacheEntryOptions<TArgs, TData>["retentionTime"] {
    const configured = this._retentionTime;
    if (typeof configured !== "function") return configured;
    return (state) => configured(keyed.value, buildEntryState<TArgs, TData, unknown>(keyed.value, state));
  }

  private _createEntry(
    keyed: TKeyed<TArgs>,
    initialState?: IQueryCacheEntryOptions<TArgs, TData>["initialState"],
  ): QueryCacheEntry<TArgs, TData> {
    let entry!: QueryCacheEntry<TArgs, TData>;

    const wrappedQueryFn = (keyedArgs: TKeyed<TArgs>, signal: AbortSignal): TQueryFnResult<TData> => {
      try {
        return this._queryFn(keyedArgs.value, signal);
      } catch (error) {
        return Promise.reject(error);
      }
    };

    const wrappedMapError = (error: unknown): unknown => {
      return this._mapError(error, {
        source: "resource",
        args: keyed.value,
        entryKey: keyed.key,
        key: this._key,
        retry: (actionName?: string) => {
          entry.retry(actionName);
        },
      });
    };

    entry = new QueryCacheEntry<TArgs, TData>(
      {
        queryFn: wrappedQueryFn,
        retentionTime: this._entryRetentionTime(keyed),
        keyedArgs: keyed,
        devtoolsKeyPrefix: this._key,
        mapError: wrappedMapError,
        initialState,
        invalidateInFlight: this._invalidateInFlight,
        beforeDevtoolsPush: this._beforeDevtoolsPush,
        onStreamPatch: this._allowStreamPatches ? undefined : this._warnStreamPatch,
        onQueryStarted: this._onQueryStarted,
      },
    );

    // Register in cache
    this._cache.set(keyed.key, entry);

    // Cleanup: remove entry from cache when it completes (retention expired)
    entry.$completed.finally(() => {
      this._cache.delete(keyed.key);
    });

    // Fire onCacheEntryAdded lifecycle hook
    this._fireOnCacheEntryAdded(entry, keyed);

    return entry;
  }

  private _hydrateEntry(
    key: string,
    meta: { args: TArgs; data: TData; updatedAt: number; isStale: boolean },
  ): void {
    const initialState: IQueryCacheEntryOptions<TArgs, TData>["initialState"] = { ...meta, status: "success" };

    const keyed = this.toKeyed(meta.args);

    // Verify key matches
    if (keyed.key !== key) {
      console.warn(
        `[rxt] Snapshot hydration skipped: expected key "${key}" but serialized args produced key "${keyed.key}".`,
      );
      return;
    }

    this._createEntry(keyed, initialState);
  }

  private _fireOnCacheEntryAdded(entry: QueryCacheEntry<TArgs, TData>, keyed: TKeyed<TArgs>): void {
    const onCacheEntryAdded = this._onCacheEntryAdded;
    if (!onCacheEntryAdded) return;

    const $cacheDataLoaded = entry
      .waitFor(({ payload }) => payload.status === "success")
      .then(({ payload }) => payload.data!);

    void $cacheDataLoaded.catch(() => {});

    const ctx: TCacheEntryAddedContext<TArgs, TData> = {
      entry,
      $cacheDataLoaded,
      $cacheEntryRemoved: entry.$completed,
    };

    try {
      // Untracked, like the queryFn (see QueryCacheEntry._runQuery): the
      // hook runs inside whatever created the entry.
      const result = untracked(() => onCacheEntryAdded(keyed.value, ctx));
      // Hook may be async — suppress unhandled rejection
      void Promise.resolve(result).catch(() => {});
    } catch {
      // Lifecycle errors are suppressed (per docs)
    }
  }
}

export default Resource;
