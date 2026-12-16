import { PromiseResolver } from "@/common/utils";
import { ComputedNode, DISPOSED } from "@/signals/base/core";
import { untracked } from "@/signals/base/untracked";
import { StateNode } from "@/signals/signals/State";

import { Awaiter } from "./Awaiter";
import { Retainer } from "./Retainer";

import type { TWaitForOptions } from "@/query/types";
import type { SignalLifecycleHook, TBeforeDevtoolsPushFn } from "@/signals/types";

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

  private _isCompleted = false;
  private _completed?: PromiseResolver<void>;
  private readonly _retainer;
  private readonly _held;
  private readonly _onComplete?: () => void;
  private readonly _awaiter = new Awaiter<TState>();

  constructor(initialState: TState, options: {
    hooks?: SignalLifecycleHook<TState>[];
    onActive?: () => void;
    onMelting?: () => void;
    onComplete?: () => void;
    retentionTime: number | false | ((state: TState) => number | false);
    devtoolsKey: string;
    beforeDevtoolsPush?: TBeforeDevtoolsPushFn<TState>;
  }) {
    this._onComplete = options.onComplete;
    this.state$ = new StateNode<TState>(initialState, {
      key: options.devtoolsKey,
      beforeDevtoolsPush: options.beforeDevtoolsPush,
      hooks: [this._awaiter.getHook(), ...(options.hooks ?? [])],
    });

    this._retainer = new Retainer({
      retentionTime: () => untracked(() => {
        const { retentionTime } = options;
        return typeof retentionTime === "function" ? retentionTime(this.peek()) : retentionTime;
      }),
      key: options.devtoolsKey,
      onActive: () => untracked(() => options.onActive?.()),
      onMelting: () => untracked(() => options.onMelting?.()),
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

  get $completed(): Promise<void> {
    if (!this._completed) {
      this._completed = new PromiseResolver<void>();
      if (this.isCompleted) this._completed.resolve();
    }
    return this._completed.promise;
  }

  get isCompleted(): boolean {
    return this._isCompleted;
  }

  get isMelting(): boolean {
    return this._retainer.isMelting;
  }

  get isActive(): boolean {
    return !this.isCompleted && !this.isMelting;
  }

  /** Briefly activate an idle entry and restart its retention timer. */
  nudge(): void {
    if (!this.isMelting || this.isCompleted) return;
    const release = this._retainer.hold();
    release();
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

  waitFor(predicate: (state: TState) => boolean, options?: TWaitForOptions): Promise<TState> {
    return this._awaiter.waitFor(this, predicate, options);
  }

  set(state: TState, actionName?: string): void {
    if (this.isCompleted) return;
    this.state$.set(state, actionName);
  }

  /** Explicit cleanup */
  complete(): void {
    if (this.isCompleted) return;
    this._retainer.dispose();
    this._isCompleted = true;
    this._completed?.resolve();
    try {
      if (this._onComplete) untracked(this._onComplete);
    } finally {
      this.state$.dispose();
      this._held.dispose();
    }
  }
}
