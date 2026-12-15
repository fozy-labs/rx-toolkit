import { PromiseResolver } from "@/common/utils";
import { untracked } from "@/signals/base/untracked";

import { CacheEntryRemovedError } from "../errors";

import type { CacheEntry } from "./CacheEntry";
import type { SignalLifecycleHook } from "@/signals/types";

type TPredicate<T> = (state: T) => boolean;

export class Awaiter<T> {
  private _waiters?: Map<TPredicate<T>, PromiseResolver<T>>;
  private _disposed = false;

  getHook(): SignalLifecycleHook<T> {
    // StateNode's finalization registry holds its hooks strongly.
    const ref = new WeakRef(this);
    return {
      onChange: (state) => ref.deref()?._onChange(state),
      onDispose: () => ref.deref()?._onDispose(),
    };
  }

  waitFor(entry: CacheEntry<T>, predicate: TPredicate<T>): Promise<T> {
    if (this._disposed || entry.isCompleted) return Promise.reject(new CacheEntryRemovedError("waitFor settled"));
    const existing = this._waiters?.get(predicate);
    if (existing) return existing.promise;

    try {
      const state = entry.peek();
      if (untracked(() => predicate(state))) return Promise.resolve(state);
    } catch (error) {
      return Promise.reject(error);
    }

    // Activation can synchronously publish a matching state.
    const resolver = new PromiseResolver<T>();
    this._waiters ??= new Map();
    this._waiters.set(predicate, resolver);
    try {
      const release = entry.holdManually();
      void resolver.promise.then(release, release);
    } catch (error) {
      this._waiters.delete(predicate);
      resolver.reject(error);
    }
    return resolver.promise;
  }

  private _onChange(state: T): void {
    const waiters = this._waiters;
    if (!waiters?.size) return;
    untracked(() => {
      for (const [predicate, resolver] of waiters) {
        try {
          if (!predicate(state)) continue;
          resolver.resolve(state);
        } catch (error) {
          resolver.reject(error);
        }
        waiters.delete(predicate);
      }
    });
  }

  private _onDispose(): void {
    this._disposed = true;
    if (!this._waiters) return;
    for (const resolver of this._waiters.values()) {
      resolver.reject(new CacheEntryRemovedError("waitFor settled"));
    }
    this._waiters.clear();
  }
}
