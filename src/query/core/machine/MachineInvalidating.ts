import { MachineInvalidateError } from "./MachineInvalidateError";
import { MachineSuccess } from "./MachineSuccess";
import { MachineWithData } from "./MachineWithData";

import type { TDataState } from "./machine-helpers";
import type { TInFlight, TInFlightStream, TQueryEntryInvalidatingState } from "@/query/types";

export class MachineInvalidating<TArgs, TData>
  extends MachineWithData<TArgs, TData, TQueryEntryInvalidatingState<TArgs, TData>> {
  readonly status = "invalidating" as const;

  protected withState(state: TDataState<TArgs, TData>): this {
    return new MachineInvalidating(state as TQueryEntryInvalidatingState<TArgs, TData>, this.publish) as this;
  }

  protected withViolation(state: TQueryEntryInvalidatingState<TArgs, TData>): this {
    return new MachineInvalidating(state, this.publish, true) as this;
  }

  start(inFlight: TInFlight | TInFlightStream): this {
    return this.withState({ ...this.state, inFlight });
  }

  rebase(data: TData): MachineSuccess<TArgs, TData> | MachineInvalidating<TArgs, TData> {
    return MachineSuccess.receive(this.state, data, this.publish);
  }

  fail(error: unknown): MachineInvalidateError<TArgs, TData> {
    return new MachineInvalidateError<TArgs, TData>({
      payload: { ...this.state.payload, status: "invalidate-error", error },
      inFlight: null,
    }, this.publish);
  }
}
