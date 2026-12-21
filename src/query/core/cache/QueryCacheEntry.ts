import { assertUnreachable } from "@/common/utils";
import { Batcher } from "@/signals";

import { EmptyStreamError, PreMappedError } from "../errors";
import { Machine } from "../machine/Machine";
import { pendingEntryPayload } from "../machine/machine-helpers";

import { CacheEntry } from "./CacheEntry";
import { QueryActions } from "./queryActions";
import { QueryRun } from "./QueryRun";

import type { TStartableState } from "../machine/Machine";
import type { TQueryEvent } from "./QueryRun";
import type {
  IPatchHandle,
  IQueryCacheEntry,
  TInFlightPolicy,
  TInvalidateOptions,
  TKeyed,
  TQueryEntryState,
  TQueryFnResult,
  TQueryStartedContext,
} from "@/query/types";
import type { SignalLifecycleHook, TBeforeDevtoolsPushFn } from "@/signals/types";

export interface IQueryCacheEntryOptions<TArgs, TData> {
  keyedArgs: TKeyed<TArgs>;
  hooks?: SignalLifecycleHook<TQueryEntryState<TArgs, TData>>[];
  onActive?: () => void;
  onMelting?: () => void;
  /** Synchronously detach the entry from its owner before notifying subscribers. */
  onComplete?: () => void;
  retentionTime: number | false | ((state: TQueryEntryState<TArgs, TData>) => number | false);
  devtoolsKeyPrefix?: string;
  beforeDevtoolsPush?: TBeforeDevtoolsPushFn<TQueryEntryState<TArgs, TData>>;
  queryFn: (keyedArgs: TKeyed<TArgs>, signal: AbortSignal) => TQueryFnResult<TData>;
  onQueryStarted?: (args: TArgs, ctx: TQueryStartedContext<TArgs, TData>) => void | Promise<void>;
  mapError?: (error: unknown) => unknown;
  /** Seed the entry without a request. A stale entry loads on its first hold. */
  initialState?:
    | { status: "pending"; args: TArgs; isStale: true }
    | { status: "success"; args: TArgs; isStale: boolean; data: TData; updatedAt?: number };
  invalidateInFlight?: TInFlightPolicy;
  /** Return false to skip invalidation. */
  beforeInvalidate?: () => boolean | void;
  onStreamPatch?: () => void;
}

