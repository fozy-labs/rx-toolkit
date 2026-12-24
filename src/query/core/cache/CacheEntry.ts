import { PromiseResolver } from "@/common/utils";
import { Batcher } from "@/signals";
import { ComputedNode, DISPOSED } from "@/signals/base/core";
import { untracked } from "@/signals/base/untracked";
import { StateNode } from "@/signals/signals/State";

import { Awaiter } from "./Awaiter";
import { Retainer } from "./Retainer";

import type { TOnEntryError } from "./types";
import type { TWaitForOptions } from "@/query/types";
import type { SignalLifecycleHook, TBeforeDevtoolsPushFn } from "@/signals/types";

// ==================== HeldComputed ====================

export class HeldComputed<T, S> extends ComputedNode<S> {
  private _release: (() => void) | null = null;

  constructor(
    source: StateNode<T>,
    key: string,
    private readonly _hold: () => () => void,
    select: (value: T) => S,
  ) {
    super(() => select(source.get()), undefined, key);
  }

  override _onObserved(): void {
    if ((this._flags & DISPOSED) !== 0) return;
    this._release = this._hold();
    super._onObserved();
  }

  override _onUnobserved(): void {
    super._onUnobserved();
    const release = this._release;
    this._release = null;
    release?.();
  }

  dispose(): void {
    this._disposeNode();
  }
}

// ==================== Cell ====================

export interface TCell<TState, SValue> {
  readonly state: TState;
  readonly value: SValue;
}

function createCellNode<TState, SValue>(
  cell: TCell<TState, SValue>,
  { devtoolsKey, beforeDevtoolsPush, hooks }: {
    devtoolsKey: string;
    beforeDevtoolsPush?: TBeforeDevtoolsPushFn<SValue>;
    hooks: SignalLifecycleHook<SValue>[];
  },
): StateNode<TCell<TState, SValue>> {
  return new StateNode(cell, {
    key: devtoolsKey,
    beforeDevtoolsPush: ({ value }, push, actionName) => {
      if (beforeDevtoolsPush) beforeDevtoolsPush(value, push, actionName);
      else push(value, actionName);
    },
    hooks: hooks.map((hook) => ({
      onChange: ({ value }, actionName) => hook.onChange?.(value, actionName),
      onDispose: () => hook.onDispose?.(),
    })),
  });
}

// ==================== CacheEntry ====================

export class CacheEntry<TState, SValue> {
  readonly cell$;
  readonly value$;
  readonly obs;

  private readonly _select;
  private readonly _retainer;
  private readonly _held;
  private readonly _onComplete?: () => void;
  private readonly _onUnhandledError?: TOnEntryError;
  private readonly _awaiter = new Awaiter<SValue>();

  private _isCompleted = false;
  private _completed?: PromiseResolver<void>;

  constructor(initialState: TState, options: {
    hooks?: SignalLifecycleHook<SValue>[];
    onActive?: () => void;
    onMelting?: () => void;
    onComplete?: () => void;
    onUnhandledError?: TOnEntryError;
    retentionTime: number | false | ((value: SValue) => number | false);
    devtoolsKey: string;
    beforeDevtoolsPush?: TBeforeDevtoolsPushFn<SValue>;
    select: (state: TState, previous: SValue | null) => SValue;
  }) {
    const { onUnhandledError } = options;
    this._onComplete = options.onComplete;
    this._onUnhandledError = onUnhandledError;
    this._select = options.select;

    this.cell$ = createCellNode<TState, SValue>(
      { state: initialState, value: options.select(initialState, null) },
      {
        devtoolsKey: options.devtoolsKey,
        beforeDevtoolsPush: options.beforeDevtoolsPush,
        hooks: [this._awaiter.getHook(), ...(options.hooks ?? [])],
      },
    );

    this._retainer = new Retainer({
      retentionTime: () => untracked(() => {
        const { retentionTime } = options;
        return typeof retentionTime === "function" ? retentionTime(this.cell$.peek().value) : retentionTime;
      }),
      onRetentionTimeError: onUnhandledError && ((error) => onUnhandledError(error, "retentionTime")),
      key: options.devtoolsKey,
      onActive: () => untracked(() => options.onActive?.()),
      onMelting: () => untracked(() => options.onMelting?.()),
      onExpire: () => this.complete(),
    });
    this._held = new HeldComputed(
      this.cell$,
      options.devtoolsKey,
      () => this._retainer.hold(),
      (cell) => cell.value,
    );
    this.obs = this._held.obs;

    const read = (): SValue => this._held.get();
    this.value$ = Object.assign(read, {
      obs: this._held.obs,
      get: read,
      peek: (): SValue => this.cell$.peek().value,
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

  waitFor(predicate: (value: SValue) => boolean, options?: TWaitForOptions): Promise<SValue> {
    return this._awaiter.waitFor(this, predicate, options);
  }

  set(state: TState, actionName?: string): void {
    if (this.isCompleted) return;
    const { state: previous, value } = this.cell$.peek();
    if (Object.is(state, previous)) return;
    this.batch(() => this.cell$.set({ state, value: this._select(state, value) }, actionName));
  }

  /**
   * Runs writes as one batch. An error thrown by `write` itself reaches the
   * caller; one thrown by a subscriber reacting to it does not: the write is
   * done by then, and the caller must be able to finish its transition.
   */
  batch(write: () => void): void {
    let isWritten = false;
    try {
      Batcher.run(() => {
        write();
        isWritten = true;
      });
    } catch (error) {
      if (!isWritten) throw error;
      this._reportSubscriberError(error);
    }
  }

  complete(): void {
    if (this.isCompleted) return;
    this._retainer.dispose();
    this._isCompleted = true;
    this._completed?.resolve();
    try {
      if (this._onComplete) untracked(this._onComplete);
    } finally {
      this.cell$.dispose();
      this._held.dispose();
    }
  }

  // ==================== Private ====================

  private _reportSubscriberError(error: unknown): void {
    if (this._onUnhandledError) {
      this._onUnhandledError(error, "subscriber");
      return;
    }
    setTimeout(() => {
      throw error;
    });
  }
}
