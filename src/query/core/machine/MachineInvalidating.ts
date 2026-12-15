import { MachineInvalidateError } from "./MachineInvalidateError";
import { MachineSuccess } from "./MachineSuccess";
import { MachineWithData } from "./MachineWithData";

import type { TDataState } from "./machine-helpers";
import type { TInFlightMeta, TQueryEntryInvalidatingState } from "@/query/types";

export class MachineInvalidating<TArgs, TData>
  extends MachineWithData<TArgs, TData, TQueryEntryInvalidatingState<TArgs, TData>> {
  readonly status = "invalidating" as const;

  protected withState(state: TDataState<TArgs, TData>): this {
    return new MachineInvalidating(state as TQueryEntryInvalidatingState<TArgs, TData>, this.publish) as this;
  }

  protected withViolation(state: TQueryEntryInvalidatingState<TArgs, TData>): this {
    return new MachineInvalidating(state, this.publish, true) as this;
  }

  start(inFlightMeta: TInFlightMeta): this {
    return this.withState({ ...this.state, inFlightMeta });
  }

  rebase(data: TData): MachineSuccess<TArgs, TData> | MachineInvalidating<TArgs, TData> {
    return MachineSuccess.receive(this.state, data, this.publish);
  }

  fail(error: unknown): MachineInvalidateError<TArgs, TData> {
    return new MachineInvalidateError<TArgs, TData>({
      payload: { ...this.state.payload, status: "invalidate-error", error },
      inFlightMeta: null,
    }, this.publish);
  }
}
