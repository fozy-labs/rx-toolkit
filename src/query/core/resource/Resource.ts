import { Batcher, Signal, unstable_KeyedSignal } from "@/signals";
import { untracked } from "@/signals/base/untracked";

import { abortReason } from "../../lib/abortReason";
import { toKeyed as toKeyedUtil } from "../../lib/toKeyed";
import { Predicate } from "../cache/Predicates";
import { QueryCacheEntry } from "../cache/QueryCacheEntry";
import { Machine } from "../machine/Machine";

import { buildEntryState, IDLE_ENTRY_STATE } from "./entry-state";
import { ResourceSwr } from "./ResourceSwr";

import type { IQueryCacheEntryOptions } from "../cache/types";
import type {
  IResource,
  IResourceConfig,
  IResourceSwr,
  TArgsOrKeyed,
  TArgsOrVoid,
  TBoundResource,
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
  private readonly _retentionTime: IResourceConfig<TArgs, TData>["retentionTime"];
  private readonly _serializeArgs: (args: TArgs) => string;
  private readonly _mapError: TMapError;
  private readonly _onCacheEntryAdded;
  private readonly _onQueryStarted;
  private readonly _allowStreamPatches: boolean;
  private readonly _invalidateInFlight: TInFlightPolicy | undefined;
  private readonly _beforeDevtoolsPush: IResourceConfig<TArgs, TData>["beforeDevtoolsPush"];

  /** @internal */
  readonly _key: string | undefined;
  /** @internal */
  readonly _snapshotable;
  /** @internal */
  readonly _placeholderData;

  // One time error flag.
  private _streamPatchWarned = false;

  constructor(
    config: IResourceConfig<TArgs, TData>,
  ) {
    this._queryFn = config.queryFn;
    this._key = config.key;
    this._retentionTime = config.retentionTime;
    this._serializeArgs = config.serializeArgs;
    this._mapError = config.mapError ?? ((error) => error);
    this._onCacheEntryAdded = config.onCacheEntryAdded;
    this._onQueryStarted = config.onQueryStarted;
    this._allowStreamPatches = config.allowStreamPatches ?? false;
    this._invalidateInFlight = config.invalidateInFlight;
    this._beforeDevtoolsPush = config.beforeDevtoolsPush;

    this._snapshotable = config.snapshotable ?? true;
    this._placeholderData = config.placeholderData;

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
      return this._createEntry(keyed);
    }

    return null;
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
          return this._createEntry(keyed);
        }

        return null;
      },
      { isDisabled: true },
    );
  }

  /**
   * @deprecated use `.createSwr()` instead
   */
  createClutch(): IResourceSwr<TArgs, TData, TError> {
    return this.createSwr();
  }

  createSwr(): IResourceSwr<TArgs, TData, TError> {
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
  async ensure(args: TArgsOrKeyed<TArgs>, options?: TResourceEnsureOptions): Promise<TData> {
    const signal = options?.signal;
    if (signal?.aborted) throw abortReason(signal);

    const keyed = this.toKeyed(args);
    const entry = this._cache.get(keyed.key);
    if (!entry) return this._load(keyed, signal);

    if (entry.peek().status === "error") entry.retry();

    let state = entry.peek();
    if (Predicate.isLoaded(state)) {
      entry.nudge();
    } else {
      state = await entry.waitFor(Predicate.isLoaded, { hold: true, signal });
    }

    if (!Predicate.isDataState(state)) throw state.error;
    return state.data;
  }

  /**
   * Fetch fresh data for the given arguments and resolve with it.
   */
  async fetch(args: TArgsOrKeyed<TArgs>, options?: TResourceFetchOptions): Promise<TData> {
    const { signal, inFlight = "cancel" } = options ?? {};
    if (signal?.aborted) throw abortReason(signal);

    const keyed = this.toKeyed(args);
    const entry = this._cache.get(keyed.key);
    if (!entry) return this._load(keyed, signal);
    const { state: record, value: before } = entry.cell$.peek();
    const isRunning = Machine.isRunning(record);
    const join = isRunning && inFlight === "join";

    if (join && before.status === "success") {
      entry.nudge();
      return before.data;
    }

    // Only the caller requesting a trailing run skips the current outcome.
    const accepts = isRunning && inFlight === "trail" ? Predicate.isRevalidated : Predicate.isSettled;
    const result = entry.waitFor(
      accepts(before) ? (state) => state !== before && accepts(state) : accepts,
      { hold: true, signal },
    );

    if (!join && entry.cell$.peek().state === record) {
      // Taking the hold may have already started a marked entry's refresh.
      if (before.status === "error") entry.retry();
      else entry.invalidate({ inFlight });
    }

    const payload = await result;
    if (payload.status !== "success") throw payload.error;
    return payload.data;
  }

  /**
   * Warm the cache for the given arguments without surfacing the result.
   */
  prefetch(args: TArgsOrKeyed<TArgs>, options?: TResourcePrefetchOptions): Promise<void> {
    const settled = options?.force ? this.fetch(args, { inFlight: options.inFlight }) : this.ensure(args);
    return settled.then(
      () => undefined,
      () => undefined,
    );
  }

  getState(args: TArgsOrVoid<TArgs>): TResourceEntryState<TArgs, TData, TError> {
    const entry = this.getEntry(args, false);

    // Row 1 — no entry for these arguments.
    if (!entry) return IDLE_ENTRY_STATE;

    // A plain read of the stored record: no hold, so it neither counts as
    // a retention cycle nor starts the revalidation a marked entry owes.
    return buildEntryState<TArgs, TData, TError>(entry.keyedArgs.value, entry.peek());
  }

  reset(): void {
    // Iterate a snapshot: completing an entry can re-create one in the live map.
    for (const entry of [...this._cache.values()]) {
      entry.complete();
    }
  }

  // ==================== Private ====================

  private _warnStreamPatch = (): void => {
    if (this._streamPatchWarned) return;
    this._streamPatchWarned = true;
    console.warn(
      `[rxt] createPatch() on resource "${this._key ?? "<unnamed>"}" while its query stream is open: `
      + "every emission rebases over active patches, and a committed patch dissolves into the next "
      + "emission's data. Set `allowStreamPatches: true` on the resource to acknowledge this and "
      + "suppress the warning.",
    );
  };

  private async _load(keyed: TKeyed<TArgs>, signal?: AbortSignal): Promise<TData> {
    const entry = this._buildEntry(keyed);
    // A synchronous stream can deliver several values before start() returns.
    const result = entry.waitFor(Predicate.isSettled, { hold: true, signal });
    this._registerEntry(entry);
    const payload = await result;
    if (payload.status !== "success") throw payload.error;
    return payload.data;
  }

  private _createEntry(
    keyed: TKeyed<TArgs>,
    initialState?: IQueryCacheEntryOptions<TArgs, TData>["initialState"],
  ): QueryCacheEntry<TArgs, TData> {
    const entry = this._buildEntry(keyed, initialState);
    this._registerEntry(entry);
    return entry;
  }

  private _registerEntry(entry: QueryCacheEntry<TArgs, TData>): void {
    // The producer and its hooks can re-enter the cache before start() returns.
    Batcher.run(() => {
      this._cache.set(entry.keyedArgs.key, entry);
      entry.start();
    });
    if (!entry.isCompleted) this._fireOnCacheEntryAdded(entry);
  }

  private _entryRetentionTime(keyed: TKeyed<TArgs>): IQueryCacheEntryOptions<TArgs, TData>["retentionTime"] {
    const configured = this._retentionTime;
    if (typeof configured !== "function") return configured;
    return (state) => configured(keyed.value, buildEntryState<TArgs, TData, unknown>(keyed.value, state));
  }

  private _buildEntry(
    keyed: TKeyed<TArgs>,
    initialState?: IQueryCacheEntryOptions<TArgs, TData>["initialState"],
  ): QueryCacheEntry<TArgs, TData> {
    let entry: QueryCacheEntry<TArgs, TData>;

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
        onComplete: () => {
          if (this._cache.get(keyed.key) === entry) this._cache.delete(keyed.key);
        },
      },
    );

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

  private _fireOnCacheEntryAdded(entry: QueryCacheEntry<TArgs, TData>): void {
    const onCacheEntryAdded = this._onCacheEntryAdded;
    if (!onCacheEntryAdded) return;

    const $cacheDataLoaded = entry.waitFor(Predicate.isSuccess).then((payload) => payload.data!);
    void $cacheDataLoaded.catch(() => {});

    const ctx = { entry, $cacheDataLoaded, $cacheEntryRemoved: entry.$completed };
    try {
      const result = untracked(() => onCacheEntryAdded(entry.keyedArgs.value, ctx));
      void Promise.resolve(result).catch(() => {});
    } catch {
      // Lifecycle errors do not affect the query.
    }
  }
}

export default Resource;
