import type { TQueryEntryState } from "@/query/types";

export type TCommit<TArgs, TData> = (machine: MachineBase<TArgs, TData>, actionName?: string) => void;

export type TRunning<TData> = {
  readonly state: { inFlightMeta: NonNullable<TQueryEntryState<unknown, TData>["inFlightMeta"]> };
};

export abstract class MachineBase<
  TArgs,
  TData,
  TState extends TQueryEntryState<TArgs, TData> = TQueryEntryState<TArgs, TData>,
> {
  constructor(
    readonly state: TState,
    protected readonly publish: TCommit<TArgs, TData>,
    /** Only the transition that discarded a patch replay carries this flag. */
    readonly violated = false,
  ) {}

  protected abstract withState(state: TState): this;

  markStale(): this {
    return this.withState({ ...this.state, payload: { ...this.state.payload, isStale: true } });
  }

  unmarkStale(): this {
    return this.withState({ ...this.state, payload: { ...this.state.payload, isStale: false } });
  }

  abort(this: TRunning<TData>): this;
  abort(): this {
    this.state.inFlightMeta?.abortController.abort();
    return this.withState({ ...this.state, inFlightMeta: null });
  }

  closeStream(this: TRunning<TData>): this;
  closeStream(): this {
    const { payload } = this.state;
    const isStale = payload.isStale || payload.status === "pending" || payload.status === "invalidating";
    return this.withState({ ...this.state, payload: { ...payload, isStale }, inFlightMeta: null });
  }

  commit(actionName?: string): void {
    this.publish(this, actionName);
  }
}
