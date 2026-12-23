import { assertUnreachable, PromiseResolver, shallowEqual } from "@/common/utils";
import { Batcher } from "@/signals";
import { untracked } from "@/signals/base/untracked";

import { abortReason } from "../../lib/abortReason";
import { EmptyStreamError, PreMappedError } from "../errors";
import { Machine } from "../machine/Machine";

import { CacheEntry } from "./CacheEntry";
import { QueryActions } from "./queryActions";

import type { TFlight, TRunningRecord } from "../machine/Machine";
import type { IQueryCacheEntryOptions, TPendingRecord, TQueryRecord } from "./types";
import type {
  IPatchHandle,
  IQueryCacheEntry,
  TInFlightPolicy,
  TInvalidateOptions,
  TKeyed,
  TQueryEntryState,
  TQueryFnResult,
} from "@/query/types";
import type { Observable, Subscription } from "rxjs";

type TQueryEvent<TData>
  = | { type: "next"; data: TData }
    | { type: "error"; error: unknown }
    /** `data` is the last value of the stream. */
    | { type: "complete"; data: TData };

type TSettleRun<TData> = (event: TQueryEvent<TData>, isOpen: boolean) => void;

export class QueryCacheEntry<TArgs, TData>
  extends CacheEntry<
    TQueryRecord<TData>,
    TQueryEntryState<TArgs, TData>
  >
  implements IQueryCacheEntry<TArgs, TData> {
  readonly keyedArgs: TKeyed<TArgs>;

  private readonly _queryFn: IQueryCacheEntryOptions<TArgs, TData>["queryFn"];
  private readonly _onQueryStarted: IQueryCacheEntryOptions<TArgs, TData>["onQueryStarted"];
  private readonly _mapError: IQueryCacheEntryOptions<TArgs, TData>["mapError"];
  private readonly _onStreamPatch: (() => void) | undefined;
  private readonly _beforeInvalidate: (() => boolean | void) | undefined;
  private readonly _invalidateInFlight: TInFlightPolicy;

  constructor(options: IQueryCacheEntryOptions<TArgs, TData>) {
    const { keyedArgs } = options;

    const devtoolsKey = options.devtoolsKeyPrefix
      ? `${options.devtoolsKeyPrefix}:${keyedArgs.key}`
      : keyedArgs.key;

    super(Machine.create(options.initialState), {
      select: (record, previous) => {
        const next = QueryCacheEntry._toEntryState<TArgs, TData>(keyedArgs.value, record);
        return previous && shallowEqual(previous, next) ? previous : next;
      },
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

    this.keyedArgs = keyedArgs;
    this._queryFn = options.queryFn;
    this._onQueryStarted = options.onQueryStarted;
    this._mapError = options.mapError;
    this._onStreamPatch = options.onStreamPatch;
    this._invalidateInFlight = options.invalidateInFlight ?? "cancel";
    this._beforeInvalidate = options.beforeInvalidate;
  }

  start(): void {
    if (this.isCompleted) return;
    const record = this._peek();
    if (!Machine.isIdle(record)) return;
    this._runQuery((flight) => Machine.start(record, flight));
  }

  invalidate(opts?: TInvalidateOptions, actionName?: string): void {
    if (this._beforeInvalidate?.() === false) {
      return;
    }

    const policy = opts?.inFlight ?? this._invalidateInFlight;

    const record = this._peek();

    if (Machine.isRunning(record)) {
      switch (policy) {
        case "trail":
          if (!record.isStale) this.set(Machine.markStale(record), actionName ?? QueryActions.markRunningStale);
          return;
        case "join":
          return;
        case "cancel":
          break;
        default:
          assertUnreachable(policy);
      }
    }

    if (this.isActive) {
      this._runQuery((flight) => Machine.invalidate(record, flight), actionName ?? QueryActions.invalidating);
      return;
    }

    if (Machine.isRunning(record)) {
      this._replaceRun(Machine.cancel(record), actionName ?? QueryActions.abortInactive);
      return;
    }

    if (!record.isStale) this.set(Machine.markStale(record), actionName ?? QueryActions.markInactiveStale);
  }

  retry(actionName?: string): boolean {
    if (this.isCompleted) return false;
    const record = this._peek();

    if (!Machine.canRetry(record)) {
      console.warn(`[rxt] Retry called in invalid state: ${this.peek().status}`);
      return false;
    }

    this._runQuery((flight) => Machine.retry(record, flight), actionName ?? QueryActions.retry);
    return true;
  }

  createPatch(patchFn: (data: TData) => void, actionName?: string): IPatchHandle | null {
    const record = this._peek();

    if (!Machine.hasData(record)) {
      console.warn(`[rxt] createPatch() called in invalid state: ${this.peek().status}`);
      return null;
    }

    const { record: next, id } = Machine.createPatch(record, patchFn);
    this.set(next, actionName ?? QueryActions.patch);

    if (next.isStream) this._onStreamPatch?.();

    return {
      commit: () => this._settlePatch(id, "committed"),
      abort: () => this._settlePatch(id, "aborted"),
    };
  }

  peek() {
    return this.cell$.peek().value;
  }

  private _peek() {
    return this.cell$.peek().state;
  }

  override complete(): void {
    const { abortController } = this._peek();
    try {
      super.complete();
    } finally {
      abortController?.abort();
    }
  }

  // ==================== Private ====================

  /** Project the internal record onto the public entry state; the query run stays private. */
  private static _toEntryState<TArgs, TData>(
    args: TArgs,
    record: TQueryRecord<TData>,
  ): TQueryEntryState<TArgs, TData> {
    const { isStale } = record;

    if (!record.hasData) {
      const { data, error, updatedAt } = record;
      // An idle record is pending outside: its owner starts it at once.
      return { status: Machine.canRetry(record) ? "error" : "pending", args, data, error, updatedAt, isStale };
    }

    const { data, updatedAt, patchState } = record;
    const base = { args, data, updatedAt, patchState, isStale };

    if (record.isPending) return { ...base, status: "invalidating", error: record.error };
    if (record.hasError) return { ...base, status: "invalidate-error", error: record.error };
    return { ...base, status: "success", error: null };
  }

  private _settlePatch(id: symbol, status: "committed" | "aborted"): void {
    const settled = Machine.settlePatch(this._peek(), id, status);
    if (!settled) return;
    this.set(settled.record, QueryActions.patchSettled);
    // A patch may predate the current stream. Let its next emission restore the base.
    if (settled.violated && !settled.record.isStream) this.invalidate();
  }

  /** The old run is aborted once the record no longer refers to it, before subscribers are notified. */
  private _replaceRun(next: TQueryRecord<TData>, actionName?: string): void {
    const { abortController } = this._peek();
    Batcher.run(() => {
      this.set(next, actionName);
      abortController?.abort();
    });
  }

  private _onActive(): void {
    const { isStale, inFlight } = this._peek();
    if (isStale && !inFlight) this.invalidate();
  }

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

  private _recordOf(abortController: AbortController): TRunningRecord<TData> | null {
    const record = this._peek();
    return !this.isCompleted && Machine.isRunning(record) && record.abortController === abortController ? record : null;
  }

  private _runQuery(enter: (flight: TFlight<TData>) => TPendingRecord<TData>, actionName?: string): void {
    const abortController = new AbortController();
    const { signal } = abortController;
    const first = new PromiseResolver<TData>();
    const all = new PromiseResolver<TData>();
    // Nobody has to wait for either promise.
    void first.promise.catch(() => {});
    void all.promise.catch(() => {});

    // Settling a promise again is a no-op.
    const settle: TSettleRun<TData> = (event, isOpen) => {
      if (event.type === "error") {
        first.reject(event.error);
        all.reject(event.error);
        return;
      }
      first.resolve(event.data);
      if (!isOpen) all.resolve(event.data);
    };
    signal.addEventListener("abort", () => settle({ type: "error", error: abortReason(signal) }, false), { once: true });

    try {
      this._replaceRun(enter({ inFlight: first.promise, abortController, isStream: false }), actionName);
    } finally {
      // A throwing subscriber must not leave a published run without its producer; one can also cancel it.
      if (this._recordOf(abortController)) {
        this._callQueryFn(abortController, settle, () => this._fireOnQueryStarted(first.promise, all.promise));
      }
    }
  }

  private _callQueryFn(abortController: AbortController, settle: TSettleRun<TData>, onStarted: () => void): void {
    let result: TQueryFnResult<TData>;
    try {
      result = untracked(() => this._queryFn(this.keyedArgs, abortController.signal));
    } catch (error) {
      result = Promise.reject(error);
    }

    if ("subscribe" in result) {
      this._openStream(abortController, settle);
      onStarted();
      if (this._recordOf(abortController)) this._subscribe(result, abortController, settle);
      return;
    }

    onStarted();
    void result.then(
      (data) => this._receive(abortController, settle, { type: "next", data }),
      (error: unknown) => this._receive(abortController, settle, { type: "error", error }),
    );
  }

  private _openStream(abortController: AbortController, settle: TSettleRun<TData>): void {
    const record = this._recordOf(abortController);
    if (!record) return;
    try {
      this.set(Machine.openStream(record), QueryActions.streamOpen);
    } catch (error) {
      this._discardRun(abortController, settle, error);
      throw error;
    }
  }

  private _subscribe(stream: Observable<TData>, abortController: AbortController, settle: TSettleRun<TData>): void {
    const { signal } = abortController;
    let last: { data: TData } | null = null;

    const subscribe = () => stream.subscribe({
      next: (data) => {
        last = { data };
        this._receive(abortController, settle, { type: "next", data });
      },
      error: (error: unknown) => this._receive(abortController, settle, { type: "error", error }),
      complete: () => this._receive(
        abortController,
        settle,
        last ? { type: "complete", data: last.data } : { type: "error", error: new EmptyStreamError() },
      ),
    });

    let subscription: Subscription;
    try {
      subscription = untracked(subscribe);
    } catch (error) {
      this._receive(abortController, settle, { type: "error", error });
      return;
    }

    const onAbort = () => subscription.unsubscribe();
    signal.addEventListener("abort", onAbort, { once: true });
    subscription.add(() => {
      signal.removeEventListener("abort", onAbort);
      settle({ type: "error", error: new DOMException("[rxt] The query run was torn down.", "AbortError") }, false);
    });
    // Synchronous emissions can cancel the run before there is a subscription to close.
    if (signal.aborted) onAbort();
  }

  private _fireOnQueryStarted(firstReceived: Promise<TData>, allReceived: Promise<TData>): void {
    const onQueryStarted = this._onQueryStarted;
    if (!onQueryStarted) return;

    const $queryFulfilled = firstReceived.then((data) => ({ data }));
    void $queryFulfilled.catch(() => {});
    const context = { entry: this, $queryFulfilled, $queryStream: { firstReceived, allReceived } };
    try {
      const result = untracked(() => onQueryStarted(this.keyedArgs.value, context));
      void Promise.resolve(result).catch(() => {});
    } catch {
      // Lifecycle errors do not affect the query.
    }
  }

  private _receive(abortController: AbortController, settle: TSettleRun<TData>, event: TQueryEvent<TData>): void {
    const record = this._recordOf(abortController);
    if (!record) {
      abortController.abort();
      return;
    }

    let isCommitted = false;
    const commit = (next: TQueryRecord<TData>, actionName: string, violated = false) => {
      // Error mapping and patch replay run user code: it may have replaced the run.
      if (!this._recordOf(abortController)) {
        abortController.abort();
        return;
      }
      Batcher.run(() => {
        this.set(next, actionName);
        isCommitted = true;
        // Settle after the write, before a trailing run or the flush can throw.
        settle(event, next.inFlight !== null);
        // A live stream carries a trailing refresh until it closes.
        if (next.inFlight ? violated : next.isStale) this.invalidate();
      });
    };

    try {
      switch (event.type) {
        case "next": {
          const received = Machine.receive(record, event.data);
          const settledAction = record.hasData ? QueryActions.invalidated : QueryActions.loaded;
          commit(received.record, record.isStream ? QueryActions.streamEmit : settledAction, received.violated);
          return;
        }
        case "error": {
          const streamAction = event.error instanceof EmptyStreamError
            ? QueryActions.streamEmpty
            : QueryActions.streamError;
          const error = this._normalizeQueryError(event.error);
          // Error mapping runs user code: it may have changed the record, for example by rolling a patch back.
          const next = Machine.fail(this._recordOf(abortController) ?? record, error);
          commit(next, record.isStream ? streamAction : QueryActions.error);
          return;
        }
        case "complete":
          commit(Machine.closeStream(record), QueryActions.streamComplete);
      }
    } catch (error) {
      if (!isCommitted) this._discardRun(abortController, settle, event.type === "error" ? event.error : error);
      console.error("[rxt] Error while settling a query.", error);
    }
  }

  private _discardRun(abortController: AbortController, settle: TSettleRun<TData>, reason: unknown): void {
    settle({ type: "error", error: reason }, false);
    const record = this._recordOf(abortController);
    if (!record) return;
    try {
      this._replaceRun(Machine.cancel(record), QueryActions.discardFailedWrite);
    } catch (cleanupError) {
      // The same hook may reject the cleanup write too.
      abortController.abort();
      console.error("[QueryCacheEntry] Failed to clear a discarded query.", cleanupError);
    }
  }
}
