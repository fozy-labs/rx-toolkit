import { isObservable } from "rxjs";

import { assertUnreachable } from "@/common/utils";
import { Batcher } from "@/signals";
import { untracked } from "@/signals/base/untracked";

import { EmptyStreamError, PreMappedError } from "../errors";
import { Machine } from "../machine/Machine";
import { pendingEntryPayload } from "../machine/machine-helpers";

import { CacheEntry } from "./CacheEntry";
import { QueryRun } from "./QueryRun";

import type { TMachine } from "../machine/Machine";
import type { MachineBase } from "../machine/MachineBase";
import type { MachineInvalidating } from "../machine/MachineInvalidating";
import type { MachinePending } from "../machine/MachinePending";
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
import type { Observable } from "rxjs";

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
  /** Suppresses the initial request. A stale entry loads on its first hold. */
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

    if (!options.initialState) {
      const machine = this.getMachine();
      if (machine.status === "pending") this._runQuery(machine);
    }
  }

  invalidate(opts?: TInvalidateOptions, actionName?: string): void {
    if (this._beforeInvalidate?.() === false) {
      return;
    }

    const policy = opts?.inFlight ?? this._invalidateInFlight;

    let machine = this.getMachine();
    let isAborted = false;
    const { payload } = machine.state;

    if (Machine.isRunning(machine)) {
      switch (policy) {
        case "trail": {
          if (payload.isStale) return;
          machine
            .markStale()
            .commit(actionName ?? "[rxt] Invalidate: Mark running query as stale");
          return;
        }
        case "join":
          return;
        case "cancel":
          machine = machine.abort();
          isAborted = true;
          break;
        default:
          assertUnreachable(policy);
      }
    }

    if (this.isActive) {
      if (machine.status !== "invalidating" && machine.status !== "pending") {
        machine = machine.invalidate();
      }

      this._runQuery(machine.unmarkStale(), actionName ?? "[rxt] Invalidating...");
      return;
    }

    // Inactive case.
    // Already stale => noop (don't forget commit aborted)
    if (payload.isStale) {
      if (isAborted) machine.commit(actionName ?? "[rxt] Invalidate: abort inactive query");
      return;
    }
    machine
      .markStale()
      .commit(actionName ?? "[rxt] Invalidate: Mark inactive query as stale");
  }

  /**
   * Re-execute the query after a failure
   */
  retry(actionName?: string): boolean {
    if (this.isCompleted) return false;
    const machine = this.getMachine();

    if (machine.status !== "error" && machine.status !== "invalidate-error") {
      console.warn(`[rxt] Retry called in invalid state: ${machine.status}`);
      return false;
    }

    this._runQuery(machine.retry(), actionName ?? "[rxt] Retry");
    return true;
  }

  // TODO: Тут проверить внутренности и _onStreamPatch
  /** Create an optimistic patch. Returns null if state has no data. */
  createPatch(patchFn: (data: TData) => void, actionName?: string): IPatchHandle | null {
    const machine = this.getMachine();

    if (!Machine.hasData(machine)) {
      console.warn(`[rxt] createPatch() called in invalid state: ${machine.status}`);
      return null;
    }

    const onSettle = () => {
      const current = this.getMachine();
      if (Machine.hasData(current) && current.patchState) {
        const finished = current.finishPatch();
        finished.commit("[rxt] Patch-settled");
        // A patch may predate the current stream. Let its next emission restore the base.
        if (finished.violated && !finished.state.inFlight?.isStreamReceived) this.invalidate();
      }
    };

    const { machine: newMachine, handle } = machine.createPatch(patchFn, onSettle);

    newMachine.commit(actionName ?? "[rxt] Patch");

    if (newMachine.state.inFlight?.isStreamReceived) this._onStreamPatch?.();

    return handle;
  }

  getMachine(): TMachine<TArgs, TData> {
    return Machine.of(this.peek(), this._setMachine);
  }

  override complete(): void {
    this.peek().inFlight?.abortController.abort();
    super.complete();
  }
  // ==================== Protected ====================

  private _onActive(): void {
    const { payload, inFlight } = this.peek();
    if (payload.isStale && !inFlight) this.invalidate();
  }

  // ==================== Private ====================

  /**
   * The single normalization boundary shared by the promise and stream
   * failure paths: a raw rejection becomes the api's TError exactly here. An
   * error arriving in a {@link PreMappedError} envelope already passed
   * `mapError` at an upstream entry's boundary (a projection run re-surfacing its
   * wrapped resource's rejection) — it is unwrapped instead of being mapped
   * a second time.
   */
  private _normalizeError(error: unknown): unknown {
    if (error instanceof PreMappedError) return error.error;
    return this._mapError ? this._mapError(error) : error;
  }

  private _settle(machine: MachineBase<TArgs, TData>, actionName: string): void {
    Batcher.run(() => {
      machine.commit(actionName);
      if (machine.state.payload.isStale) this.invalidate();
    });
  }

  private readonly _setMachine = (machine: MachineBase<TArgs, TData>, actionName?: string): void => {
    super.set(machine.state, actionName);
  };

  private _fireOnQueryStarted(signal: AbortSignal, isStream: boolean): QueryRun<TArgs, TData> | undefined {
    const onQueryStarted = this._onQueryStarted;
    if (!onQueryStarted) return;

    const run = new QueryRun(this, signal, isStream);
    try {
      const result = untracked(() => onQueryStarted(this.keyedArgs.value, run.context));
      void Promise.resolve(result).catch(() => {});
    } catch {
      // Lifecycle errors do not affect the query.
    }
    return run;
  }

  /**
   * The query phase of a run: call the queryFn and settle the run from its result.
   */
  private _runQuery(
    runningMachine: MachinePending<TArgs, TData> | MachineInvalidating<TArgs, TData>,
    actionName?: string,
  ): void {
    const controller = new AbortController();

    runningMachine
      .start({ isStreamReceived: false, abortController: controller })
      .commit(actionName);
    if (controller.signal.aborted) return;

    let result: Promise<TData> | Observable<TData>;
    try {
      result = untracked(() => this._queryFn(this.keyedArgs, controller.signal));
    } catch (error) {
      result = Promise.reject(error);
    }

    if (isObservable(result)) {
      const run = this._fireOnQueryStarted(controller.signal, true);
      // The query may have synchronously patched, invalidated or replaced this run.
      const machine = this.getMachine();
      if (controller.signal.aborted || machine.state.inFlight?.abortController !== controller) return;
      if (machine.status !== "pending" && machine.status !== "invalidating") return;
      machine.start({ isStreamReceived: true, abortController: controller }).commit("[rxt] Stream opened");
      if (!controller.signal.aborted) untracked(() => this._subscribeStream(result, controller, run));
      return;
    }

    const run = this._fireOnQueryStarted(controller.signal, false);
    // Two handlers, not `.then().catch()`:
    //      a throw while settling is not a failure of this run.
    result.then(
      (data) => {
        if (controller.signal.aborted) return;

        const machine = this.getMachine();

        switch (machine.status) {
          case "pending":
            this._settle(machine.success(data), "[rxt] Query loaded");
            break;
          case "invalidating":
            this._settle(machine.rebase(data), "[rxt] Query invalidated");
            break;
          case "error":
          case "invalidate-error":
          case "success":
            console.warn(`[rxt] Receive data in unexpected state: ${machine.status}`);
            break;
          default:
            assertUnreachable(machine);
        }
        run?.next(data);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;

        const machine = this.getMachine();

        if (machine.status !== "pending" && machine.status !== "invalidating") {
          console.warn(`[rxt] Receive error in unexpected state: ${machine.status}`);
          return;
        }

        this._settle(machine.fail(this._normalizeError(error)), "[rxt] Query error");
        run?.reject(error);
      },
    );
  }

  private _subscribeStream(
    stream: Observable<TData>,
    controller: AbortController,
    run?: QueryRun<TArgs, TData>,
  ): void {
    let hasEmitted = false;

    const subscription = stream.subscribe({
      next: (data) => {
        if (controller.signal.aborted) return;
        hasEmitted = true;

        const machine = this.getMachine();
        if (machine.state.inFlight?.abortController !== controller) return;
        run?.next(data);

        switch (machine.status) {
          case "pending":
            machine.success(data).commit("[rxt] Stream emit data");
            return;
          case "invalidating":
          case "success": {
            const next = machine.status === "invalidating" ? machine.rebase(data) : machine.next(data);
            Batcher.run(() => {
              next.commit("[rxt] Stream emit data");
              if (next.violated) this.invalidate();
            });
            return;
          }
          case "error":
          case "invalidate-error":
            console.warn(`[QueryCacheEntry] received stream data in unexpected state: ${machine.status}`);
            return;
          default:
            assertUnreachable(machine);
        }
      },
      error: (error: unknown) => {
        if (controller.signal.aborted) return;
        const machine = this.getMachine();
        if (!Machine.isRunning(machine) || machine.state.inFlight.abortController !== controller) return;
        run?.reject(error);
        this._settle(machine.fail(this._normalizeError(error)), "[rxt] Stream error");
      },
      complete: () => {
        if (controller.signal.aborted) return;
        const machine = this.getMachine();
        if (!Machine.isRunning(machine) || machine.state.inFlight.abortController !== controller) return;
        if (!hasEmitted) {
          const error = new EmptyStreamError();
          run?.reject(error);
          this._settle(machine.fail(this._normalizeError(error)), "[rxt] Stream empty");
        } else {
          run?.complete();
          this._settle(machine.closeStream(), "[rxt] Stream complete");
        }
      },
    });

    const listener = () => subscription.unsubscribe();
    subscription.add(() => {
      controller.signal.removeEventListener("abort", listener);
      run?.teardown();
    });
    if (controller.signal.aborted) subscription.unsubscribe();
    else if (!subscription.closed) controller.signal.addEventListener("abort", listener, { once: true });
  }
}
