import { useCallback, useSyncExternalStore } from "react";

import { Signal } from "@/signals/signals/Signal";

import type { ReadonlySignal } from "@/signals/types";

export function useSignalWithServerSnapshot<T>(signal$: ReadonlySignal<T>): T {
  const subscribe = useCallback((onChange: () => void) => {
    const effect = Signal.effect(() => {
      try {
        signal$();
      } catch {}
      onChange();
    });
    return () => effect.unsubscribe();
  }, [signal$]);

  const getSnapshot = useCallback(() => signal$.peek(), [signal$]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
