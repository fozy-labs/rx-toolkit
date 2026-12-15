import { MachineBase } from "./MachineBase";
import { MachineError } from "./MachineError";
import { MachineSuccess } from "./MachineSuccess";

import type { TInFlightMeta, TQueryEntryPendingState } from "@/query/types";

export class MachinePending<TArgs, TData> extends MachineBase<TArgs, TData, TQueryEntryPendingState<TArgs>> {
  readonly status = "pending" as const;

  protected withState(state: TQueryEntryPendingState<TArgs>): this {
    return new MachinePending(state, this.publish) as this;
  }

  start(inFlightMeta: TInFlightMeta): this {
    return this.withState({ ...this.state, inFlightMeta });
  }

  /** pending → success */
  success(data: TData): MachineSuccess<TArgs, TData> {
    const { payload, inFlightMeta } = this.state;
    return new MachineSuccess<TArgs, TData>({
      payload: { ...payload, status: "success", data, error: null, updatedAt: Date.now(), patchState: null },
      inFlightMeta: inFlightMeta?.inFlightType === "stream" ? inFlightMeta : null,
    }, this.publish);
  }

  /** pending → error */
  fail(error: unknown): MachineError<TArgs, TData> {
    return new MachineError<TArgs, TData>({
      payload: { ...this.state.payload, status: "error", error },
      inFlightMeta: null,
    }, this.publish);
  }
}
