import { isDataState } from "./machine-helpers";
import { MachineError } from "./MachineError";
import { MachineInvalidateError } from "./MachineInvalidateError";
import { MachineInvalidating } from "./MachineInvalidating";
import { MachinePending } from "./MachinePending";
import { MachineSuccess } from "./MachineSuccess";

import type { TCommit, TRunning } from "./MachineBase";
import type {
  TQueryEntryErrorState,
  TQueryEntryInvalidateErrorState,
  TQueryEntryInvalidatingState,
  TQueryEntryPendingState,
  TQueryEntryState,
  TQueryEntrySuccessState,
} from "@/query/types";

export { MachineBase } from "./MachineBase";

/**
 * Union of all Machine subtypes.
 *
 * Internal to the query core: a cache entry stores the
 * {@link TQueryEntryState} record, and the machine is the transition algebra
 * over it — rebuilt on demand with {@link Machine.of}, never published.
 */
export type TMachine<TArgs, TData>
  = | MachinePending<TArgs, TData>
    | MachineSuccess<TArgs, TData>
    | MachineError<TArgs, TData>
    | MachineInvalidating<TArgs, TData>
    | MachineInvalidateError<TArgs, TData>;

export const Machine = {
  hasData<TArgs, TData>(
    machine: TMachine<TArgs, TData>,
  ): machine is MachineSuccess<TArgs, TData> | MachineInvalidating<TArgs, TData> | MachineInvalidateError<TArgs, TData> {
    return isDataState(machine.state);
  },

  isRunning<TArgs, TData>(
    machine: TMachine<TArgs, TData>,
  ): machine is (MachinePending<TArgs, TData> | MachineInvalidating<TArgs, TData> | MachineSuccess<TArgs, TData>)
  & TRunning<TData> {
    return machine.state.inFlightMeta !== null;
  },

  of<TArgs, TData>(
    state: TQueryEntryState<TArgs, TData>,
    commit: TCommit<TArgs, TData>,
  ): TMachine<TArgs, TData> {
    // TypeScript narrows the nested payload, not the enclosing record.
    switch (state.payload.status) {
      case "pending":
        return new MachinePending(state as TQueryEntryPendingState<TArgs, TData>, commit);
      case "success":
        return new MachineSuccess(state as TQueryEntrySuccessState<TArgs, TData>, commit);
      case "error":
        return new MachineError(state as TQueryEntryErrorState<TArgs>, commit);
      case "invalidating":
        return new MachineInvalidating(state as TQueryEntryInvalidatingState<TArgs, TData>, commit);
      case "invalidate-error":
        return new MachineInvalidateError(state as TQueryEntryInvalidateErrorState<TArgs, TData>, commit);
      default: {
        // Compiler-checked exhaustiveness: the union has no other status.
        const unexpected: never = state.payload;
        return unexpected;
      }
    }
  },
};
