import { PromiseResolver } from "@/common/utils";
import { untracked } from "@/signals/base/untracked";

import { abortReason } from "../../lib/abortReason";
import { CacheEntryRemovedError } from "../errors";

import type { CacheEntry } from "./CacheEntry";
import type { TWaitForOptions } from "@/query/types";
import type { SignalLifecycleHook } from "@/signals/types";

type TPredicate<T> = (state: T) => boolean;

interface IWaiter<T> {
  predicate: TPredicate<T>;
  hold: boolean;
  signal?: AbortSignal;
  resolver: PromiseResolver<T>;
}

export class Awaiter<T> {
  private _waiters?: Set<IWaiter<T>>;
  private _disposed = false;

  getHook(): SignalLifecycleHook<T> {
    // StateNode's finalization registry holds its hooks strongly.
    const ref = new WeakRef(this);
    return {
      onChange: (state) => ref.deref()?._onChange(state),
      onDispose: () => ref.deref()?._onDispose(),
    };
  }

  waitFor(entry: CacheEntry<T>, predicate: TPredicate<T>, { hold = false, signal }: TWaitForOptions = {}): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this._disposed || entry.isCompleted) return Promise.reject(new CacheEntryRemovedError("waitFor settled"));
    const waiters = this._waiters ??= new Set<IWaiter<T>>();
    for (const waiter of waiters) {
      if (waiter.predicate === predicate && waiter.hold === hold && waiter.signal === signal) {
        return waiter.resolver.promise;
      }
    }

    try {
      const state = entry.peek();
      const matches = untracked(() => predicate(state));
      if (signal?.aborted) return Promise.reject(abortReason(signal));
      if (matches) return Promise.resolve(state);
    } catch (error) {
      return Promise.reject(error);
    }

    const resolver = new PromiseResolver<T>();
    const waiter = { predicate, hold, signal, resolver };
    waiters.add(waiter);
    if (signal) {
      const onAbort = () => {
        if (waiters.delete(waiter)) resolver.reject(abortReason(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => signal.removeEventListener("abort", onAbort);
      void resolver.promise.then(cleanup, cleanup);
    }
    if (!hold) return resolver.promise;

    // Registered before the hold: activation can synchronously publish a matching state.
    try {
      const release = entry.holdManually();
      void resolver.promise.then(release, release);
    } catch (error) {
      waiters.delete(waiter);
      resolver.reject(error);
    }
    return resolver.promise;
  }

  private _onChange(state: T): void {
    const waiters = this._waiters;
    if (!waiters?.size) return;
    untracked(() => {
      for (const waiter of waiters) {
        try {
          if (!waiter.predicate(state)) continue;
          waiter.resolver.resolve(state);
        } catch (error) {
          waiter.resolver.reject(error);
        }
        waiters.delete(waiter);
      }
    });
  }

  private _onDispose(): void {
    this._disposed = true;
    if (!this._waiters) return;
    for (const waiter of this._waiters) {
      waiter.resolver.reject(new CacheEntryRemovedError("waitFor settled"));
    }
    this._waiters.clear();
  }
}
