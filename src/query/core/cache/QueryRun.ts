import { PromiseResolver } from "@/common/utils";

import { abortReason } from "../../lib/abortReason";

import type { IQueryCacheEntry, IQueryRun } from "@/query/types";

export class QueryRun<TArgs, TData> {
  readonly context: IQueryRun<TArgs, TData>;

  private readonly _first = new PromiseResolver<TData>();
  private readonly _all: PromiseResolver<TData>;
  private _lastValue!: TData;

  constructor(entry: IQueryCacheEntry<TArgs, TData>, signal: AbortSignal, isStream: boolean) {
    // A one-shot query settles both milestones with the same result.
    this._all = isStream ? new PromiseResolver<TData>() : this._first;
    this.context = {
      entry,
      $queryFulfilled: this._first.promise.then((data) => ({ data })),
      $queryStream: { firstReceived: this._first.promise, allReceived: this._all.promise },
    };

    const onAbort = () => this.reject(abortReason(signal));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });

    // The hook may ignore any of the promises, including a rejected one.
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    void this._all.promise.then(cleanup, cleanup);
    void this.context.$queryFulfilled.catch(() => {});
  }

  next(data: TData): void {
    this._lastValue = data;
    if (!this._first.isSettled) this._first.resolve(data);
  }

  complete(): void {
    this._all.resolve(this._lastValue);
  }

  reject(error: unknown): void {
    if (!this._first.isSettled) this._first.reject(error);
    if (!this._all.isSettled) this._all.reject(error);
  }

  teardown(): void {
    if (!this._all.isSettled) this.reject(new DOMException("The query run was torn down.", "AbortError"));
  }
}
