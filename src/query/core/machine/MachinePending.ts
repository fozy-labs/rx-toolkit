import { inFlightMeta } from "./machine-helpers";
import { MachineBase } from "./MachineBase";
import { MachineError } from "./MachineError";
import { MachineSuccess } from "./MachineSuccess";

import type { TQueryEntryPendingState } from "@/query/types";
import type { Observable } from "rxjs";

export class MachinePending<TArgs, TData> extends MachineBase<TArgs, TData, TQueryEntryPendingState<TArgs, TData>> {
  readonly status = "pending" as const;

  protected withState(state: TQueryEntryPendingState<TArgs, TData>): this {
    return new MachinePending(state, this.publish) as this;
  }

  start(controller: AbortController, result: Promise<TData> | Observable<TData>): this {
    return this.withState({ ...this.state, inFlightMeta: inFlightMeta(controller, result) });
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
