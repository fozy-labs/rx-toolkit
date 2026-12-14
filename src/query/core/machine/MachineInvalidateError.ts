import { MachineInvalidating } from "./MachineInvalidating";
import { MachineWithData } from "./MachineWithData";

import type { TDataState } from "./machine-helpers";
import type { TQueryEntryInvalidateErrorState, TQueryEntryInvalidatingState } from "@/query/types";

export class MachineInvalidateError<TArgs, TData>
  extends MachineWithData<TArgs, TData, TQueryEntryInvalidateErrorState<TArgs, TData>> {
  readonly status = "invalidate-error" as const;

  protected withState(state: TDataState<TArgs, TData>): this {
    return new MachineInvalidateError(state as TQueryEntryInvalidateErrorState<TArgs, TData>, this.publish) as this;
  }

  protected withViolation(state: TQueryEntryInvalidatingState<TArgs, TData>): MachineInvalidating<TArgs, TData> {
    return new MachineInvalidating(state, this.publish, true);
  }

  invalidate(): MachineInvalidating<TArgs, TData> {
    return new MachineInvalidating<TArgs, TData>({
      payload: { ...this.state.payload, status: "invalidating", error: null, isStale: false },
      inFlightMeta: null,
    }, this.publish);
  }

  retry(): MachineInvalidating<TArgs, TData> {
    return new MachineInvalidating<TArgs, TData>({
      payload: { ...this.state.payload, status: "invalidating", isStale: false },
      inFlightMeta: null,
    }, this.publish);
  }
}
