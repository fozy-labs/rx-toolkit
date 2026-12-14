import { MachineBase } from "./MachineBase";
import { MachinePending } from "./MachinePending";

import type { TQueryEntryErrorState } from "@/query/types";

export class MachineError<TArgs, TData> extends MachineBase<TArgs, TData, TQueryEntryErrorState<TArgs>> {
  readonly status = "error" as const;
  protected withState(state: TQueryEntryErrorState<TArgs>): this {
    return new MachineError(state, this.publish) as this;
  }

  /** error → pending (keeps the retried error — the retry marker of an in-flight state) */
  retry(): MachinePending<TArgs, TData> {
    return new MachinePending<TArgs, TData>({
      payload: { ...this.state.payload, status: "pending", isStale: false },
      inFlightMeta: null,
    }, this.publish);
  }

  /**
   * error → pending (clears the error). The failed entry itself holds nothing,
   * but the reader's view may still show previous-args data or a placeholder
   * the machine knows nothing about: invalidating re-checks the query without
   * keeping the failure on screen.
   */
  invalidate(): MachinePending<TArgs, TData> {
    return new MachinePending<TArgs, TData>({
      payload: { ...this.state.payload, status: "pending", error: null, isStale: false },
      inFlightMeta: null,
    }, this.publish);
  }
}
