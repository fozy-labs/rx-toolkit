import { MAX_TIMEOUT_DELAY, PromiseResolver } from "@/common/utils";
import type { ICacheEntryOptions } from "@/query/types";
import { ComputedNode, DISPOSED } from "@/signals/base/core";
import { untracked } from "@/signals/base/untracked";
import { StateNode } from "@/signals/signals/State";

import { Retainer } from "./Retainer";

export class HeldComputed<T> extends ComputedNode<T> {
    private _release: (() => void) | null = null;

    constructor(
        source: StateNode<T>,
        key: string,
        private readonly _hold: () => () => void,
    ) {
        super(() => source.get(), undefined, key);
    }

    override _onObserved(): void {
        if ((this._flags & DISPOSED) !== 0) return;
        // Hold first: `onActive` may write the source (start a run). The links
        // super makes then validate against the new version, so the first
        // observer reads the state after it. A throwing hold rolls its count
        // back (Retainer) and leaves the node unobserved (Producer._subscribe).
        this._release = this._hold();
        super._onObserved();
    }

    override _onUnobserved(): void {
        // Unlink first: `onMelting` and the retention policy run on a node
        // nobody observes any more.
        super._onUnobserved();
        const release = this._release;
        this._release = null;
        release?.();
    }

    dispose(): void {
        this._disposeNode();
    }
}

// ==================== CacheEntry ====================

/**
 * Internal reactive container wrapping a Signal state, with a Retainer and Computed
 */
export class CacheEntry<TState> {
    readonly state$;
    readonly value$;
    readonly obs;

    private readonly _completed = new PromiseResolver<void>();
    private readonly _retainer;
    private readonly _held;

    constructor(initialState: TState, options: ICacheEntryOptions<TState>) {
        this.state$ = new StateNode<TState>(initialState, {
            key: options.devtoolsKey,
            beforeDevtoolsPush: options.beforeDevtoolsPush,
        });

        this._retainer = new Retainer({
            retentionTime: () => untracked(() => this._resolveRetentionTime(options.retentionTime)),
            key: options.devtoolsKey,
            onActive: () => untracked(() => options.onActive()),
            onMelting: () => untracked(() => options.onMelting()),
            onExpire: () => this.complete(),
        });
        this._held = new HeldComputed(this.state$, options.devtoolsKey, () => this._retainer.hold());
        this.obs = this._held.obs;

        const read = (): TState => this._held.get();
        this.value$ = Object.assign(read, {
            obs: this._held.obs,
            get: read,
            peek: (): TState => this.state$.peek(),
        });
    }

    get $completed() {
        return this._completed.promise;
    }

    get isCompleted(): boolean {
        return this._completed.isSettled;
    }

    get isMelting(): boolean {
        return this._retainer.isMelting;
    }

    get isActive(): boolean {
        return !this.isCompleted && !this.isMelting;
    }

    holdManually(): () => void {
        return this._retainer.hold();
    }

    holdTime(ms: number): void {
        this._retainer.holdTime(ms);
    }

    peek(): TState {
        return this.state$.peek();
    }

    set(state: TState, actionName?: string): void {
        if (this.isCompleted) return;
        this.state$.set(state, actionName);
    }

    /** Explicit cleanup */
    complete(): void {
        if (this.isCompleted) return;
        this._retainer.dispose();
        this._completed.resolve();
        this.state$.dispose();
        this._held.dispose();
    }

    // ==================== Private ====================

    private _resolveRetentionTime(retentionTime: ICacheEntryOptions<TState>["retentionTime"]): number | null {
        return normalizeRetentionTime(typeof retentionTime === "function" ? retentionTime(this.peek()) : retentionTime);
    }
}

function normalizeRetentionTime(value: number | false): number | null {
    if (value === false) return null;
    if (typeof value !== "number" || Number.isNaN(value)) {
        console.warn(`[CacheEntry] retentionTime must be a number or false, got ${String(value)}: evicting at once.`);
        return 0;
    }
    if (value > MAX_TIMEOUT_DELAY) return null;
    if (value < 0) return 0;
    return value;
}
