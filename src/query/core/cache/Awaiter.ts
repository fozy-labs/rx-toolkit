import { PromiseResolver } from "@/common/utils";
import { untracked } from "@/signals/base/untracked";

import { CacheEntryRemovedError } from "../errors";

import type { CacheEntry } from "./CacheEntry";
import type { TWaitForOptions } from "@/query/types";
import type { SignalLifecycleHook } from "@/signals/types";

type TPredicate<T> = (state: T) => boolean;
type TWaiters<T> = Map<TPredicate<T>, PromiseResolver<T>>;

export class Awaiter<T> {
  /** Pending waits per mode: a held and a plain wait on one predicate are distinct. */
  private _plain?: TWaiters<T>;
  private _held?: TWaiters<T>;
  private _disposed = false;

  getHook(): SignalLifecycleHook<T> {
    // StateNode's finalization registry holds its hooks strongly.
    const ref = new WeakRef(this);
    return {
      onChange: (state) => ref.deref()?._onChange(state),
      onDispose: () => ref.deref()?._onDispose(),
    };
  }

  waitFor(entry: CacheEntry<T>, predicate: TPredicate<T>, options?: TWaitForOptions): Promise<T> {
    if (this._disposed || entry.isCompleted) return Promise.reject(new CacheEntryRemovedError("waitFor settled"));
    const isHeld = options?.hold === true;
    const existing = (isHeld ? this._held : this._plain)?.get(predicate);
    if (existing) return existing.promise;

    try {
      const state = entry.peek();
      if (untracked(() => predicate(state))) return Promise.resolve(state);
    } catch (error) {
      return Promise.reject(error);
    }

    const resolver = new PromiseResolver<T>();
    const waiters = isHeld ? (this._held ??= new Map()) : (this._plain ??= new Map());
    waiters.set(predicate, resolver);
    if (!isHeld) return resolver.promise;

    // Registered before the hold: activation can synchronously publish a matching state.
    try {
      const release = entry.holdManually();
      void resolver.promise.then(release, release);
    } catch (error) {
      waiters.delete(predicate);
      resolver.reject(error);
    }
    return resolver.promise;
  }

  private _onChange(state: T): void {
    if (!this._plain?.size && !this._held?.size) return;
    untracked(() => {
      if (this._plain) settle(this._plain, state);
      if (this._held) settle(this._held, state);
    });
  }

  private _onDispose(): void {
    this._disposed = true;
    for (const waiters of [this._plain, this._held]) {
      if (!waiters) continue;
      for (const resolver of waiters.values()) {
        resolver.reject(new CacheEntryRemovedError("waitFor settled"));
      }
      waiters.clear();
    }
  }
}

function settle<T>(waiters: TWaiters<T>, state: T): void {
  for (const [predicate, resolver] of waiters) {
    try {
      if (!predicate(state)) continue;
      resolver.resolve(state);
    } catch (error) {
      resolver.reject(error);
    }
    waiters.delete(predicate);
  }
}
