import { useSignalWithServerSnapshot } from "./useSignalWithServerSnapshot";

import type { ReadonlySignal } from "@/signals/types";

export function useSignal<T>(signal$: ReadonlySignal<T>): T {
  return useSignalWithServerSnapshot(signal$);
}
