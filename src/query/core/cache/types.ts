import type {
  TInFlightPolicy,
  TKeyed,
  TPatchState,
  TQueryEntryState,
  TQueryFnResult,
  TQueryStartedContext,
  TUnhandledErrorOrigin,
} from "@/query/types";
import type { SignalLifecycleHook, TBeforeDevtoolsPushFn } from "@/signals/types";

/*
 *
 * Internal ../cache/ types lives here.
 *
 */

export type TQueryInitialState<TArgs, TData>
  = | { status: "pending"; args: TArgs; isStale: true }
    | { status: "success"; args: TArgs; isStale: boolean; data: TData; updatedAt?: number };

/** Must not throw. */
export type TOnEntryError = (error: unknown, origin: Extract<TUnhandledErrorOrigin, "subscriber" | "retentionTime">) => void;

export interface IQueryCacheEntryOptions<TArgs, TData> {
  keyedArgs: TKeyed<TArgs>;
  hooks?: SignalLifecycleHook<TQueryEntryState<TArgs, TData>>[];
  onActive?: () => void;
  onMelting?: () => void;
  onComplete?: () => void;
  retentionTime: number | false | ((state: TQueryEntryState<TArgs, TData>) => number | false);
  devtoolsKeyPrefix?: string;
  beforeDevtoolsPush?: TBeforeDevtoolsPushFn<TQueryEntryState<TArgs, TData>>;
  queryFn: (keyedArgs: TKeyed<TArgs>, signal: AbortSignal) => TQueryFnResult<TData>;
  onQueryStarted?: (args: TArgs, ctx: TQueryStartedContext<TArgs, TData>) => void | Promise<void>;
  mapError?: (error: unknown) => unknown;
  onUnhandledError?: TOnEntryError;
  initialState?: TQueryInitialState<TArgs, TData>;
  invalidateInFlight?: TInFlightPolicy;
  beforeInvalidate?: () => boolean | void;
  onStreamPatch?: () => void;
}

export interface TRetainerOptions {
  retentionTime: () => number | false;
  onRetentionTimeError?: (error: unknown) => void;
  key: string;
  onActive: () => void;
  onMelting: () => void;
  onExpire: () => void;
}

// === TQueryRecord ===

interface TNoData {
  hasData: false;
  data: null;
  updatedAt: null;
  patchState: null;
}

interface TWithData<TData> {
  hasData: true;
  data: TData;
  updatedAt: number;
  patchState: TPatchState<TData> | null;
}

interface TNoError {
  hasError: false;
  error: null;
}

/** `hasError` is the only failure flag: a query may reject with `null`. */
interface TWithError {
  hasError: true;
  error: unknown;
}

interface TNoFlight {
  inFlight: null;
  abortController: null;
  isStream: false;
}

interface TWithFlight<TData, TIsStream extends boolean = boolean> {
  inFlight: Promise<TData>;
  abortController: AbortController;
  isStream: TIsStream;
}

/** Not started: nothing is loaded and no load is planned. */
export type TIdleRecord = { isPending: false; isStale: false } & TNoData & TNoError & TNoFlight;

/** Waiting for a result: a run is in flight, or `isStale` owes a load. */
export type TPendingRecord<TData> = { isPending: true }
  & (TNoData | TWithData<TData>)
  & (TNoError | TWithError)
  & ((TWithFlight<TData> & { isStale: boolean }) | (TNoFlight & { isStale: true }));

/** Only a stream stays in flight after it has delivered data. */
export type TSuccessRecord<TData> = { isPending: false; isStale: boolean }
  & TWithData<TData>
  & TNoError
  & (TNoFlight | TWithFlight<TData, true>);

export type TErrorRecord<TData> = { isPending: false; isStale: boolean }
  & (TNoData | TWithData<TData>)
  & TWithError
  & TNoFlight;

export type TQueryRecord<TData>
  = | TIdleRecord
    | TPendingRecord<TData>
    | TSuccessRecord<TData>
    | TErrorRecord<TData>;
