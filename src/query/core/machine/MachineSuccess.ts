import { replayPatches } from "./machine-helpers";
import { MachineInvalidateError } from "./MachineInvalidateError";
import { MachineInvalidating } from "./MachineInvalidating";
import { MachineWithData } from "./MachineWithData";

import type { TDataState } from "./machine-helpers";
import type { TCommit } from "./MachineBase";
import type { TQueryEntryInvalidatingState, TQueryEntrySuccessState } from "@/query/types";

export class MachineSuccess<TArgs, TData> extends MachineWithData<TArgs, TData, TQueryEntrySuccessState<TArgs, TData>> {
  readonly status = "success" as const;

  protected withState(state: TDataState<TArgs, TData>): this {
    return new MachineSuccess(state as TQueryEntrySuccessState<TArgs, TData>, this.publish) as this;
  }

  protected withViolation(state: TQueryEntryInvalidatingState<TArgs, TData>): MachineInvalidating<TArgs, TData> {
    return new MachineInvalidating(state, this.publish, true);
  }

  static receive<TArgs, TData>(
    state: TQueryEntrySuccessState<TArgs, TData> | TQueryEntryInvalidatingState<TArgs, TData>,
    data: TData,
    publish: TCommit<TArgs, TData>,
  ): MachineSuccess<TArgs, TData> | MachineInvalidating<TArgs, TData> {
    const { payload, inFlightMeta } = state;
    if (!payload.patchState) {
      return new MachineSuccess<TArgs, TData>({
        payload: { ...payload, status: "success", data, error: null, updatedAt: Date.now() },
        inFlightMeta: inFlightMeta?.inFlightType === "stream" ? inFlightMeta : null,
      }, publish);
    }

    const replay = replayPatches(state, "success", data, payload.patchState.patches, Date.now());
    return replay.ok
      ? new MachineSuccess(replay.state, publish)
      : new MachineInvalidating(replay.state, publish, true);
  }

  next(data: TData): MachineSuccess<TArgs, TData> | MachineInvalidating<TArgs, TData> {
    return MachineSuccess.receive(this.state, data, this.publish);
  }

  fail(error: unknown): MachineInvalidateError<TArgs, TData> {
    return new MachineInvalidateError<TArgs, TData>({
      payload: { ...this.state.payload, status: "invalidate-error", error },
      inFlightMeta: null,
    }, this.publish);
  }

  invalidate(): MachineInvalidating<TArgs, TData> {
    return new MachineInvalidating<TArgs, TData>({
      ...this.state,
      payload: { ...this.state.payload, status: "invalidating", isStale: false },
    }, this.publish);
  }
}
