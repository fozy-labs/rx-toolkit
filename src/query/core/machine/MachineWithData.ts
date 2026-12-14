import { QueryEntryStateError } from "../errors";
import { createPatches } from "../patcher";

import {
  processAllPatches,
  processPatches,
  withDataState,

} from "./machine-helpers";
import { MachineBase } from "./MachineBase";

import type { TDataState, TSettleOutcome } from "./machine-helpers";
import type { MachineInvalidating } from "./MachineInvalidating";
import type { IPatchHandle, TPatchEntry, TPatchState, TQueryEntryInvalidatingState } from "@/query/types";

export type TPatchCreateResult<TMachine> = { machine: TMachine; handle: IPatchHandle };

/**
 * Abstract intermediate base for data-bearing machine states (success, invalidating, invalidate-error).
 *
 * Carries `data`, `updatedAt`, `patchState` and all patch methods.
 * Concrete subtypes (MachineSuccess, MachineInvalidating, MachineInvalidateError)
 * extend this and implement `withState` to preserve their identity on transitions.
 */
export abstract class MachineWithData<
  TArgs,
  TData,
  TState extends TDataState<TArgs, TData> = TDataState<TArgs, TData>,
> extends MachineBase<TArgs, TData, TState> {
  get data(): TData {
    return this.state.payload.data;
  }

  get updatedAt(): number {
    return this.state.payload.updatedAt;
  }

  get patchState(): TPatchState<TData> | null {
    return this.state.payload.patchState;
  }

  protected abstract withState(state: TDataState<TArgs, TData>): this;

  /**
   * Wrap the `invalidating` state a consistency violation lands in (see
   * `consistencyViolation`), marked {@link MachineBase.violated}.
   */
  protected abstract withViolation(
    state: TQueryEntryInvalidatingState<TArgs, TData>,
  ): this | MachineInvalidating<TArgs, TData>;

  /** Wrap the outcome of a patch settle: this status, or a violation. */
  private withSettled(outcome: TSettleOutcome<TArgs, TData>): this | MachineInvalidating<TArgs, TData> {
    return outcome.ok ? this.withState(outcome.state) : this.withViolation(outcome.state);
  }

  // ==================== Patch Methods ====================

  createPatch(patchFn: (data: TData) => void, onSettle?: () => void): TPatchCreateResult<this> {
    const currentData = this.data;

    const [nextData, forward, inverse] = createPatches(currentData, patchFn);

    const entry: TPatchEntry = {
      forward,
      inverse,
      status: "pending",
      // Kept for replays: a rebase re-runs the recipe on the new base
      // rather than re-applying the recorded positional patches (see
      // `TPatchEntry.recipe`).
      recipe: patchFn,
    };

    const existingPatches = this.patchState?.patches ?? [];
    const originalData = this.patchState?.originalData ?? currentData;

    const newPatchState: TPatchState<TData> = {
      originalData,
      patches: [...existingPatches, entry],
      // A violation's data stays unconfirmed until a server answer lands.
      isConsistencyViolation: this.patchState?.isConsistencyViolation ?? false,
    };

    const newState = withDataState(this.state, nextData, newPatchState);

    let isSettled = false;

    const handle: IPatchHandle = {
      commit: () => {
        if (isSettled) return;
        isSettled = true;
        entry.status = "committed";
        onSettle?.();
      },
      abort: () => {
        if (isSettled) return;
        isSettled = true;
        entry.status = "aborted";
        onSettle?.();
      },
    };

    return { machine: this.withState(newState), handle };
  }

  /** Fold the settled patches up to the first pending one; a consistency violation lands in `invalidating`. */
  finishPatch(): this | MachineInvalidating<TArgs, TData> {
    if (!this.patchState) {
      throw new QueryEntryStateError("finishPatch", "no active patchState");
    }

    return this.withSettled(processPatches(this.state, this.patchState));
  }

  /** Fold every settled patch; a consistency violation lands in `invalidating`. */
  finishAllPatches(): this | MachineInvalidating<TArgs, TData> {
    if (!this.patchState) {
      throw new QueryEntryStateError("finishAllPatches", "no active patchState");
    }

    return this.withSettled(processAllPatches(this.state, this.patchState));
  }
}
