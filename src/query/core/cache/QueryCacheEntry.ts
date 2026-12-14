import { isObservable, type Observable, type Subscription } from "rxjs";



import { assertUnreachable, reportUnhandledError } from "@/common/utils";
import type { IPatchHandle, IQueryCacheEntry, IQueryCacheEntryOptions, TErrorContext, TInFlightPolicy, TInvalidateOptions, TKeyed, TMapError, TQueryEntryState } from "@/query/types";
import { Batcher } from "@/signals";
import { untracked } from "@/signals/base/untracked";



import { abortReason } from "../../lib/abortReason";
import { CacheEntryRemovedError, EmptyStreamError, PreMappedError } from "../errors";
import { Machine } from "../machine/Machine";
import { isDataState, pendingEntryPayload } from "../machine/machine-helpers";
import type { MachineBase } from "../machine/MachineBase";



import { CacheEntry } from "./CacheEntry";


export class QueryCacheEntry<TArgs, TData>
    extends CacheEntry<TQueryEntryState<TArgs, TData>>
    implements IQueryCacheEntry<TArgs, TData>
{
    readonly keyedArgs: TKeyed<TArgs>;

    private readonly _queryFn: (keyedArgs: TKeyed<TArgs>, signal: AbortSignal) => Promise<TData> | Observable<TData>;
    private readonly _mapError: TMapError;
    private readonly _onStreamPatch: (() => void) | undefined;
    private readonly _invalidateInFlight: TInFlightPolicy;
    private readonly _beforeInvalidate: (() => boolean | void) | undefined;

    constructor(options: IQueryCacheEntryOptions<TArgs, TData>) {
        const initial = options.initialState;
        const initialState: TQueryEntryState<TArgs, TData> =
            initial?.status === "success"
                ? {
                      payload: { ...initial, updatedAt: initial.updatedAt ?? Date.now(), error: null, patchState: null },
                      inFlightMeta: null,
                  }
                : {
                      payload: {
                          ...pendingEntryPayload<TArgs, TData>(initial ? initial.args : options.keyedArgs.value),
                          isStale: initial?.isStale ?? false,
                      },
                      inFlightMeta: null,
                  };

        const devtoolsKey = options.resourceKey
            ? `${options.resourceKey}:${options.keyedArgs.key}`
            : options.keyedArgs.key;

        super(initialState, {
            retentionTime: options.retentionTime,
            devtoolsKey,
            beforeDevtoolsPush: options.beforeDevtoolsPush,
            onActive: () => this._onActive(),
            onMelting: () => this._onMelting(),
        });

        this.keyedArgs = options.keyedArgs;
        this._queryFn = options.queryFn;
        this._mapError = options.mapError ?? ((error) => error);
        this._onStreamPatch = options.onStreamPatch;
        this._invalidateInFlight = options.invalidateInFlight ?? "cancel";
        this._beforeInvalidate = options.beforeInvalidate;

        if (!options.initialState) {
            this._execute();
        }
    }

    invalidate(opts?: TInvalidateOptions, actionName?: string): void {
        if (this._beforeInvalidate?.() === false) {
            return;
        }

        const policy = opts?.inFlight ?? this._invalidateInFlight;

        let machine = this.getMachine();
        const { inFlightMeta, payload } = machine.state;

        if (inFlightMeta !== null) {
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
                    machine = machine
                        .abort();
                    break;
                default:
                    assertUnreachable(policy);
            }
        }

        if (this.isActive) {
            if (machine.status !== "invalidating" && machine.status !== "pending") {
                machine = machine.invalidate();
            }

            machine
                .unmarkStale()
                .commit(actionName ?? "[rxt] Invalidating...");

            this._runQuery();
            return;
        }

        // Inactive case
        machine
            .markStale()
            .commit(actionName ?? "[rxt] Invalidate: Mark inactive query as stale");
    }

    /**
     * Re-execute the query after a failure
     */
    retry(): void {
        const machine = this.getMachine();

        if (machine.status !== "error" && machine.status !== "invalidate-error") {
            console.warn(`[QueryCacheEntry] retry() called in invalid state: ${machine.status}`);
            return;
        }

        machine.retry().commit("[rxt] Retry");
        this._execute();
    }

    /** Create an optimistic patch. Returns null if state has no data. */
    createPatch(patchFn: (data: TData) => void): IPatchHandle | null {
        const machine = this._machine;

        if (
            machine.status !== "success" &&
            machine.status !== "invalidating" &&
            machine.status !== "invalidate-error"
        ) {
            console.warn(`[QueryCacheEntry] createPatch() called in invalid state: ${machine.status}`);
            return null;
        }

        const onSettle = () => {
            const current = this._machine;
            if (
                (current.status === "success" ||
                    current.status === "invalidating" ||
                    current.status === "invalidate-error") &&
                current.patchState
            ) {
                const finished = current.finishPatch();
                this._setMachine(finished, "patch-settled");
                this._rerunOnDiscardedData(finished);
            }
        };

        const { machine: newMachine, handle } = machine.createPatch(patchFn, onSettle);

        this._setMachine(newMachine, "patch");

        // While a query stream is open, incoming emissions rebase over the patch
        // — let the owner surface that (e.g. the resource's one-time warning).
        if (this._isStreamOpen) this._onStreamPatch?.();

        return handle;
    }

    /**
     * Resolve as soon as the entry holds data (whether freshly loaded or already
     * cached / being invalidated), and reject on a terminal `error`. Used by
     * {@link Resource.ensure} / {@link Resource.prefetch}.
     *
     * Stale data (invalidating / invalidate-error) resolves immediately — the caller
     * gets whatever is available without waiting for a background invalidation.
     *
     * @experimental Low-level primitive backing the imperative fetch API; may
     *   change before stabilization.
     * @param signal - Detaches the caller when aborted: the promise rejects with
     *   the signal's reason. The query itself is untouched and is only torn down
     *   by retention GC once no consumer remains.
     */
    whenLoaded(signal?: AbortSignal): Promise<TData> {
        return this._awaitState(
            (state) => {
                if (isDataState(state)) return { kind: "data", data: state.data };
                if (state.status === "error") return { kind: "error", error: state.error };
                return null;
            },
            { keepalive: true, signal },
        );
    }

    /**
     * Resolve when the entry settles with fresh data (`success`), rejecting on
     * `error` / `invalidate-error`. Unlike {@link whenLoaded}, transient stale data
     * (pending / invalidating) is awaited rather than resolved. Used by
     * {@link Resource.fetch} (which always (re)starts a run before awaiting).
     *
     * @experimental Low-level primitive backing the imperative fetch API; may
     *   change before stabilization.
     * @param signal - See {@link whenLoaded}.
     */
    whenFetched(signal?: AbortSignal): Promise<TData> {
        return this._awaitState((state) => this._settleQueryOutcome(state), { keepalive: true, signal });
    }

    getMachine(): Machine<TArgs, TData> {
        return Machine.of(this.peek(), this._setMachine);
    }

    _fetch(policy: TInFlightPolicy, signal?: AbortSignal): Promise<TData> {
        const status = this._machine.status;
        const isRunPending = this._isInFlight && !(this._revalidateInRun && status === "success");

        if (isRunPending) {
            if (policy === "join") return this.whenFetched(signal);
            this.invalidate({ inFlight: policy });
            if (policy === "cancel") return this.whenFetched(signal);
            return this._whenRevalidated(signal);
        }

        // Nothing is pending: a failure is retried, anything else invalidated
        // — held by the wait below, the mark turns into the run at once.
        if (status === "error") {
            this.retry();
        } else {
            this.invalidate({ inFlight: policy });
        }
        return this.whenFetched(signal);
    }

    /**
     * @internal Resolve with the outcome of the first settled state the entry
     * reaches while it owes no revalidation — rejecting on `error` /
     * `invalidate-error` like {@link whenFetched}. Settled states seen while
     * a mark stands belong to a run the mark does not trust (a trailed run:
     * a stream's emissions while it is still open, the run's own settle) and
     * are skipped; the answer is the run the mark turns into.
     *
     * The wait holds the entry, so the mark turns into its run the moment the
     * trailed run leaves flight — even on an entry nobody else holds — and
     * the hold lasts until that run settles. Without a mark it is
     * {@link whenFetched}.
     */
    _whenRevalidated(signal?: AbortSignal): Promise<TData> {
        return this._awaitState((state) => (this._isInvalidated ? null : this._settleQueryOutcome(state)), {
            keepalive: true,
            signal,
        });
    }

    /**
     * Promise resolving on the first data the entry ever holds (surviving an
     * initial error + retry), rejecting only if the entry is removed beforehand.
     * Backs the `$cacheDataLoaded` lifecycle context.
     */
    whenFirstLoaded(): Promise<TData> {
        return this._firstLoaded;
    }

    /**
     * Resolve/reject with the outcome of the entry's next settled state — the
     * same transitions as {@link whenFetched}, but without a keepalive
     * subscription, so the caller owns the entry's lifecycle. Backs `Command.execute`.
     *
     * Entry-removal rejections (`CacheEntryRemovedError` from an eviction by a
     * newer execute or a `reset()`) pass through `mapError` here: this promise
     * feeds the typed `TTriggerResult` envelope, whose `error` is declared as
     * `TError`, so an unmapped escape would break that contract at runtime.
     */
    currentResult(): Promise<TData> {
        const result = this._awaitState((state) => this._settleQueryOutcome(state), {
            keepalive: false,
            mapRemoval: true,
        });
        // Suppress "nobody awaited" unhandled rejections (the promise may never be read).
        void result.catch(() => {});
        return result;
    }

    /** Abort any in-flight request before completing the entry. */
    override complete(): void {
        this._abortRun();
        // Completing the state stream rejects all pending waiters with CacheEntryRemovedError.
        super.complete();
        this._notifyActivity();
    }

    private readonly _setMachine = (machine: MachineBase<TArgs, TData>, actionName?: string): void => {
        try {
            this.set(machine.state, actionName);
        } catch (error) {
            reportUnhandledError(error);
        }
    };

    // ==================== Protected ====================

    private _onActive(): void {
        this._maybeRevalidate();
        this._notifyActivity();
    }

    private _onMelting(): void {
        this._notifyActivity();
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
        return this._mapError(error, this._errorContext());
    }

    private _execute(): void {
        const machine = this.getMachine();

        switch (machine.status) {
            case "success":
            case "invalidate-error":
                machine.invalidate().commit("[rxt] Machine revalidate");
                break;
            case "pending":
            case "invalidating":
                break;
            case "error":
                return;
            default: {
                assertUnreachable(machine);
            }
        }

        this._runQuery();
    }

    private _settle(machine: MachineBase<TArgs, TData>, actionName: string): void {
        Batcher.run(() => {
            machine.commit(actionName);
            if (machine.state.payload.isStale) this.invalidate();
        });
    }

    /**
     * The query phase of a run: call the queryFn and settle the run from its result.
     *
     * The queryFn and a stream's subscription run synchronously inside whatever
     * started the run — `clutch.switch()` in an effect, `getEntry$(args, true)`
     * in a computed — so they run untracked: their signal reads belong to no
     * caller.
     */
    private _runQuery() {
        const controller = new AbortController();

        const result = untracked(() => this._queryFn(this.keyedArgs, controller.signal));

        if (isObservable(result)) {
            untracked(() => this._subscribeStream(result, controller));
            return result;
        }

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
            },
            (error: unknown) => {
                if (controller.signal.aborted) return;

                const machine = this.getMachine();

                if (machine.status !== "pending" && machine.status !== "invalidating") {
                    console.warn(`[rxt] Receive error in unexpected state: ${machine.status}`);
                    return;
                }

                this._settle(machine.fail(error), "[rxt] Query error");
            },
        );

        return result;
    }

    private _subscribeStream(stream: Observable<TData>, controller: AbortController): void {
        let hasEmitted = false;

        const listener = () => subscription.unsubscribe();
        const removeListener = () => controller.signal.removeEventListener("abort", listener);

        const subscription = stream.subscribe({
            next: (data) => {
                if (controller.signal.aborted) return;
                hasEmitted = true;

                const machine = this.getMachine();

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
                removeListener();
                if (controller.signal.aborted) return;
                const machine = this.getMachine();
                if (machine.state.inFlightMeta?.abortController !== controller) return;
                this._settle(machine.fail(this._normalizeError(error)), "[rxt] Stream error");
            },
            complete: () => {
                removeListener();
                if (controller.signal.aborted) return;
                const machine = this.getMachine();
                if (machine.state.inFlightMeta?.abortController !== controller) return;
                if (!hasEmitted) {
                    this._settle(machine.fail(this._normalizeError(new EmptyStreamError())), "[rxt] Stream empty");
                } else {
                    this._settle(machine.closeStream(), "[rxt] Stream complete");
                }
            },
        });

        if (controller.signal.aborted) {
            subscription.unsubscribe();
            return;
        }

        controller.signal.addEventListener("abort", listener, { once: true });
    }
}
