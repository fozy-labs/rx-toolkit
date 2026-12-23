import { applyPatches, enableMapSet, enablePatches, produceWithPatches } from "immer";

import type { TPatchEntry, TPatchState } from "@/query/types";
import type { Patch } from "immer";

// === Immer global config ===

enablePatches();
enableMapSet();

// === Result Type ===

export type TPatchResult<TData> = { ok: true; data: TData; patchState: TPatchState<TData> | null } | { ok: false };

// === Low-level Immer Operations ===

export function createPatches<T>(base: T, recipe: (draft: T) => void): [T, Patch[], Patch[]] {
  return produceWithPatches(base, recipe) as [T, Patch[], Patch[]];
}

export function rebasePatches<T>(base: T, forwardPatches: Patch[]): [T, Patch[], Patch[]] {
  return produceWithPatches(base as Record<string, unknown>, (draft) => {
    applyPatches(draft, forwardPatches);
  }) as unknown as [T, Patch[], Patch[]];
}

// === High-level Patch Operations ===

function replayEntry<T>(base: T, entry: TPatchEntry): { data: T; entry: TPatchEntry } {
  const [data, forward, inverse] = entry.recipe
    ? createPatches(base, entry.recipe)
    : rebasePatches(base, entry.forward);
  return { data, entry: { ...entry, forward, inverse } };
}

export function replayPatchEntries<TData>(baseData: TData, patches: TPatchEntry[]): TPatchResult<TData> {
  let currentData = baseData;
  const replayedPatches: TPatchEntry[] = [];

  for (const p of patches) {
    if (p.status === "aborted") {
      replayedPatches.push(p);
      continue;
    }

    try {
      const replayed = replayEntry(currentData, p);
      currentData = replayed.data;
      replayedPatches.push(replayed.entry);
    } catch {
      return { ok: false };
    }
  }

  const hasPending = replayedPatches.some((p) => p.status === "pending");

  if (!hasPending) {
    return { ok: true, data: currentData, patchState: null };
  }

  return {
    ok: true,
    data: currentData,
    patchState: {
      originalData: baseData,
      patches: replayedPatches,
      isConsistencyViolation: false,
    },
  };
}

export function processPatchState<TData>(patchState: TPatchState<TData>): TPatchResult<TData> {
  const patches = [...patchState.patches];
  let originalData = patchState.originalData;

  const firstPendingIdx = patches.findIndex((p) => p.status === "pending");
  const independentEnd = firstPendingIdx === -1 ? patches.length : firstPendingIdx;

  if (independentEnd > 0) {
    const independentPatches = patches.slice(0, independentEnd);
    for (const p of independentPatches) {
      if (p.status === "committed") {
        try {
          originalData = replayEntry(originalData, p).data;
        } catch {
          return { ok: false };
        }
      }
    }
    patches.splice(0, independentEnd);
  }

  if (patches.length === 0) {
    return { ok: true, data: originalData, patchState: null };
  }

  return replayPatchEntries(originalData, patches);
}
