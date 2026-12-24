import { first, firstValueFrom, tap } from "rxjs";

import { Batcher, Signal } from "@/signals";

import { SKIP } from "../../constants";
import { errorSlotOf, isDataState } from "../machine/machine-helpers";

import { buildEntryState, buildPendingEntryState, IDLE_ENTRY_STATE } from "./entry-state";

import type { QueryCacheEntry } from "../cache/QueryCacheEntry";
import type Resource from "./Resource";
import type {
  IResourceSwr,
  TArgsOrKeyed,
  TArgsOrVoidOrSkip,
  TInvalidateOptions,
  TKeyed,
  TQueryEntryPendingState,
  TQueryEntryState,
  TResourceEntryState,
  TResourceSwrState,
  TSwrSwitchOptions,
  TSwrWhenSettledOptions,
} from "@/query/types";
import type { ReadonlySignal } from "@/signals";

interface Tracking<TArgs, TData> {
  keyed: TKeyed<TArgs>;
  current$: ReadonlySignal<QueryCacheEntry<TArgs, TData> | null>;
}

interface PlaceholderMemo<TData> {
  key: string;
  result: { data: TData } | null;
}

const SETTLED_FLAGS = {
  isPending: false,
  isInitialLoading: false,
  isSwitching: false,
  isInvalidating: false,
} as const;

export class ResourceSwr<TArgs, TData, TError = unknown> implements IResourceSwr<TArgs, TData, TError> {
  private readonly _resource;

  private readonly _tracking$ = Signal.state<Tracking<TArgs, TData> | null>(null, { isDisabled: true });

  readonly state$ = Signal.compute<TResourceSwrState<TArgs, TData, TError>>(() => this._deriveState(true), {
    isDisabled: true,
  });

  private _previous$: ReadonlySignal<QueryCacheEntry<TArgs, TData> | null> | null = null;
  private _placeholder: PlaceholderMemo<TData> | null = null;
  private _isStarted = false;
  private _isMarked = false;
  private _bridgeRelease: (() => void) | null = null;
  private readonly _whenSettled: { renderable: Promise<void> | null; done: Promise<void> | null } = {
    renderable: null,
    done: null,
  };

  constructor(resource: Resource<TArgs, TData, TError>) {
    this._resource = resource;
  }

  get args(): TArgs | null {
    return this._tracking$.peek()?.keyed.value ?? null;
  }

  switch(args: TArgsOrVoidOrSkip<TArgs>, options?: TSwrSwitchOptions): void {
    this._isMarked = options?.markPending ?? false;
    const tracking = this._tracking$.peek();

    if (args === SKIP) {
      this._releaseBridge();
      this._previous$ = null;
      this._placeholder = null;
      this._tracking$.set(null);
      return;
    }

    const keyed = this._resource.toKeyed(args as TArgsOrKeyed<TArgs>);

    // Early return if same args
    if (tracking && tracking.keyed.key === keyed.key) {
      return;
    }

    if (tracking) {
      this._promoteToPrevious(tracking);
    }

    this._placeholder = null;

    const newEntry = this._resource.getEntry$(keyed);

    Batcher.run(() => {
      if (this._isStarted) {
        this._initiate(keyed);
      }

      this._tracking$.set({
        keyed,
        current$: newEntry,
      });
    });
  }

  adoptPrevious(source: IResourceSwr<TArgs, TData, TError>): void {
    if (!(source instanceof ResourceSwr)) return;

    const tracking = source._tracking$.peek() as Tracking<TArgs, TData> | null;

    this._previous$ = tracking && hasSettledData(tracking.current$) ? tracking.current$ : source._previous$;
  }

  retry = () => {
    this._tracking$.peek()?.current$.peek()?.retry();
  };

  invalidate = (opts?: TInvalidateOptions) => {
    const state = this.state$.peek();

    if (state.status === "error" && state.dataSource === "none") {
      console.warn(
        "[rxt] invalidate() called with nothing on screen to re-validate: "
        + "use retry() to re-run the failed query.",
      );
      return;
    }

    this._tracking$.peek()?.current$.peek()?.invalidate(opts);
  };

  _keepSettled = (): void => {
    this._tracking$.peek()?.current$.peek()?._keepFor(SETTLED_KEEP_MS);
  };

  whenSettled(options?: TSwrWhenSettledOptions): Promise<void> {
    const mode = options?.waitForDone ? "done" : "renderable";
    const isReady = mode === "done" ? isDone : isRenderable;
    const cached = this._whenSettled[mode];

    if (cached) {
      return cached;
    }

    const keep = (state: TResourceSwrState<unknown, unknown, unknown>): void => {
      if (isRenderable(state)) this._keepSettled();
    };
    const state = this.state$.peek();
    if (isReady(state)) {
      keep(state);
      return Promise.resolve();
    }

    const settle = (): void => {
      this._whenSettled[mode] = null;
    };
    const promise = firstValueFrom(this.state$.obs.pipe(first(isReady), tap(keep))).then(settle, settle);

    this._whenSettled[mode] = promise;
    return promise;
  }

  // ==================== Private ====================

  /** @param onHold - Show what the entry shows once held (see {@link state$}). */
  private _deriveState(onHold: boolean): TResourceSwrState<TArgs, TData, TError> {
    const tracking = this._tracking$();
    if (!tracking) return this._idleState;

    const entry = tracking.current$();

    if (!entry) {
      if (this._isStarted) {
        this._observed$();

        if (this._observers > 0) {
          queueMicrotask(() => {
            if (
              this._isStarted
              && this._observers > 0
              && this._tracking$.peek()?.keyed.key === tracking.keyed.key
            ) {
              this._resource.getEntry(tracking.keyed, true);
            }
          });
        }

        return this._createLoadingState(tracking.keyed, null);
      }

      if (this._isMarked) {
        return this._createLoadingState(tracking.keyed, null);
      }

      return this._idleState;
    }

    const entryState = entry.state$();
    return this._deriveNotIdleState(tracking.keyed, onHold ? entry._stateOnHold(entryState) : entryState);
  }

