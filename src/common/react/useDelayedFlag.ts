import { useState } from "react";

import { useIsomorphicLayoutEffect } from "./useIsomorphicLayoutEffect";

export interface UseDelayedFlagOptions {
  /** Delay in milliseconds before showing an active flag; must be non-negative and finite. */
  delay: number;
  /** Minimum time in milliseconds the flag stays shown; defaults to 0. */
  minDuration?: number;
}

export type UseDelayedFlagResult = [shown: boolean, isDelaying: boolean];

function assertDuration(name: string, value: number): void {
  if (Number.isFinite(value) && value >= 0) return;
  throw new RangeError(
    `useDelayedFlag: "${name}" must be a non-negative number of milliseconds (got ${String(value)})`,
  );
}

/**
 * Delays showing an active flag and keeps it shown for a minimum duration.
 *
 * @param active Whether the flag should be shown.
 * @param options Delay and minimum visible duration in milliseconds.
 * @returns Whether the flag is shown and whether it is waiting or being held.
 */
export function useDelayedFlag(active: boolean, options: UseDelayedFlagOptions): UseDelayedFlagResult {
  const { delay, minDuration = 0 } = options;
  assertDuration("delay", delay);
  assertDuration("minDuration", minDuration);

  const [shownAt, setShownAt] = useState(() => (active && delay === 0 ? Date.now() : null));
  const shown = shownAt !== null;

  useIsomorphicLayoutEffect(() => {
    if (active === shown) return;

    const toggle = () => setShownAt(active ? Date.now() : null);
    const wait = shownAt === null ? delay : shownAt + minDuration - Date.now();
    if (wait <= 0) {
      toggle();
      return;
    }

    const timer = setTimeout(toggle, wait);
    return () => clearTimeout(timer);
    // The options are left out on purpose: changing them does not restart a running timer.
  }, [active, shownAt]);

  return [shown, active !== shown];
}