export class QueryCacheEntry<TArgs, TData>
  extends CacheEntry<TQueryEntryState<TArgs, TData>>
  implements IQueryCacheEntry<TArgs, TData> {
  readonly keyedArgs: TKeyed<TArgs>;

  private readonly _queryFn: IQueryCacheEntryOptions<TArgs, TData>["queryFn"];
  private readonly _onQueryStarted: IQueryCacheEntryOptions<TArgs, TData>["onQueryStarted"];
  private readonly _mapError: IQueryCacheEntryOptions<TArgs, TData>["mapError"];
  private readonly _onStreamPatch: (() => void) | undefined;
  private readonly _beforeInvalidate: (() => boolean | void) | undefined;
  private readonly _invalidateInFlight: TInFlightPolicy;

  constructor(options: IQueryCacheEntryOptions<TArgs, TData>) {
    const initial = options.initialState;
    const initialState: TQueryEntryState<TArgs, TData> = initial?.status === "success"
      ? {
        payload: { ...initial, updatedAt: initial.updatedAt ?? Date.now(), error: null, patchState: null },
        inFlight: null,
      } : {
        payload: {
          ...pendingEntryPayload(initial ? initial.args : options.keyedArgs.value),
          isStale: initial?.isStale ?? false,
        },
        inFlight: null,
      };

    const devtoolsKey = options.devtoolsKeyPrefix
      ? `${options.devtoolsKeyPrefix}:${options.keyedArgs.key}`
      : options.keyedArgs.key;

    super(initialState, {
      hooks: options.hooks,
      retentionTime: options.retentionTime,
      devtoolsKey,
      beforeDevtoolsPush: options.beforeDevtoolsPush,
      onActive: () => {
        this._onActive();
        options.onActive?.();
      },
      onMelting: options.onMelting,
      onComplete: options.onComplete,
    });

    this.keyedArgs = options.keyedArgs;
    this._queryFn = options.queryFn;
    this._onQueryStarted = options.onQueryStarted;
    this._mapError = options.mapError;
    this._onStreamPatch = options.onStreamPatch;
    this._invalidateInFlight = options.invalidateInFlight ?? "cancel";
    this._beforeInvalidate = options.beforeInvalidate;
  }

  /** Start a cold entry after its owner has registered it and attached any waiters. */
  start(): void {
    if (this.isCompleted) return;
    const state = this.peek();
    if (!Machine.canStart(state) || state.payload.status !== "pending" || state.inFlight || state.payload.isStale) return;
    this._runQuery(state);
  }

  invalidate(opts?: TInvalidateOptions, actionName?: string): void {
    if (this._beforeInvalidate?.() === false) {
      return;
    }

    const policy = opts?.inFlight ?? this._invalidateInFlight;

    const previous = this.peek();
    let state = previous;

    if (Machine.isRunning(state)) {
      switch (policy) {
        case "trail": {
          if (state.payload.isStale) return;
          super.set(Machine.markStale(state), actionName ?? QueryActions.markRunningStale);
          return;
        }
        case "join":
          return;
        case "cancel":
          if (state.inFlight instanceof QueryRun) state.inFlight.abort();
          if (this.peek().inFlight !== state.inFlight) return;
          state = Machine.abort(state);
          break;
        default:
          assertUnreachable(policy);
      }
    }

    if (this.isActive) {
      const next = Machine.canStart(state)
        ? Machine.unmarkStale(state)
        : Machine.invalidate(state);

      this._runQuery(next, actionName ?? QueryActions.invalidating);
      return;
    }

    if (state.payload.isStale) {
      if (state !== previous) super.set(state, actionName ?? QueryActions.abortInactive);
      return;
    }

    super.set(Machine.markStale(state), actionName ?? QueryActions.markInactiveStale);
  }

  /**
   * Re-execute the query after a failure
   */
  retry(actionName?: string): boolean {
    if (this.isCompleted) return false;
    const state = this.peek();

    if (!Machine.canRetry(state)) {
      console.warn(`[rxt] Retry called in invalid state: ${state.payload.status}`);
      return false;
    }

    this._runQuery(Machine.retry(state), actionName ?? QueryActions.retry);
    return true;
  }

  /** Create an optimistic patch. Returns null if state has no data. */
  createPatch(patchFn: (data: TData) => void, actionName?: string): IPatchHandle | null {
    const state = this.peek();

    if (!Machine.hasData(state)) {
      console.warn(`[rxt] createPatch() called in invalid state: ${state.payload.status}`);
      return null;
    }

    const onSettle = () => {
      const current = this.peek();
      if (Machine.hasData(current) && current.payload.patchState) {
        const finished = Machine.finishPatch(current);
        super.set(finished.state, QueryActions.patchSettled);
        // A patch may predate the current stream. Let its next emission restore the base.
        if (finished.violated && !finished.state.inFlight?.isStream) this.invalidate();
      }
    };

    const { state: next, handle } = Machine.createPatch(state, patchFn, onSettle);
    super.set(next, actionName ?? QueryActions.patch);

    if (next.inFlight?.isStream) this._onStreamPatch?.();

    return handle;
  }

  override set(state: TQueryEntryState<TArgs, TData>, actionName?: string): void {
    // A direct write can displace a run whose producer never responds.
    // Machine transitions use super.set and handle their own cancellation.
    if (this.isCompleted || state === this.peek()) return;
    const previous = this.peek().inFlight;
    if (state.inFlight) {
      if (!(previous instanceof QueryRun) || state.inFlight !== previous.view) {
        throw new TypeError("A write can only keep the current run or clear it.");
      }
      super.set({ ...state, inFlight: previous }, actionName, state);
      return;
    }
    Batcher.run(() => {
      super.set(state, actionName);
      if (previous instanceof QueryRun) previous.abort();
    });
  }

  override complete(): void {
    const run = this.peek().inFlight;
    if (run instanceof QueryRun) run.abort();
    super.complete();
  }

  // ==================== Private ====================

  private _onActive(): void {
    const { payload, inFlight } = this.peek();
    if (payload.isStale && !inFlight) this.invalidate();
  }

  /** A projection may forward a failure already mapped by its upstream entry. */
  private _normalizeQueryError(error: unknown): unknown {
    if (error instanceof PreMappedError) return error.error;
    const mapError = this._mapError;
    if (!mapError) return error;

    try {
      return mapError(error);
    } catch (mapErrorFailure) {
      console.error(
        "[rxt] mapError threw while normalizing an error; falling back to the original error.",
        mapErrorFailure,
      );
      return error;
    }
  }

  private _runQuery(state: TStartableState<TArgs, TData>, actionName?: string): void {
    const run = new QueryRun(this, this._queryFn, this._onQueryStarted, this._receive);
    const next = Machine.start(state, run);
    super.set(next, actionName);
    run.start();
  }

  private readonly _receive = (run: QueryRun<TArgs, TData>, event: TQueryEvent<TData>): void => {
    if (run.signal.aborted) return;
    // The producer or onQueryStarted may have patched, cancelled or replaced the run.
    const state = this.peek();
    if (!Machine.isRunning(state) || state.inFlight !== run) {
      run.abort();
      return;
    }

    const { isStream } = run;
    let committed = false;
    const commit = (next: TQueryEntryState<TArgs, TData>, action: string, violated = false) => {
      // Error mapping and patch replay may have replaced this run.
      if (run.signal.aborted || this.peek().inFlight !== run) {
        run.abort();
        return;
      }
      Batcher.run(() => {
        super.set(next, action);
        committed = true;
        // Settle after the write, before a trailing run or the flush can throw.
        run.committed(event);
        // A live stream carries a trailing refresh until it closes.
        if (next.inFlight ? violated : next.payload.isStale) this.invalidate();
      });
    };

    try {
      switch (event.type) {
        case "next": {
          const next = Machine.receive<TArgs, TData>(state, event.data);

          const action = isStream
            ? QueryActions.streamEmit
            : state.payload.status === "pending"
              ? QueryActions.loaded
              : QueryActions.invalidated;

          commit(next.state, action, next.violated);
          return;
        }
        case "error": {
          const action = !isStream
            ? QueryActions.error
            : event.error instanceof EmptyStreamError
              ? QueryActions.streamEmpty
              : QueryActions.streamError;

          const error = this._normalizeQueryError(event.error);
          commit(Machine.fail<TArgs, TData>(state, error), action);
          return;
        }
        case "complete":
          commit(Machine.closeStream(state), QueryActions.streamComplete);
      }
    } catch (error) {
      if (!committed) {
        run.reject(event.type === "error" ? event.error : error);
        this._discardRun(run);
      }
      console.error("[rxt] Error while settling a query.", error);
    }
  };

  /** A failed write is not a producer result. Leave the entry available for a fresh load. */
  private _discardRun(run: QueryRun<TArgs, TData>): void {
    const current = this.peek();
    if (!Machine.isRunning(current) || current.inFlight !== run) return;
    run.abort();
    const cancelled = Machine.abort(current);
    // An abort listener may have started a replacement synchronously.
    if (this.peek().inFlight !== run) return;
    try {
      super.set(Machine.markStale(cancelled), QueryActions.discardFailedWrite);
    } catch (cleanupError) {
      // The same hook may reject the cleanup write too.
      console.error("[QueryCacheEntry] Failed to clear a discarded query.", cleanupError);
    }
  }
}