  private _initiate(keyed: TKeyed<TArgs>): void {
    const existed = this._resource.getEntryByKey(keyed.key) !== null;
    const entry = this._resource.getEntry(keyed, true);

    if (existed) {
      return;
    }

    this._releaseBridge();
    const release = entry.hold();
    const timer = setTimeout(() => {
      if (this._bridgeRelease === bridge) this._bridgeRelease = null;
      release();
    }, 0);
    const bridge = (): void => {
      clearTimeout(timer);
      release();
    };
    this._bridgeRelease = bridge;
  }

  private _releaseBridge(): void {
    this._bridgeRelease?.();
    this._bridgeRelease = null;
  }

  private _promoteToPrevious(tracking: Tracking<TArgs, TData>): void {
    if (hasSettledData(tracking.current$)) {
      this._previous$ = tracking.current$;
    }
  }

  private _deriveNotIdleState(
    keyed: TKeyed<TArgs>,
    entryState: TQueryEntryState<TArgs, TData>,
  ): TResourceSwrState<TArgs, TData, TError> {
    switch (entryState.payload.status) {
      case "pending": {
        return this._createLoadingState(keyed, entryState.payload);
      }

      case "success": {
        this._previous$ = null;
        this._placeholder = null;

        return this._withMethods(buildEntryState<TArgs, TData, TError>(keyed.value, entryState));
      }

      case "error": {
        const errorSlot = { hasError: true, error: entryState.payload.error as TError } as const;
        const placeholder = this._placeholderFor(keyed);

        if (placeholder) {
          return {
            status: "error",
            dataSource: "placeholder",
            data: placeholder.data,
            dataArgs: null,
            updatedAt: null,
            hasData: true,
            args: keyed.value,
            ...errorSlot,
            ...SETTLED_FLAGS,
            ...this._methods,
          };
        }

        const previous = this._previous();

        if (previous) {
          return {
            status: "error",
            dataSource: "previous",
            data: previous.data,
            dataArgs: previous.args,
            updatedAt: previous.updatedAt,
            hasData: true,
            args: keyed.value,
            ...errorSlot,
            ...SETTLED_FLAGS,
            ...this._methods,
          };
        }

        return this._withMethods(buildEntryState<TArgs, TData, TError>(keyed.value, entryState));
      }

      case "invalidating":
      case "invalidate-error": {
        return this._withMethods(buildEntryState<TArgs, TData, TError>(keyed.value, entryState));
      }
    }
  }

  /** An entry row as an SWR row: the same fields plus the state methods. */
  private _withMethods(state: TResourceEntryState<TArgs, TData, TError>): TResourceSwrState<TArgs, TData, TError> {
    return { ...state, ...this._methods };
  }

  /**
   * Stale data of the previous entry (SWR fallback) together with the args it
   * was loaded for, or `null` when there is no previous entry or it holds no
   * data. Reads the previous entry's state signal, subscribing the deriving
   * computed to its changes.
   */
  private _previous(): { data: TData; args: TArgs; updatedAt: number } | null {
    const previousEntry = this._previous$?.();
    if (!previousEntry) return null;

    // Presence is a property of the entry's state, never of `data`: a query
    // that resolved `null` holds data, and dropping it here would silently
    // turn row 4 into row 2 and row 8 into row 7.
    const state = previousEntry.state$();
    return isDataState(state)
      ? { data: state.data, args: previousEntry.keyedArgs.value, updatedAt: state.updatedAt }
      : null;
  }

  private _placeholderFor(keyed: TKeyed<TArgs>): { data: TData } | null {
    const placeholderData = this._resource._placeholderData;
    if (!placeholderData) return null;

    const memo = this._placeholder;
    if (memo && memo.key === keyed.key) return memo.result;

    const previous = this._previous();
    const result = placeholderData(keyed.value, previous ? { data: previous.data, args: previous.args } : null);
    this._placeholder = { key: keyed.key, result };
    return result;
  }

  private _createLoadingState(
    keyed: TKeyed<TArgs>,
    entryState: TQueryEntryPendingState<TArgs>["payload"] | null,
  ): TResourceSwrState<TArgs, TData, TError> {
    const error = entryState?.error ?? null;
    const placeholder = this._placeholderFor(keyed);

    if (placeholder) {
      return {
        status: "pending",
        dataSource: "placeholder",
        data: placeholder.data,
        dataArgs: null,
        updatedAt: null,
        hasData: true,
        args: keyed.value,
        ...errorSlotOf<TError>(error),
        isPending: true,
        isInitialLoading: true,
        isSwitching: false,
        isInvalidating: false,
        ...this._methods,
      };
    }

    const previous = this._previous();

    if (previous) {
      return {
        status: "pending",
        dataSource: "previous",
        data: previous.data,
        dataArgs: previous.args,
        updatedAt: previous.updatedAt,
        hasData: true,
        args: keyed.value,
        ...errorSlotOf<TError>(error),
        isPending: true,
        isInitialLoading: false,
        isSwitching: true,
        isInvalidating: false,
        ...this._methods,
      };
    }

    return this._withMethods(buildPendingEntryState<TArgs, TError>(keyed.value, error));
  }

  private readonly _methods = {
    retry: this.retry,
    invalidate: this.invalidate,
  };

  private _idleState: TResourceSwrState<TArgs, TData, TError> = {
    ...IDLE_ENTRY_STATE,
    ...this._methods,
  };
}
