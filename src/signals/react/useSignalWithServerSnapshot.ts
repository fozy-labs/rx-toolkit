import * as React from "react";

import { Signal } from "@/signals/signals/Signal";

import type { ReadonlySignal } from "@/signals/types";

export function useSignalWithServerSnapshot<T>(signal$: ReadonlySignal<T>): T {
  const subscribe = React.useCallback((onChange: () => void) => {
    const effect = Signal.effect(() => {
      signal$();
      onChange();
    });
    return () => effect.unsubscribe();
  }, [signal$]);

  const getSnapshot = React.useCallback(() => signal$.peek(), [signal$]);

  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
