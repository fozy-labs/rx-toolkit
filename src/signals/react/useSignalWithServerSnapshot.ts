import { useSyncExternalStore } from "react";

import { Signal } from "@/signals/signals/Signal";

import type { ReadonlySignal } from "@/signals/types";

interface SignalStore<T> {
  subscribe: (onChange: () => void) => () => void;
  getSnapshot: () => T;
}

const stores = new WeakMap<ReadonlySignal<unknown>, SignalStore<unknown>>();

function createStore<T>(signal$: ReadonlySignal<T>): SignalStore<T> {
  const listeners = new Set<() => void>();
  let effect: ReturnType<typeof Signal.effect> | null = null;

  return {
    subscribe(onChange) {
      effect ??= Signal.effect(() => {
        try {
          signal$();
        } catch {}
        listeners.forEach((listener) => listener());
      });
      listeners.add(onChange);
      onChange();

      return () => {
        listeners.delete(onChange);
        if (listeners.size > 0) return;
        effect?.unsubscribe();
        effect = null;
      };
    },
    getSnapshot: () => signal$.peek(),
  };
}

function getStore<T>(signal$: ReadonlySignal<T>): SignalStore<T> {
  let store = stores.get(signal$) as SignalStore<T> | undefined;
  if (!store) {
    store = createStore(signal$);
    stores.set(signal$, store);
  }
  return store;
}

export function useSignalWithServerSnapshot<T>(signal$: ReadonlySignal<T>): T {
  const { subscribe, getSnapshot } = getStore(signal$);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
