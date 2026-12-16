import type { TInFlight, TInFlightStream, TQueryEntryState } from "@/query/types";

export type TCommit<TArgs, TData> = (machine: MachineBase<TArgs, TData>, actionName?: string) => void;

export type TRunning = {
  readonly state: { inFlight: TInFlight | TInFlightStream };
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

  abort(this: TRunning): this;
  abort(): this {
    this.state.inFlight?.abortController.abort();
    return this.withState({ ...this.state, inFlight: null });
  }

  closeStream(this: TRunning): this;
  closeStream(): this {
    const { payload } = this.state;
    const isStale = payload.isStale || payload.status === "pending" || payload.status === "invalidating";
    return this.withState({ ...this.state, payload: { ...payload, isStale }, inFlight: null });
  }

  commit(actionName?: string): void {
    this.publish(this, actionName);
  }
}
