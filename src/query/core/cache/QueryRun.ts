import { isObservable, Subscriber } from "rxjs";

import { PromiseResolver } from "@/common/utils";
import { untracked } from "@/signals/base/untracked";

import { abortReason } from "../../lib/abortReason";
import { EmptyStreamError } from "../errors";

import type { IQueryCacheEntryOptions } from "./QueryCacheEntry";
import type { IQueryCacheEntry, IQueryRun, TInFlight, TQueryFnResult } from "@/query/types";
import type { Observable } from "rxjs";

export type TQueryEvent<TData>
  = | { type: "next"; data: TData }
    | { type: "error"; error: unknown }
    | { type: "complete" };

export class QueryRun<TArgs, TData> implements TInFlight {
  private readonly _controller = new AbortController();
  private readonly _stream: { subscription?: Subscriber<TData> } = {};

  readonly signal = this._controller.signal;
  readonly view: TInFlight;
  private _milestones?: QueryMilestones<TArgs, TData>;

  constructor(
    private readonly _entry: IQueryCacheEntry<TArgs, TData>,
    private readonly _queryFn: IQueryCacheEntryOptions<TArgs, TData>["queryFn"],
    private readonly _onQueryStarted: IQueryCacheEntryOptions<TArgs, TData>["onQueryStarted"],
    private readonly _receive: (run: QueryRun<TArgs, TData>, event: TQueryEvent<TData>) => void,
  ) {
    const stream = this._stream;

    this.view = Object.freeze({
      signal: this.signal,
      get isStream() {
        return stream.subscription !== undefined;
      },
    });
  }

  get isStream(): boolean {
    return this.view.isStream;
  }

  abort(): void {
    this._controller.abort();
  }

  /** Publishing the controller can synchronously cancel the run before it starts. */
  start(): void {
    const { signal } = this;
    if (signal.aborted) return;

    let result: TQueryFnResult<TData>;
    try {
      result = untracked(() => this._queryFn.call(this._entry, this._entry.keyedArgs, signal));
    } catch (error) {
      result = Promise.reject(error);
    }

    if (isObservable(result)) {
      this._subscribeStream(result);
      return;
    }

    this._fireOnQueryStarted();
    void result.then(
      (data) => this._receive(this, { type: "next", data }),
      (error: unknown) => this._receive(this, { type: "error", error }),
    );
  }

  /** Notify the hook only after the entry has published this event. */
  committed(event: TQueryEvent<TData>): void {
    if (!this._milestones) return;
    switch (event.type) {
      case "next": return this._milestones.next(event.data);
      case "error": return this._milestones.reject(event.error);
      case "complete": return this._milestones.complete();
    }
  }

  reject(error: unknown): void {
    this._milestones?.reject(error);
  }

  private _fireOnQueryStarted(): void {
    const onQueryStarted = this._onQueryStarted;
    if (!onQueryStarted) return;

    const milestones = new QueryMilestones(this._entry, this.signal, this.isStream);
    this._milestones = milestones;
    try {
      const result = untracked(() => onQueryStarted(this._entry.keyedArgs.value, milestones.context));
      void Promise.resolve(result).catch(() => {});
    } catch {
      // Lifecycle errors do not affect the query.
    }
  }

  private _subscribeStream(stream: Observable<TData>): void {
    const { signal } = this;
    let hasEmitted = false;

    const subscription = new Subscriber<TData>({
      next: (data: TData) => {
        hasEmitted = true;
        this._receive(this, { type: "next", data });
      },
      error: (error: unknown) => this._receive(this, { type: "error", error }),
      complete: () => this._receive(
        this,
        hasEmitted ? { type: "complete" } : { type: "error", error: new EmptyStreamError() },
      ),
    });

    // Both the hook and a synchronous producer can replace this run.
    this._stream.subscription = subscription;
    this._fireOnQueryStarted();
    const listener = () => subscription.unsubscribe();
    subscription.add(() => {
      signal.removeEventListener("abort", listener);
      this._milestones?.teardown();
    });
    if (signal.aborted) {
      subscription.unsubscribe();
      return;
    }
    signal.addEventListener("abort", listener, { once: true });
    untracked(() => stream.subscribe(subscription));
  }
}

class QueryMilestones<TArgs, TData> {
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
