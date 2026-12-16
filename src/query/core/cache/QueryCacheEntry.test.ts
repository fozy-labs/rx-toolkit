import { Observable, of, Subject } from "rxjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { flushMicrotasks } from "@/__tests__/helpers/async-helpers";
import { flushUnhandledRejections, trackUnhandledRejections } from "@/__tests__/helpers/unhandled-rejections";
import { CacheEntryRemovedError, EmptyStreamError } from "@/query/core/errors";
import { toKeyed } from "@/query/lib/toKeyed";
import { Signal } from "@/signals";

import { Predicate } from "./Predicates";
import { QueryCacheEntry } from "./QueryCacheEntry";

import type { IQueryCacheEntryOptions } from "./QueryCacheEntry";
import type {
  TInFlightPolicy,
  TKeyed,
  TQueryEntryState,
  TQueryStartedContext,
} from "@/query/types";

// ==================== Helpers ====================

type TData = { items: { n: number }[] };

function createEntry<TArgs, TData>(
  options: Omit<IQueryCacheEntryOptions<TArgs, TData>, "keyedArgs" | "retentionTime"> & {
    keyedArgs?: TKeyed<TArgs>;
    retentionTime?: IQueryCacheEntryOptions<TArgs, TData>["retentionTime"];
  },
): QueryCacheEntry<TArgs, TData> {
  return new QueryCacheEntry<TArgs, TData>({
    ...options,
    // Absence defaults to `false`; any value given is passed through as it
    // is, so a test can hand the entry something the types forbid.
    retentionTime: options.retentionTime === undefined ? false : options.retentionTime,
    keyedArgs: options.keyedArgs ?? toKeyed(undefined as TArgs),
  });
}

/** Deferred run handles of a queryFn, one per started run. */
type TRun = { resolve: (data: number) => void; reject: (error: unknown) => void; signal: AbortSignal };

/**
 * An entry whose every run is settled by the test. `runs.length` is the number
 * of times the query was actually started.
 *
 * Held from birth unless `isHeld: false` — as an entry with a mounted consumer
 * is — so `invalidate()` re-runs at once. The lazy path (a melting entry) is
 * exercised by the suites that opt out.
 */
function createControlledEntry(
  options: Pick<IQueryCacheEntryOptions<void, number>, "invalidateInFlight" | "beforeInvalidate" | "initialState"> & {
    isHeld?: boolean;
  } = {},
): {
  entry: QueryCacheEntry<void, number>;
  runs: TRun[];
  release: () => void;
} {
  const runs: TRun[] = [];
  const { isHeld, ...entryOptions } = options;
  const entry = createEntry<void, number>({
    ...entryOptions,
    queryFn: (_args, signal) =>
      new Promise<number>((resolve, reject) => {
        runs.push({ resolve, reject, signal });
      }),
  });
  const release = isHeld === false ? () => {} : entry.holdManually();
  return { entry, runs, release };
}

/** The entry's current payload — what the assertions are mostly about. */
function payloadOf<TArgs, TData>(entry: QueryCacheEntry<TArgs, TData>) {
  return entry.peek().payload;
}

/** Whether the entry owes a revalidation (the mark `invalidate()` leaves). */
function isStale(entry: QueryCacheEntry<any, any>): boolean {
  return entry.peek().payload.isStale;
}

function isInFlight(entry: QueryCacheEntry<any, any>): boolean {
  return entry.peek().inFlight !== null;
}

/** A cold observable that synchronously emits `value` on subscribe and never terminates. */
function syncEmit<T>(value: T): Observable<T> {
  return new Observable<T>((subscriber) => {
    subscriber.next(value);
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

type TState = TQueryEntryState<void, number>;

const { isSuccess } = Predicate;
const isRunning = (state: TState) => state.inFlight !== null;

describe("QueryCacheEntry — onQueryStarted", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function milestones(ctx: TQueryStartedContext<void, number>) {
    return Promise.allSettled([ctx.$queryFulfilled, ctx.$queryStream.firstReceived, ctx.$queryStream.allReceived]);
  }

  it.each(["success", "error"] as const)(
    "keeps the committed promise %s when an effect throws, without an unhandled rejection",
    async (status) => {
      const report = vi.spyOn(console, "error").mockImplementation(() => {});
      const tracker = await trackUnhandledRejections();
      const response = deferred<number>();
      const raw = new Error("producer");
      const reaction = new Error("effect");
      const settled = vi.fn();
      const entry = createEntry<void, number>({
        queryFn: () => response.promise,
        mapError: () => "mapped",
        onQueryStarted: (_, ctx) => milestones(ctx).then(settled),
      });
      const effect = Signal.effect(() => {
        if (entry.value$().payload.status === status) throw reaction;
      });

      try {
        if (status === "success") response.resolve(42);
        else response.reject(raw);
        await flushUnhandledRejections();

        expect(payloadOf(entry)).toMatchObject(status === "success" ? { status, data: 42 } : { status, error: "mapped" });
        expect(settled).toHaveBeenCalledWith(status === "success" ? [
          { status: "fulfilled", value: { data: 42 } },
          { status: "fulfilled", value: 42 },
          { status: "fulfilled", value: 42 },
        ] : Array(3).fill({ status: "rejected", reason: raw }));
        expect(tracker.unhandled).toEqual([]);
        expect(report).toHaveBeenCalledWith(expect.any(String), reaction);
      } finally {
        effect.unsubscribe();
        tracker.stop();
      }
    },
  );

  it.each(["promise", "stream", "stream open"] as const)("rejects a failed %s write before reporting data", async (kind) => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("write failed");
    const settled = vi.fn();
    const stream = new Subject<number>();
    const entry = createEntry<void, number>({
      queryFn: () => kind === "promise" ? Promise.resolve(1) : stream,
      hooks: [{
        onChange: ({ payload, inFlight }) => {
          if (kind === "stream open" ? inFlight?.isStreamReceived : payload.status === "success") throw failure;
        },
      }],
      onQueryStarted: (_, ctx) => milestones(ctx).then(settled),
    });

    stream.next(1);
    await flushUnhandledRejections();
    expect(entry.peek()).toMatchObject({ inFlight: null, payload: { status: "pending", isStale: true } });
    expect(settled).toHaveBeenCalledWith(Array(3).fill({ status: "rejected", reason: failure }));
    expect(report).toHaveBeenCalledWith(expect.any(String), failure);
    expect(stream.observed).toBe(false);
  });

  it.each(["promise", "stream"] as const)("set() cancels a displaced %s run before any response", async (kind) => {
    const response = deferred<number>();
    const stream = new Subject<number>();
    const settled = vi.fn();
    const entry = createEntry<void, number>({
      queryFn: () => kind === "promise" ? response.promise : stream,
      onQueryStarted: (_, ctx) => milestones(ctx).then(settled),
    });
    const { payload } = entry.peek();
    if (payload.status !== "pending") throw new Error("Expected an initial load");
    const replacement: TState = {
      payload,
      inFlight: { isStreamReceived: false, abortController: new AbortController() },
    };

    entry.set(replacement);
    await flushMicrotasks();
    await flushMicrotasks();
    expect(settled).toHaveBeenCalledWith(Array(3).fill({
      status: "rejected", reason: expect.objectContaining({ name: "AbortError" }),
    }));
    expect(stream.observed).toBe(false);

    response.resolve(1);
    stream.next(1);
    await flushMicrotasks();
    expect(entry.peek()).toBe(replacement);
  });

  it("does not overwrite a replacement made while mapping the old run's error", async () => {
    const replacement: TState = {
      payload: { status: "success", args: undefined, data: 2, updatedAt: 1, error: null, patchState: null, isStale: false },
      inFlight: null,
    };
    let run!: TQueryStartedContext<void, number>;
    const entry = createEntry<void, number>({
      queryFn: () => Promise.reject(new Error("old")),
      mapError: () => {
        entry.set(replacement);
        return "mapped";
      },
      onQueryStarted: (_, ctx) => {
        run = ctx;
      },
    });

    await expect(run.$queryFulfilled).rejects.toMatchObject({ name: "AbortError" });
    expect(entry.peek()).toBe(replacement);
  });

  it("keeps the raw rejection when a hook prevents the error write", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const raw = new Error("producer");
    const failure = new Error("write failed");
    let run!: TQueryStartedContext<void, number>;
    createEntry<void, number>({
      queryFn: () => Promise.reject(raw),
      mapError: () => "mapped",
      hooks: [{
        onChange: ({ payload }) => {
          if (payload.status === "error") throw failure;
        },
      }],
      onQueryStarted: (_, ctx) => {
        run = ctx;
      },
    });

    await expect(run.$queryFulfilled).rejects.toBe(raw);
    expect(report).toHaveBeenCalledWith(expect.any(String), failure);
  });

  it("keeps a stream open after an effect throws on its first emission", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const reaction = new Error("effect");
    const stream = new Subject<number>();
    let run!: TQueryStartedContext<void, number>;
    const entry = createEntry<void, number>({
      queryFn: () => stream,
      onQueryStarted: (_, ctx) => {
        run = ctx;
      },
    });
    const effect = Signal.effect(() => {
      if (entry.value$().payload.data === 1) throw reaction;
    });
    try {
      stream.next(1);
      await expect(run.$queryFulfilled).resolves.toEqual({ data: 1 });
      stream.next(2);
      stream.complete();
      await expect(run.$queryStream.allReceived).resolves.toBe(2);
      expect(entry.peek()).toMatchObject({ inFlight: null, payload: { status: "success", data: 2 } });
      expect(report).toHaveBeenCalledWith(expect.any(String), reaction);
    } finally {
      effect.unsubscribe();
    }
  });

  it("reports each attempt with its own raw outcome after the entry settles", async () => {
    const error = new Error("failed");
    const started = vi.fn<(args: string, ctx: TQueryStartedContext<string, number>) => void>();
    const entry = createEntry<string, number>({
      keyedArgs: toKeyed("key"),
      queryFn: vi.fn<() => Promise<number>>().mockRejectedValueOnce(error).mockResolvedValue(42),
      mapError: () => "mapped",
      onQueryStarted: started,
    });

    expect(started).toHaveBeenCalledWith("key", expect.objectContaining({ entry }));
    const first = started.mock.calls[0]![1];
    await expect(first.$queryFulfilled).rejects.toBe(error);
    expect(entry.peek().payload.error).toBe("mapped");

    entry.retry();
    expect(started).toHaveBeenCalledTimes(2);
    const retry = started.mock.calls[1]![1];
    await expect(retry.$queryStream.allReceived).resolves.toBe(42);
    expect(entry.peek().payload.data).toBe(42);
    await expect(retry.$queryFulfilled).resolves.toEqual({ data: 42 });
  });

  it("keeps the first stream value when a replacement cancels the rest", async () => {
    const stream = new Subject<number>();
    const runs: TQueryStartedContext<void, number>[] = [];
    const entry = createEntry<void, number>({
      queryFn: () => stream,
      onQueryStarted: (_, ctx) => {
        runs.push(ctx);
      },
    });
    const release = entry.holdManually();
    stream.next(1);
    entry.invalidate();
    stream.next(2);
    stream.next(3);
    stream.complete();

    await expect(runs[0]!.$queryFulfilled).resolves.toEqual({ data: 1 });
    await expect(runs[0]!.$queryStream.allReceived).rejects.toMatchObject({ name: "AbortError" });
    await expect(runs[1]!.$queryStream.firstReceived).resolves.toBe(2);
    await expect(runs[1]!.$queryStream.allReceived).resolves.toBe(3);
    release();
  });

  it("rejects pending milestones when the producer unsubscribes without completing", async () => {
    let run!: TQueryStartedContext<void, number>;
    createEntry<void, number>({
      queryFn: () => new Observable((subscriber) => subscriber.unsubscribe()),
      onQueryStarted: (_, ctx) => {
        run = ctx;
      },
    });

    await expect(run.$queryStream.allReceived).rejects.toMatchObject({ name: "AbortError" });
  });
});

// ==================== waitFor ====================

describe("QueryCacheEntry — waitFor", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("resolves at once with a state that already matches, without holding", async () => {
    const { entry } = createControlledEntry({
      isHeld: false,
      initialState: { status: "success", args: undefined, data: 1, isStale: false },
    });

    await expect(entry.waitFor(isSuccess)).resolves.toBe(entry.peek());
    expect(entry.isMelting).toBe(true);
  });

  it("resolves with the first state that matches", async () => {
    const { entry, runs } = createControlledEntry();
    const predicate = vi.fn(isSuccess);

    const settled = entry.waitFor(predicate);
    runs[0]!.resolve(1);

    const state = await settled;
    expect(state).toBe(entry.peek());
    expect(state.payload).toMatchObject({ status: "success", data: 1 });
  });

  it("does not hold by default: a melting entry stays melting and starts no run", async () => {
    const { entry, runs } = createControlledEntry({
      isHeld: false,
      initialState: { status: "success", args: undefined, data: 1, isStale: true },
    });

    const onSettled = vi.fn();
    void entry.waitFor(isRunning).then(onSettled);
    await flushMicrotasks();

    expect(entry.isMelting).toBe(true);
    expect(runs).toHaveLength(0);
    expect(onSettled).not.toHaveBeenCalled();

    // Whoever holds the entry next drives it to the awaited state.
    const release = entry.holdManually();
    await flushMicrotasks();
    expect(onSettled).toHaveBeenCalledTimes(1);
    release();
  });

  it("does not delay eviction by default: the wait rejects once retention removes the entry", async () => {
    vi.useFakeTimers();
    const entry = createEntry<void, number>({ queryFn: () => new Promise<number>(() => {}), retentionTime: 0 });
    const rejected = expect(entry.waitFor(isSuccess)).rejects.toBeInstanceOf(CacheEntryRemovedError);

    // Retention 0: the end of one hold cycle evicts the entry on the next timer tick.
    entry.holdManually()();
    vi.advanceTimersByTime(0);

    expect(entry.isCompleted).toBe(true);
    await rejected;
  });

  it("{ hold: true } holds the entry until the wait settles", async () => {
    const { entry, runs } = createControlledEntry({
      isHeld: false,
      initialState: { status: "success", args: undefined, data: 1, isStale: true },
    });

    const settled = entry.waitFor((state) => isSuccess(state) && state.payload.data === 2, { hold: true });

    // The hold makes the entry active: the stale data revalidates.
    expect(entry.isMelting).toBe(false);
    expect(runs).toHaveLength(1);

    runs[0]!.resolve(2);
    await expect(settled).resolves.toMatchObject({ payload: { status: "success", data: 2 } });
    expect(entry.isMelting).toBe(true);
  });

  it("{ hold: true } resolves with a state published while the hold activates the entry", async () => {
    const { entry, runs } = createControlledEntry({
      isHeld: false,
      initialState: { status: "pending", args: undefined, isStale: true },
    });

    const state = await entry.waitFor(isRunning, { hold: true });

    expect(runs).toHaveLength(1);
    expect(state.inFlight?.abortController.signal).toBe(runs[0]!.signal);
    expect(entry.isMelting).toBe(true);
  });

  it("{ hold: true } on a matching state resolves at once without holding", async () => {
    const { entry, runs } = createControlledEntry({
      isHeld: false,
      initialState: { status: "success", args: undefined, data: 1, isStale: true },
    });

    await expect(entry.waitFor(isSuccess, { hold: true })).resolves.toBe(entry.peek());
    expect(runs).toHaveLength(0);
    expect(entry.isMelting).toBe(true);
  });

  it("shares a pending wait per predicate and mode", async () => {
    const { entry, runs } = createControlledEntry({ isHeld: false });
    const predicate = vi.fn(isSuccess);

    const plain = entry.waitFor(predicate);
    expect(entry.waitFor(predicate)).toBe(plain);
    expect(entry.isMelting).toBe(true);

    const held = entry.waitFor(predicate, { hold: true });
    expect(held).not.toBe(plain);
    expect(entry.waitFor(predicate, { hold: true })).toBe(held);
    expect(entry.isMelting).toBe(false);

    runs[0]!.resolve(1);
    const [plainState, heldState] = await Promise.all([plain, held]);
    expect(plainState).toBe(entry.peek());
    expect(heldState).toBe(entry.peek());
    expect(entry.isMelting).toBe(true);

    // A settled wait is not reused: the next call checks the state again.
    await expect(entry.waitFor(predicate)).resolves.toBe(entry.peek());
  });

  it("shares only waits with the same predicate, hold mode and signal", async () => {
    const { entry, runs } = createControlledEntry({ isHeld: false });
    const first = new AbortController();
    const second = new AbortController();
    const held = entry.waitFor(isSuccess, { hold: true, signal: first.signal });
    const plain = entry.waitFor(isSuccess, { signal: first.signal });
    const other = entry.waitFor(isSuccess, { hold: true, signal: second.signal });
    const independent = entry.waitFor(isSuccess, { hold: true });

    expect(entry.waitFor(isSuccess, { signal: first.signal, hold: true })).toBe(held);
    expect(plain).not.toBe(held);
    expect(other).not.toBe(held);
    expect(independent).not.toBe(other);

    const reason = new Error("cancelled");
    first.abort(reason);
    await expect(held).rejects.toBe(reason);
    await expect(plain).rejects.toBe(reason);
    expect(entry.isActive).toBe(true);

    runs[0]!.resolve(42);
    await expect(other).resolves.toMatchObject({ payload: { data: 42 } });
    await expect(independent).resolves.toBe(entry.peek());
    expect(entry.isMelting).toBe(true);
  });

  it("aborting the last held wait releases the entry and stops checking its predicate", async () => {
    const { entry, runs } = createControlledEntry({ isHeld: false });
    const controller = new AbortController();
    const predicate = vi.fn(isSuccess);
    const wait = entry.waitFor(predicate, { hold: true, signal: controller.signal });
    expect(entry.isActive).toBe(true);

    controller.abort();
    await expect(wait).rejects.toMatchObject({ name: "AbortError" });
    expect(entry.isMelting).toBe(true);
    expect(runs[0]!.signal.aborted).toBe(false);

    runs[0]!.resolve(1);
    await flushMicrotasks();
    expect(predicate).toHaveBeenCalledTimes(1);
  });

  it("rejects an already aborted wait before checking the state or activating the entry", async () => {
    const { entry, runs } = createControlledEntry({
      isHeld: false,
      initialState: { status: "pending", args: undefined, isStale: true },
    });
    const controller = new AbortController();
    controller.abort();
    const predicate = vi.fn(isRunning);

    await expect(entry.waitFor(predicate, { hold: true, signal: controller.signal })).rejects.toBe(controller.signal.reason);
    expect(predicate).not.toHaveBeenCalled();
    expect(runs).toHaveLength(0);
  });

  it("rejects only the wait whose predicate throws", async () => {
    const { entry, runs } = createControlledEntry();
    const boom = new Error("bad predicate");

    const bad = entry.waitFor((state) => {
      if (isSuccess(state)) throw boom;
      return false;
    });
    const good = entry.waitFor(isSuccess);

    runs[0]!.resolve(1);
    await expect(bad).rejects.toBe(boom);
    await expect(good).resolves.toMatchObject({ payload: { data: 1 } });
  });

  it("rejects a predicate that throws on the current state at once, holding nothing", async () => {
    const { entry } = createControlledEntry({ isHeld: false });
    const boom = new Error("bad predicate");

    await expect(entry.waitFor(() => {
      throw boom;
    }, { hold: true })).rejects.toBe(boom);
    expect(entry.isMelting).toBe(true);
  });

  it("rejects pending waits on removal and every wait after it", async () => {
    const { entry } = createControlledEntry({ isHeld: false });
    const plain = entry.waitFor(isSuccess);
    const held = entry.waitFor(isSuccess, { hold: true });

    entry.complete();

    await expect(plain).rejects.toBeInstanceOf(CacheEntryRemovedError);
    await expect(held).rejects.toBeInstanceOf(CacheEntryRemovedError);
    await expect(entry.waitFor(() => true)).rejects.toBeInstanceOf(CacheEntryRemovedError);
    await expect(entry.waitFor(() => true, { hold: true })).rejects.toBeInstanceOf(CacheEntryRemovedError);
  });
});

// ==================== Holding ====================

/**
 * What holds an entry — keeps it `active` — and what does not. A hold is a
 * subscription to `obs`, a `holdManually()`, a held `waitFor` or a `value$`
 * read inside a *subscribed* Computed / Effect; plain reads never are.
 */
describe("QueryCacheEntry — holds", () => {
  it("is born melting: nobody holds a fresh entry", () => {
    const { entry } = createControlledEntry({ isHeld: false });
    expect(entry.isMelting).toBe(true);
    expect(entry.isActive).toBe(false);
  });

  it("holdManually() makes the entry active; the release is idempotent", () => {
    const { entry } = createControlledEntry({ isHeld: false });

    const release = entry.holdManually();
    expect(entry.isActive).toBe(true);

    release();
    expect(entry.isMelting).toBe(true);

    // A second release must not drive the count negative.
    release();
    const other = entry.holdManually();
    expect(entry.isMelting).toBe(false);
    other();
    expect(entry.isMelting).toBe(true);
  });

  it("nudge() revalidates a stale entry without keeping it active", () => {
    const { entry, runs } = createControlledEntry({
      isHeld: false,
      initialState: { status: "success", args: undefined, data: 1, isStale: true },
    });

    entry.nudge();

    expect(runs).toHaveLength(1);
    expect(entry.isMelting).toBe(true);
  });

  it("onActive / onMelting fire on the 0 ↔ 1 edges only, shared by obs and manual holds", () => {
    const onActive = vi.fn();
    const onMelting = vi.fn();
    const entry = createEntry<void, number>({ queryFn: async () => 1, onActive, onMelting });

    const first = entry.obs.subscribe();
    const second = entry.obs.subscribe();
    const release = entry.holdManually();
    expect(onActive).toHaveBeenCalledTimes(1);

    first.unsubscribe();
    second.unsubscribe();
    expect(entry.isActive).toBe(true);
    expect(onMelting).not.toHaveBeenCalled();

    release();
    expect(entry.isMelting).toBe(true);
    expect(onMelting).toHaveBeenCalledTimes(1);
  });

  it("a throwing onActive hands the hold back and rethrows", () => {
    const boom = new Error("onActive boom");
    const entry = createEntry<void, number>({
      queryFn: async () => 1,
      onActive: () => {
        throw boom;
      },
    });

    expect(() => entry.holdManually()).toThrow(boom);
    expect(entry.isMelting).toBe(true);
  });

  it("obs replays the current state and stops delivering on unsubscribe", async () => {
    const { entry, runs } = createControlledEntry({ isHeld: false });
    const statuses: string[] = [];

    const subscription = entry.obs.subscribe((state) => statuses.push(state.payload.status));
    runs[0]!.resolve(1);
    await flushMicrotasks();
    subscription.unsubscribe();
    entry.invalidate();

    expect(statuses).toEqual(["pending", "success"]);
  });

  it("peek() and state$.peek() do not hold", async () => {
    const { entry, runs } = createControlledEntry({ isHeld: false });
    runs[0]!.resolve(1);
    await flushMicrotasks();

    expect(entry.peek().payload.status).toBe("success");
    expect(entry.state$.peek().payload.status).toBe("success");
    expect(entry.value$.peek().payload.status).toBe("success");
    expect(entry.isMelting).toBe(true);
  });

  it("value$ read by an unsubscribed Computed does not hold", () => {
    const { entry } = createControlledEntry({ isHeld: false });

    const status$ = Signal.compute(() => entry.value$().payload.status);
    expect(status$.peek()).toBe("pending");
    expect(entry.isMelting).toBe(true);
  });

  it("value$ read by a Signal.effect holds until the effect is unsubscribed", () => {
    const { entry } = createControlledEntry({ isHeld: false });
    const seen: string[] = [];

    const effect = Signal.effect(() => {
      seen.push(entry.value$().payload.status);
    });
    expect(entry.isMelting).toBe(false);
    expect(seen).toEqual(["pending"]);

    effect.unsubscribe();
    expect(entry.isMelting).toBe(true);
  });

  it("value$ read by a subscribed Computed holds until the subscriber leaves", () => {
    const { entry } = createControlledEntry({ isHeld: false });

    const status$ = Signal.compute(() => entry.value$().payload.status);
    const subscription = status$.obs.subscribe();
    expect(entry.isMelting).toBe(false);

    subscription.unsubscribe();
    expect(entry.isMelting).toBe(true);
  });

  it("holdManually() on a completed entry is a no-op", () => {
    const { entry } = createControlledEntry({ isHeld: false });
    entry.complete();

    const release = entry.holdManually();
    expect(entry.isMelting).toBe(true);
    expect(entry.isActive).toBe(false);
    release();
    expect(entry.isMelting).toBe(true);
  });

  it("obs subscribed after complete() completes without activating the entry", () => {
    const onActive = vi.fn();
    const entry = createEntry<void, number>({ queryFn: async () => 1, onActive });
    entry.complete();

    const complete = vi.fn();
    entry.obs.subscribe({ complete });

    expect(complete).toHaveBeenCalledTimes(1);
    expect(onActive).not.toHaveBeenCalled();
  });

  it("complete() aborts the run in flight, completes subscribers and resolves $completed", async () => {
    const { entry, runs } = createControlledEntry({ isHeld: false });
    const complete = vi.fn();
    entry.obs.subscribe({ complete });

    entry.complete();

    expect(runs[0]!.signal.aborted).toBe(true);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(entry.isCompleted).toBe(true);
    await expect(entry.$completed).resolves.toBeUndefined();
  });
});

// ==================== Lifecycle hooks ====================

describe("QueryCacheEntry — hooks", () => {
  it("notifies hooks of transitions, direct writes and disposal without a subscription", () => {
    const onChange = vi.fn();
    const onDispose = vi.fn();
    const entry = createEntry<number, number>({
      keyedArgs: toKeyed(1),
      initialState: { status: "success", args: 1, data: 2, isStale: false },
      queryFn: async () => 3,
      hooks: [{ onChange, onDispose }],
    });
    const initial = entry.peek();

    entry.invalidate(undefined, "invalidate");
    expect(onChange).toHaveBeenCalledWith(entry.peek(), "invalidate");

    entry.set(initial, "restore");
    expect(onChange).toHaveBeenCalledWith(initial, "restore");

    entry.complete();
    expect(onDispose).toHaveBeenCalledTimes(1);
  });

  it("set() on a completed entry is a no-op", () => {
    const onChange = vi.fn();
    const entry = createEntry<void, number>({ queryFn: async () => 1, hooks: [{ onChange }] });
    const last = entry.peek();
    entry.complete();
    onChange.mockClear();

    entry.set({ ...last, payload: { ...last.payload, isStale: true } } as TState);

    expect(onChange).not.toHaveBeenCalled();
    expect(entry.peek()).toBe(last);
  });
});

// ==================== Retention ====================

/**
 * The normalization table holds for a static option value and for the result of
 * a `retentionTime` function alike. Every row is exercised end to end: a cycle
 * is armed by dropping the entry's last subscriber (the `active → retention`
 * transition), and "removed" is read off {@link QueryCacheEntry.isCompleted} —
 * the retention timer completes the entry.
 */
describe("QueryCacheEntry — retention", () => {
  /** Outlives any timer this suite may arm: nothing retained "forever" may fire within it. */
  const A_LONG_TIME = 24 * 60 * 60 * 1000;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** An entry parked in `success`, so every retention cycle observes a settled state. */
  async function createSettledEntry(
    retentionTime: IQueryCacheEntryOptions<number, string>["retentionTime"],
    devtoolsKeyPrefix?: string,
  ): Promise<QueryCacheEntry<number, string>> {
    const entry = createEntry<number, string>({
      keyedArgs: toKeyed(1),
      queryFn: async () => "data",
      retentionTime,
      devtoolsKeyPrefix,
    });
    await flushMicrotasks();
    return entry;
  }

  /** Arm one retention cycle: subscribe and drop the subscription again. */
  function armRetention(entry: QueryCacheEntry<number, string>): void {
    entry.obs.subscribe().unsubscribe();
  }

  /** Arms one cycle and asserts no timer was armed at all. */
  function expectRetained(entry: QueryCacheEntry<number, string>): void {
    armRetention(entry);
    vi.advanceTimersByTime(A_LONG_TIME);
    expect(entry.isCompleted).toBe(false);
  }

  /** Arms one cycle and asserts the entry is removed by `timer(delay)`, not earlier. */
  function expectRemovedAfter(entry: QueryCacheEntry<number, string>, delay: number): void {
    armRetention(entry);
    if (delay > 0) {
      vi.advanceTimersByTime(delay - 1);
      expect(entry.isCompleted).toBe(false);
    }
    vi.advanceTimersByTime(1);
    expect(entry.isCompleted).toBe(true);
  }

  it("a never-held entry arms no timer", async () => {
    const entry = await createSettledEntry(0);
    vi.advanceTimersByTime(A_LONG_TIME);
    expect(entry.isCompleted).toBe(false);
  });

  it("a hold before expiry disarms the timer", async () => {
    const entry = await createSettledEntry(1_000);
    armRetention(entry);
    vi.advanceTimersByTime(999);

    const release = entry.holdManually();
    vi.advanceTimersByTime(A_LONG_TIME);
    expect(entry.isCompleted).toBe(false);

    release();
    vi.advanceTimersByTime(1_000);
    expect(entry.isCompleted).toBe(true);
  });

  // ==================== Static option value ====================

  it("static false: no timer is armed", async () => {
    expectRetained(await createSettledEntry(false));
  });

  it("static Infinity: no timer is armed", async () => {
    expectRetained(await createSettledEntry(Infinity));
  });

  it("static value above the setTimeout limit: no timer is armed", async () => {
    expectRetained(await createSettledEntry(2_147_483_648));
  });

  it("static value at the setTimeout limit: timer(v)", async () => {
    expectRemovedAfter(await createSettledEntry(2_147_483_647), 2_147_483_647);
  });

  it("static value within the limit: timer(v)", async () => {
    expectRemovedAfter(await createSettledEntry(5_000), 5_000);
  });

  it("static negative value: timer(0)", async () => {
    expectRemovedAfter(await createSettledEntry(-1), 0);
  });

  it("static NaN: timer(0)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expectRemovedAfter(await createSettledEntry(NaN), 0);
  });

  // ==================== Function result ====================

  it("function returning false: no timer is armed", async () => {
    expectRetained(await createSettledEntry(() => false));
  });

  it("function returning Infinity: no timer is armed", async () => {
    expectRetained(await createSettledEntry(() => Infinity));
  });

  it("function returning a value above the setTimeout limit: no timer is armed", async () => {
    expectRetained(await createSettledEntry(() => 2_147_483_648));
  });

  it("function returning a value within the limit: timer(v)", async () => {
    expectRemovedAfter(await createSettledEntry(() => 5_000), 5_000);
  });

  it("function returning a negative value: timer(0)", async () => {
    expectRemovedAfter(await createSettledEntry(() => -1), 0);
  });

  it("function returning NaN: timer(0)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expectRemovedAfter(await createSettledEntry(() => NaN), 0);
  });

  // ==================== Values the types forbid ====================

  /**
   * The option's type says `number | false`, but the boundary is not always
   * typed: a JS caller, an `any` or a code path that forgets to return can
   * hand over anything. Normalization must be total over that, and must not
   * let `null` masquerade as the internal "no timer" answer.
   */
  function untypedRetentionTime(value: unknown): IQueryCacheEntryOptions<number, string>["retentionTime"] {
    return value as IQueryCacheEntryOptions<number, string>["retentionTime"];
  }

  // `undefined` is not covered here: the option is required, so it reads as
  // "absent" and the callers default it long before this layer. It is covered
  // as a *result* below, where a policy forgetting to return produces it.
  it("static non-numeric value: timer(0)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expectRemovedAfter(await createSettledEntry(untypedRetentionTime(null)), 0);
    expectRemovedAfter(await createSettledEntry(untypedRetentionTime("60000")), 0);
  });

  it("function returning a non-numeric value: timer(0)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expectRemovedAfter(await createSettledEntry(untypedRetentionTime(() => null)), 0);
    expectRemovedAfter(await createSettledEntry(untypedRetentionTime(() => undefined)), 0);
    expectRemovedAfter(await createSettledEntry(untypedRetentionTime(() => "60000")), 0);
  });

  it("throwing function: logs the entry key and falls back to timer(0)", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const entry = await createSettledEntry(() => {
      throw new Error("retention boom");
    }, "users");

    // A throw escaping the teardown would surface here as an
    // UnsubscriptionError on the unsubscribing consumer.
    expectRemovedAfter(entry, 0);

    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(String(consoleError.mock.calls[0]?.[0])).toContain(`users:${toKeyed(1).key}`);
  });

  // ==================== One call per retention cycle ====================

  it("is called once per retention cycle, after onMelting, with the state the entry holds then", async () => {
    const seen: TQueryEntryState<number, string>[] = [];
    const order: string[] = [];
    const retentionTime = vi.fn((state: TQueryEntryState<number, string>): number | false => {
      order.push("retentionTime");
      seen.push(state);
      return false;
    });

    const run = deferred<string>();
    const entry = createEntry<number, string>({
      keyedArgs: toKeyed(1),
      queryFn: () => run.promise,
      retentionTime,
      onMelting: () => order.push("onMelting"),
    });

    // Cycle 1 — the query is still in flight, so the function sees `pending`.
    armRetention(entry);
    expect(retentionTime).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["onMelting", "retentionTime"]);
    expect(seen[0]!.payload).toMatchObject({ status: "pending", args: 1 });

    run.resolve("data");
    await flushMicrotasks();

    // Cycle 2 — the next loss of subscribers re-evaluates with the new state.
    armRetention(entry);
    expect(retentionTime).toHaveBeenCalledTimes(2);
    expect(seen[1]!.payload).toMatchObject({ status: "success", data: "data", args: 1 });
  });

  // ==================== holdTime ====================

  it("holdTime() puts off an eviction due within it to its end", async () => {
    const entry = await createSettledEntry(10);
    entry.holdTime(100);
    armRetention(entry);

    vi.advanceTimersByTime(99);
    expect(entry.isCompleted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(entry.isCompleted).toBe(true);
  });

  it("holdTime() extends an armed timer and a shorter call cannot shorten it", async () => {
    const entry = await createSettledEntry(10);
    armRetention(entry);
    entry.holdTime(100);
    entry.holdTime(50);

    vi.advanceTimersByTime(99);
    expect(entry.isCompleted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(entry.isCompleted).toBe(true);
  });

  it("holdTime() does not shorten a longer retention", async () => {
    const entry = await createSettledEntry(1_000);
    entry.holdTime(500);
    expectRemovedAfter(entry, 1_000);
  });

  it("holdTime() neither holds nor arms: a never-held entry still never expires", async () => {
    const entry = await createSettledEntry(10);
    entry.holdTime(100);

    expect(entry.isMelting).toBe(true);
    vi.advanceTimersByTime(A_LONG_TIME);
    expect(entry.isCompleted).toBe(false);
  });
});

// ==================== Query runs ====================

describe("QueryCacheEntry — query runs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts the query at construction and settles a promise run into success", async () => {
    const { entry, runs } = createControlledEntry({ isHeld: false });

    expect(runs).toHaveLength(1);
    expect(entry.peek().inFlight).toEqual({ isStreamReceived: false, abortController: expect.any(AbortController) });
    expect(entry.peek().inFlight?.abortController.signal).toBe(runs[0]!.signal);

    runs[0]!.resolve(1);
    await flushMicrotasks();

    expect(entry.peek()).toMatchObject({ inFlight: null, payload: { status: "success", data: 1, error: null } });
  });

  it("settles a failed run into error, mapped through mapError", async () => {
    const failure = new Error("boom");
    const entry = createEntry<void, number>({
      queryFn: () => Promise.reject(failure),
      mapError: (error) => ({ mapped: error }),
    });
    await flushMicrotasks();

    expect(entry.peek()).toMatchObject({ inFlight: null, payload: { status: "error", error: { mapped: failure } } });
  });

  it("clears the published run when the query throws synchronously", async () => {
    const error = new Error("failed");
    const entry = createEntry<void, number>({
      queryFn: () => {
        throw error;
      },
    });
    await flushMicrotasks();

    expect(entry.peek()).toMatchObject({ inFlight: null, payload: { status: "error", error } });
  });

  it("an explicit initial state suppresses the initial request", () => {
    const queryFn = vi.fn(async () => 2);
    const entry = createEntry<void, number>({
      queryFn,
      initialState: { status: "success", args: undefined, data: 1, isStale: false },
    });

    expect(queryFn).not.toHaveBeenCalled();
    expect(entry.peek()).toMatchObject({ inFlight: null, payload: { status: "success", data: 1 } });
  });

  it("distinguishes a loaded null from a missing result throughout a refresh", async () => {
    const query = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce("failed");
    const entry = createEntry<void, null>({ queryFn: query });
    const release = entry.holdManually();
    expect(payloadOf(entry).status).toBe("pending");

    await flushMicrotasks();
    expect(payloadOf(entry)).toMatchObject({ status: "success", data: null });

    entry.invalidate();
    expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: null });

    await flushMicrotasks();
    expect(payloadOf(entry)).toMatchObject({ status: "invalidate-error", data: null, error: "failed" });
    release();
  });

  it("publishes the new run together with the status so a subscriber can join it", async () => {
    const query = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    const entry = createEntry<void, number>({ queryFn: query });
    await flushMicrotasks();

    const seen: unknown[] = [];
    const subscription = entry.obs.subscribe(({ payload, inFlight }) => {
      if (payload.status !== "invalidating") return;
      seen.push(inFlight?.abortController.signal);
      if (seen.length === 1) entry.invalidate({ inFlight: "join" });
    });
    entry.invalidate();

    expect(query).toHaveBeenCalledTimes(2);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(query.mock.calls[1]![1]);
    await flushMicrotasks();
    subscription.unsubscribe();
  });

  it.each(["promise", "stream"] as const)("keeps synchronous patches made while starting a %s run", async (kind) => {
    const stream = new Subject<{ count: number }>();
    let activeSignal: AbortSignal | undefined;
    let isStreamReceived: boolean | undefined;
    const entry = createEntry<number, { count: number }>({
      keyedArgs: toKeyed(1),
      initialState: { status: "success", args: 1, data: { count: 1 }, isStale: false },
      queryFn: () => {
        activeSignal = entry.peek().inFlight?.abortController.signal;
        isStreamReceived = entry.peek().inFlight?.isStreamReceived;
        entry.createPatch((draft) => {
          draft.count++;
        });
        return kind === "stream" ? stream : Promise.resolve({ count: 5 });
      },
    });
    const release = entry.holdManually();

    entry.invalidate();

    const { payload, inFlight } = entry.peek();
    expect(isStreamReceived).toBe(false);
    expect(activeSignal).toBe(inFlight?.abortController.signal);
    expect(inFlight).toEqual({ isStreamReceived: kind === "stream", abortController: expect.any(AbortController) });
    expect(payload.data).toEqual({ count: 2 });

    stream.next({ count: 5 });
    stream.complete();
    await flushMicrotasks();
    expect(payloadOf(entry).data).toEqual({ count: 6 });
    release();
  });

  it("skips a query whose run a subscriber cancels while it starts", async () => {
    const query = vi.fn().mockResolvedValue(1);
    const entry = createEntry<void, number>({ queryFn: query });
    await flushMicrotasks();
    entry.obs.subscribe(({ payload }) => {
      if (payload.status === "invalidating") entry.complete();
    });

    entry.invalidate();

    expect(query).toHaveBeenCalledTimes(1);
  });

  it("rebases a pending patch and keeps it through a failed refresh", async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 5 })
      .mockRejectedValueOnce("failed")
      .mockResolvedValueOnce({ count: 7 });
    const entry = createEntry<number, { count: number }>({ keyedArgs: toKeyed(1), queryFn: query });
    const release = entry.holdManually();
    await flushMicrotasks();

    const patch = entry.createPatch((draft) => {
      draft.count++;
    });
    entry.invalidate();
    await flushMicrotasks();
    expect(payloadOf(entry).data).toEqual({ count: 6 });

    entry.invalidate();
    await flushMicrotasks();
    expect(payloadOf(entry)).toMatchObject({ status: "invalidate-error", error: "failed", data: { count: 6 } });

    entry.invalidate();
    expect(payloadOf(entry)).toMatchObject({ status: "invalidating", error: null, data: { count: 6 } });

    await flushMicrotasks();
    patch?.abort();
    expect(payloadOf(entry).data).toEqual({ count: 7 });
    release();
  });

  it("createPatch() without data warns and returns null", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { entry } = createControlledEntry();

    expect(entry.createPatch(() => {})).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

// ==================== Sync-aborted stream runs (open-flag lifecycle) ====================

/**
 * Regression tests for the stream-open flag when a stream run is aborted
 * synchronously during subscribe: a sync emission rebases over a pending
 * patch, the rebase fails (consistency violation), and the entry re-runs
 * (invalidate) while the aborted run's `subscribe` call is still on the stack —
 * so that run's abort listener was never attached.
 *
 * Shared choreography of each test:
 *   run 1 — stream delivering `{ items: [{ n: 1 }] }` (baseline data);
 *   patch — pending optimistic patch on `items[0]` (stream closed, no signal);
 *   run 2 — invalidate; the stream synchronously emits `{ items: [] }`, the
 *           patch replay fails → consistency violation → nested invalidate
 *           aborts run 2 mid-subscribe;
 *   run 3 — the superseding run (shape varies per test).
 */
describe("QueryCacheEntry — stream run aborted synchronously during subscribe", () => {
  function runViolationScenario(run3: () => Promise<TData> | Observable<TData>, run2Stream: Observable<TData>) {
    const onStreamPatch = vi.fn();
    let call = 0;

    const entry = createEntry<void, TData>({
      queryFn: () => {
        call += 1;
        if (call === 1) return of({ items: [{ n: 1 }] });
        if (call === 2) return run2Stream;
        return run3();
      },
      onStreamPatch,
    });

    // A held entry: the nested invalidate below must re-run at once.
    entry.holdManually();

    // Run 1 emitted and completed synchronously — the entry holds data.
    expect(payloadOf(entry).status).toBe("success");

    // Pending patch over a closed stream — must not signal.
    entry.createPatch((draft) => {
      draft.items[0]!.n = 99;
    });
    expect(onStreamPatch).not.toHaveBeenCalled();

    // Run 2: the sync `{ items: [] }` emission invalidates the patch path
    // → consistency violation → a nested invalidate() aborts run 2 in-subscribe.
    entry.invalidate();
    expect(call).toBe(3);

    return { entry, onStreamPatch };
  }

  it("superseding promise run: the flag is released — later patches do not signal", async () => {
    const run3 = deferred<TData>();
    const { entry, onStreamPatch } = runViolationScenario(() => run3.promise, syncEmit<TData>({ items: [] }));

    run3.resolve({ items: [{ n: 5 }] });
    await flushMicrotasks();

    expect(entry.peek()).toMatchObject({ inFlight: null, payload: { status: "success", data: { items: [{ n: 5 }] } } });

    // No stream is open anymore — patching must not fire the stream signal.
    entry.createPatch((draft) => {
      draft.items[0]!.n = 6;
    });
    expect(onStreamPatch).not.toHaveBeenCalled();
  });

  it("superseding promise run after a sync-completing stream: the flag is released", async () => {
    // Same scenario, but run 2 also completes synchronously right after the
    // violating emission — teardown goes through the complete handler,
    // which runs after the superseding run already swapped controllers.
    const run3 = deferred<TData>();
    const { entry, onStreamPatch } = runViolationScenario(() => run3.promise, of<TData>({ items: [] }));

    run3.resolve({ items: [{ n: 5 }] });
    await flushMicrotasks();

    expect(payloadOf(entry).status).toBe("success");

    entry.createPatch((draft) => {
      draft.items[0]!.n = 6;
    });
    expect(onStreamPatch).not.toHaveBeenCalled();
  });

  it("superseding stream run: the aborted run's cleanup does not clobber the new run's open flag", () => {
    const run3Subject = new Subject<TData>();
    const { entry, onStreamPatch } = runViolationScenario(
      () => run3Subject.asObservable(),
      syncEmit<TData>({ items: [] }),
    );

    // Run 3's stream is genuinely open — patching must signal exactly once.
    entry.createPatch((draft) => {
      draft.items = [{ n: 7 }];
    });
    expect(onStreamPatch).toHaveBeenCalledTimes(1);
  });
});

// ==================== invalidate() / retry() guards ====================

/** `invalidate()` on an active (held) entry: the re-run starts at once. */
describe("QueryCacheEntry — invalidate() on an active entry", () => {
  it("from error: clears the error, goes pending and re-runs the query", async () => {
    const { entry, runs } = createControlledEntry();
    const failure = new Error("boom");

    runs[0]!.reject(failure);
    await flushMicrotasks();
    expect(payloadOf(entry).status).toBe("error");

    entry.invalidate();

    expect(runs).toHaveLength(2);
    expect(payloadOf(entry)).toMatchObject({ status: "pending", error: null, isStale: false });

    runs[1]!.resolve(7);
    await flushMicrotasks();
    expect(payloadOf(entry)).toMatchObject({ status: "success", data: 7, error: null });
  });

  it("from success: goes invalidating with a cleared error and re-runs the query", async () => {
    const { entry, runs } = createControlledEntry();

    runs[0]!.resolve(1);
    await flushMicrotasks();

    entry.invalidate();
    expect(runs).toHaveLength(2);
    expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1, error: null });
  });

  it("from invalidate-error: goes invalidating with a cleared error and re-runs the query", async () => {
    const { entry, runs } = createControlledEntry();

    runs[0]!.resolve(1);
    await flushMicrotasks();
    entry.invalidate();
    runs[1]!.reject(new Error("invalidate-boom"));
    await flushMicrotasks();
    expect(payloadOf(entry).status).toBe("invalidate-error");

    entry.invalidate();
    expect(runs).toHaveLength(3);
    expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1, error: null });
  });

  // `pending` / `invalidating` — a run in flight — are covered by the
  // "invalidate() with a … run in flight" suites below.

  it.each(["cancel", "trail", "join"] as const)(
    "invalidateInFlight: %s does not change a settled entry: from success it goes invalidating and re-runs",
    async (invalidateInFlight) => {
      const { entry, runs } = createControlledEntry({ invalidateInFlight });

      runs[0]!.resolve(1);
      await flushMicrotasks();

      entry.invalidate();
      expect(runs).toHaveLength(2);
      expect(runs[0]!.signal.aborted).toBe(false);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1, error: null });
    },
  );
});

describe("QueryCacheEntry — retry()", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("from error: keeps the failure in `error`, goes pending and re-runs the query", async () => {
    const { entry, runs } = createControlledEntry();
    const failure = new Error("boom");

    runs[0]!.reject(failure);
    await flushMicrotasks();

    expect(entry.retry()).toBe(true);

    expect(runs).toHaveLength(2);
    expect(payloadOf(entry)).toMatchObject({ status: "pending", error: failure });
  });

  it("from invalidate-error: keeps the failure in `error`, goes invalidating and re-runs the query", async () => {
    const { entry, runs } = createControlledEntry();
    const failure = new Error("invalidate-boom");

    runs[0]!.resolve(1);
    await flushMicrotasks();
    entry.invalidate();
    runs[1]!.reject(failure);
    await flushMicrotasks();

    expect(entry.retry()).toBe(true);

    expect(runs).toHaveLength(3);
    expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1, error: failure });
  });

  it("from pending: warns and does not re-run", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { entry, runs } = createControlledEntry();

    expect(entry.retry()).toBe(false);

    expect(runs).toHaveLength(1);
    expect(payloadOf(entry).status).toBe("pending");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("from success: warns and does not re-run", async () => {
    const { entry, runs } = createControlledEntry();
    runs[0]!.resolve(1);
    await flushMicrotasks();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(entry.retry()).toBe(false);

    expect(runs).toHaveLength(1);
    expect(payloadOf(entry).status).toBe("success");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("from invalidating: warns and does not re-run", async () => {
    const { entry, runs } = createControlledEntry();
    runs[0]!.resolve(1);
    await flushMicrotasks();
    entry.invalidate();

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(entry.retry()).toBe(false);

    expect(runs).toHaveLength(2);
    expect(payloadOf(entry).status).toBe("invalidating");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("on a completed entry: does nothing", async () => {
    const { entry, runs } = createControlledEntry();
    runs[0]!.reject(new Error("boom"));
    await flushMicrotasks();
    entry.complete();

    expect(entry.retry()).toBe(false);
    expect(runs).toHaveLength(1);
  });
});

/**
 * `beforeInvalidate` returning `false` turns `invalidate()` down — what a
 * command entry uses so that `invalidating` / `invalidate-error` stay
 * unreachable for it.
 */
describe("QueryCacheEntry — beforeInvalidate", () => {
  it.each([true, false])("returning false leaves the entry untouched (held: %s)", async (isHeld) => {
    const beforeInvalidate = vi.fn(() => false);
    const { entry, runs } = createControlledEntry({ beforeInvalidate, isHeld });
    runs[0]!.resolve(1);
    await flushMicrotasks();
    const before = entry.peek();

    entry.invalidate();

    expect(beforeInvalidate).toHaveBeenCalledTimes(1);
    expect(runs).toHaveLength(1);
    expect(entry.peek()).toBe(before);
  });

  it("returning false does not touch a run in flight", () => {
    const { entry, runs } = createControlledEntry({ beforeInvalidate: () => false });

    entry.invalidate({ inFlight: "cancel" });

    expect(runs).toHaveLength(1);
    expect(runs[0]!.signal.aborted).toBe(false);
    expect(isStale(entry)).toBe(false);
  });

  it("returning anything else lets the invalidation through", async () => {
    const { entry, runs } = createControlledEntry({ beforeInvalidate: () => undefined });
    runs[0]!.resolve(1);
    await flushMicrotasks();

    entry.invalidate();

    expect(runs).toHaveLength(2);
  });

  it("does not affect retry()", async () => {
    const { entry, runs } = createControlledEntry({ beforeInvalidate: () => false });
    const failure = new Error("boom");
    runs[0]!.reject(failure);
    await flushMicrotasks();

    entry.retry();

    expect(runs).toHaveLength(2);
    expect(payloadOf(entry)).toMatchObject({ status: "pending", error: failure });
  });
});

// ==================== Lazy invalidation ====================

/**
 * `invalidate()` on a melting entry — nobody is looking — only marks it
 * (`isStale`): the re-run waits for the first hold. Every row of the state
 * table is exercised for both what the mark does and what it does not do.
 */
describe("QueryCacheEntry — invalidate() on a melting entry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A melting entry parked in the given status, `runs` exhausted. */
  async function createMeltingEntry(status: "success" | "error" | "invalidate-error") {
    const { entry, runs } = createControlledEntry({ isHeld: false });

    if (status === "error") {
      runs[0]!.reject(new Error("boom"));
      await flushMicrotasks();
      return { entry, runs };
    }

    runs[0]!.resolve(1);
    await flushMicrotasks();

    if (status === "invalidate-error") {
      // Only an active entry re-runs at once: hold it for the failing run.
      const release = entry.holdManually();
      entry.invalidate();
      runs[1]!.reject(new Error("invalidate-boom"));
      await flushMicrotasks();
      release();
    }

    return { entry, runs };
  }

  it.each(["success", "error", "invalidate-error"] as const)(
    "from %s: marks the entry, keeps the rest of its state and starts no run",
    async (status) => {
      const { entry, runs } = await createMeltingEntry(status);
      const runsBefore = runs.length;
      const stateBefore = entry.peek();

      entry.invalidate();

      expect(isStale(entry)).toBe(true);
      expect(runs).toHaveLength(runsBefore);
      expect(entry.peek()).toEqual({ ...stateBefore, payload: { ...stateBefore.payload, isStale: true } });
    },
  );

  it("a second invalidate() on a marked entry is a no-op", async () => {
    const { entry, runs } = await createMeltingEntry("success");

    entry.invalidate();
    const marked = entry.peek();
    entry.invalidate();

    expect(entry.peek()).toBe(marked);
    expect(runs).toHaveLength(1);
  });

  // `pending` / `invalidating` — a run in flight — are covered by the
  // "invalidate() with a … run in flight" suites below.

  it.each(["cancel", "trail", "join"] as const)(
    "invalidateInFlight: %s does not change a settled melting entry: it is marked, nothing runs",
    async (invalidateInFlight) => {
      const { entry, runs } = createControlledEntry({ isHeld: false, invalidateInFlight });
      runs[0]!.resolve(1);
      await flushMicrotasks();

      entry.invalidate();

      expect(isStale(entry)).toBe(true);
      expect(runs).toHaveLength(1);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 1 });
    },
  );

  it("from success: the first hold revalidates — invalidating, run started, mark cleared", async () => {
    const { entry, runs } = await createMeltingEntry("success");
    entry.invalidate();

    const release = entry.holdManually();

    expect(runs).toHaveLength(2);
    expect(isStale(entry)).toBe(false);
    expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1, error: null });

    runs[1]!.resolve(2);
    await flushMicrotasks();
    expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });
    release();
  });

  it("from error: the first hold revalidates — pending with the error cleared", async () => {
    const { entry, runs } = await createMeltingEntry("error");
    entry.invalidate();
    expect(payloadOf(entry)).toMatchObject({ status: "error", error: expect.any(Error), isStale: true });

    entry.holdManually();

    expect(runs).toHaveLength(2);
    expect(isStale(entry)).toBe(false);
    expect(payloadOf(entry)).toMatchObject({ status: "pending", error: null });
  });

  it("from invalidate-error: the first hold revalidates — invalidating with the error cleared", async () => {
    const { entry, runs } = await createMeltingEntry("invalidate-error");
    entry.invalidate();
    expect(runs).toHaveLength(2);

    entry.holdManually();

    expect(runs).toHaveLength(3);
    expect(isStale(entry)).toBe(false);
    expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1, error: null });
  });

  it("a subscriber's first state is the in-flight one, not the marked data", async () => {
    const { entry, runs } = await createMeltingEntry("success");
    entry.invalidate();

    const statuses: string[] = [];
    const subscription = entry.obs.subscribe((state) => statuses.push(state.payload.status));

    expect(statuses).toEqual(["invalidating"]);
    expect(runs).toHaveLength(2);
    subscription.unsubscribe();
  });

  it("value$ read by a Signal.effect sees the in-flight state on its first run", async () => {
    const { entry, runs } = await createMeltingEntry("success");
    entry.invalidate();

    const statuses: string[] = [];
    const effect = Signal.effect(() => {
      statuses.push(entry.value$().payload.status);
    });

    expect(statuses).toEqual(["invalidating"]);
    expect(runs).toHaveLength(2);
    effect.unsubscribe();
  });

  it("the deferred run does not leak the queryFn's signal reads into the subscribing effect", async () => {
    // `onActive` fires inside the effect's run, with the tracker collecting
    // dependencies: a `queryFn` reading a signal there must not make the
    // effect depend on it.
    const token = Signal.state("a");
    const runs: TRun[] = [];
    const entry = createEntry<void, number>({
      queryFn: (_args, signal) => {
        token();
        return new Promise<number>((resolve, reject) => {
          runs.push({ resolve, reject, signal });
        });
      },
    });
    runs[0]!.resolve(1);
    await flushMicrotasks();
    entry.invalidate();
    expect(isStale(entry)).toBe(true);

    let effectRuns = 0;
    const effect = Signal.effect(() => {
      entry.value$();
      effectRuns += 1;
    });
    expect(runs).toHaveLength(2);
    expect(effectRuns).toBe(1);

    token.set("b");
    await flushMicrotasks();

    expect(effectRuns).toBe(1);
    effect.unsubscribe();
  });

  it("only the first hold revalidates: a second concurrent hold starts nothing", async () => {
    const { entry, runs } = await createMeltingEntry("success");
    entry.invalidate();

    const releaseA = entry.holdManually();
    const releaseB = entry.holdManually();

    expect(runs).toHaveLength(2);
    releaseA();
    releaseB();
  });

  it("a held waitFor on a marked entry resolves with the fresh result", async () => {
    const { entry, runs } = await createMeltingEntry("success");
    entry.invalidate();

    const fetched = entry.waitFor((state) => state.payload.status === "success" && !state.payload.isStale, {
      hold: true,
    });
    expect(runs).toHaveLength(2);

    runs[1]!.resolve(2);
    await expect(fetched).resolves.toMatchObject({ payload: { status: "success", data: 2 } });
  });

  it("a plain waitFor on a marked entry neither revalidates nor resolves until someone holds it", async () => {
    const { entry, runs } = await createMeltingEntry("success");
    entry.invalidate();

    const onFresh = vi.fn();
    void entry.waitFor((state) => !state.payload.isStale).then(onFresh);
    await flushMicrotasks();
    expect(runs).toHaveLength(1);
    expect(onFresh).not.toHaveBeenCalled();

    const release = entry.holdManually();
    await flushMicrotasks();
    expect(onFresh).toHaveBeenCalledTimes(1);
    release();
  });

  it("retry() on a marked failed entry clears the mark and runs as usual", async () => {
    const { entry, runs } = await createMeltingEntry("error");
    entry.invalidate();

    entry.retry();

    expect(isStale(entry)).toBe(false);
    expect(runs).toHaveLength(2);
    expect(payloadOf(entry)).toMatchObject({ status: "pending", error: expect.any(Error) });

    // The retry's run has satisfied the invalidation: a later hold starts nothing.
    runs[1]!.resolve(3);
    await flushMicrotasks();
    entry.holdManually();
    expect(runs).toHaveLength(2);
  });

  it("complete() before the first hold: no revalidation, subscribers just complete", async () => {
    const { entry, runs } = await createMeltingEntry("success");
    entry.invalidate();

    entry.complete();

    let isCompleted = false;
    entry.obs.subscribe({ complete: () => (isCompleted = true) });

    expect(isCompleted).toBe(true);
    expect(runs).toHaveLength(1);
  });

  it("the mark is consumed by the revalidation: the next hold starts nothing", async () => {
    const { entry, runs } = await createMeltingEntry("success");
    entry.invalidate();

    const release = entry.holdManually();
    runs[1]!.resolve(2);
    await flushMicrotasks();
    release();

    entry.holdManually();
    expect(runs).toHaveLength(2);
  });
});

// ==================== Hydration ====================

describe("QueryCacheEntry — initial state marked stale", () => {
  it("starts as marked settled data and runs no query until held", async () => {
    const queryFn = vi.fn(async () => "fresh");
    const onMelting = vi.fn();
    const entry = createEntry<number, string>({
      keyedArgs: toKeyed(1),
      queryFn,
      initialState: { status: "success", args: 1, data: "snapshot", isStale: true, updatedAt: 1000 },
      onMelting,
    });

    expect(entry.peek()).toMatchObject({
      inFlight: null,
      payload: { status: "success", data: "snapshot", updatedAt: 1000, isStale: true },
    });
    expect(entry.isMelting).toBe(true);
    expect(queryFn).not.toHaveBeenCalled();

    const first = entry.holdManually();
    const second = entry.holdManually();

    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: "snapshot", isStale: false });

    first();
    expect(onMelting).not.toHaveBeenCalled();
    second();
    expect(onMelting).toHaveBeenCalledTimes(1);

    await flushMicrotasks();
    expect(payloadOf(entry)).toMatchObject({ status: "success", data: "fresh", isStale: false });
  });

  it("a plain waitFor for data settles with the snapshot at once, holding nothing", async () => {
    const queryFn = vi.fn(async () => "fresh");
    const entry = createEntry<number, string>({
      keyedArgs: toKeyed(1),
      queryFn,
      initialState: { status: "success", args: 1, data: "snapshot", isStale: true },
    });

    await expect(entry.waitFor((state) => state.payload.status === "success")).resolves.toMatchObject({
      payload: { data: "snapshot" },
    });
    expect(entry.isMelting).toBe(true);
    expect(queryFn).not.toHaveBeenCalled();
  });

  it("a stale pending initial state runs nothing until the first hold starts the owed run", async () => {
    const queryFn = vi.fn(async () => "fresh");
    const entry = createEntry<number, string>({
      keyedArgs: toKeyed(1),
      queryFn,
      initialState: { status: "pending", args: 1, isStale: true },
    });

    expect(entry.peek()).toMatchObject({ inFlight: null, payload: { status: "pending", isStale: true } });
    expect(queryFn).not.toHaveBeenCalled();

    entry.holdManually();

    expect(queryFn).toHaveBeenCalledTimes(1);
    expect(payloadOf(entry)).toMatchObject({ status: "pending", isStale: false });
    await flushMicrotasks();
    expect(payloadOf(entry)).toMatchObject({ status: "success", data: "fresh" });
  });
});

// ==================== Invalidation in flight ====================

/**
* `invalidate()` while a promise run is in flight (`pending` / `invalidating`).
* One rule drives every cell: the entry revalidates when it is held, nothing is
* in flight and the mark is set — checked in `invalidate()` itself, on the
* settle of any run and on the first hold. `cancel` (the default) aborts the
* run to get there at once; `trail` lets it settle first; `join` takes the run
* as the answer and does nothing.
*/
describe("QueryCacheEntry — invalidate() with a promise run in flight", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A held entry parked in `invalidating`: run 1 delivered `1`, run 2 is in flight. */
  async function createInvalidating(options: { isHeld?: boolean; invalidateInFlight?: TInFlightPolicy } = {}) {
    const { entry, runs, release } = createControlledEntry({ invalidateInFlight: options.invalidateInFlight });
    runs[0]!.resolve(1);
    await flushMicrotasks();
    entry.invalidate();
    expect(payloadOf(entry).status).toBe("invalidating");
    expect(runs).toHaveLength(2);
    if (options.isHeld === false) {
      release();
      expect(entry.isMelting).toBe(true);
    }
    return { entry, runs, release };
  }

  it("never warns: a run in flight is a normal state to invalidate from", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const held = createControlledEntry();
    held.entry.invalidate();
    held.entry.invalidate({ inFlight: "trail" });

    const melting = createControlledEntry({ isHeld: false });
    melting.entry.invalidate();
    melting.entry.invalidate({ inFlight: "trail" });

    const joined = createControlledEntry({ invalidateInFlight: "join" });
    joined.entry.invalidate();
    joined.entry.invalidate({ inFlight: "join" });

    expect(warn).not.toHaveBeenCalled();
  });

  // ---------- cancel ----------

  describe("cancel (default)", () => {
    it("active, pending: aborts the run and starts another at once; the status does not change", async () => {
      const { entry, runs } = createControlledEntry();

      entry.invalidate();

      expect(runs).toHaveLength(2);
      expect(runs[0]!.signal.aborted).toBe(true);
      expect(runs[1]!.signal.aborted).toBe(false);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "pending", error: null });

      // The aborted run's late result is ignored.
      runs[0]!.resolve(1);
      await flushMicrotasks();
      expect(payloadOf(entry).status).toBe("pending");

      runs[1]!.resolve(2);
      await flushMicrotasks();
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });
    });

    it("active, invalidating: aborts the run and starts another at once; the data stays on screen", async () => {
      const { entry, runs } = await createInvalidating();

      entry.invalidate();

      expect(runs).toHaveLength(3);
      expect(runs[1]!.signal.aborted).toBe(true);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1 });

      runs[2]!.resolve(3);
      await flushMicrotasks();
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 3 });
    });

    it("melting, pending: aborts the run and marks the entry; the status stays pending", async () => {
      const { entry, runs } = createControlledEntry({ isHeld: false });

      entry.invalidate();

      expect(runs).toHaveLength(1);
      expect(runs[0]!.signal.aborted).toBe(true);
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry).status).toBe("pending");

      // The aborted run's settle neither clears the mark nor revalidates.
      runs[0]!.resolve(1);
      await flushMicrotasks();
      expect(isStale(entry)).toBe(true);
      expect(runs).toHaveLength(1);
      expect(payloadOf(entry).status).toBe("pending");
    });

    it("melting, pending: the first hold runs the query from pending, clearing the mark", async () => {
      const { entry, runs } = createControlledEntry({ isHeld: false });
      entry.invalidate();

      const statuses: string[] = [];
      const subscription = entry.obs.subscribe((state) => statuses.push(state.payload.status));

      expect(runs).toHaveLength(2);
      expect(isStale(entry)).toBe(false);
      expect(statuses).toEqual(["pending"]);

      runs[1]!.resolve(2);
      await flushMicrotasks();
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });
      subscription.unsubscribe();
    });

    it("melting, invalidating: aborts the run and marks the entry; the status stays invalidating", async () => {
      const { entry, runs } = await createInvalidating({ isHeld: false });

      entry.invalidate();

      expect(runs).toHaveLength(2);
      expect(runs[1]!.signal.aborted).toBe(true);
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1 });

      // The aborted run's late failure is ignored as well.
      runs[1]!.reject(new Error("late"));
      await flushMicrotasks();
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1 });
    });

    it("melting, invalidating: the first hold runs the query from invalidating, clearing the mark", async () => {
      const { entry, runs } = await createInvalidating({ isHeld: false });
      entry.invalidate();

      const release = entry.holdManually();

      expect(runs).toHaveLength(3);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1 });

      runs[2]!.resolve(3);
      await flushMicrotasks();
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 3 });
      release();
    });

    it("a held waitFor on a cancelled melting run resolves with the run its hold starts", async () => {
      const { entry, runs } = createControlledEntry({ isHeld: false });
      entry.invalidate();
      expect(runs).toHaveLength(1);

      const fetched = entry.waitFor(isSuccess, { hold: true });
      expect(runs).toHaveLength(2);

      runs[1]!.resolve(2);
      await expect(fetched).resolves.toMatchObject({ payload: { data: 2 } });
    });
  });

  // ---------- trail ----------

  describe("trail", () => {
    it("distinguishes cached data, the trailed failure and the fresh outcome", async () => {
      const { entry, runs } = await createInvalidating({ invalidateInFlight: "trail" });
      entry.invalidate();

      const loaded = entry.waitFor(Predicate.isLoaded);
      const settled = entry.waitFor(Predicate.isSettled);
      const revalidated = entry.waitFor(Predicate.isRevalidated);
      const success = entry.waitFor(Predicate.isSuccess);

      runs[1]!.reject(new Error("trailed"));
      await flushMicrotasks();
      runs[2]!.resolve(3);

      await expect(loaded).resolves.toMatchObject({ payload: { status: "invalidating", data: 1 } });
      await expect(settled).resolves.toMatchObject({ payload: { status: "invalidate-error", isStale: true } });
      await expect(revalidated).resolves.toMatchObject({ payload: { status: "success", data: 3 } });
      await expect(success).resolves.toMatchObject({ payload: { data: 3 } });
    });

    it("active, pending: marks the entry and lets the run settle; the settle revalidates at once", async () => {
      const { entry, runs } = createControlledEntry({ invalidateInFlight: "trail" });

      entry.invalidate();

      expect(runs).toHaveLength(1);
      expect(runs[0]!.signal.aborted).toBe(false);
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry).status).toBe("pending");

      const statuses: string[] = [];
      const subscription = entry.obs.subscribe((state) => statuses.push(state.payload.status));
      const landed = entry.waitFor(isSuccess);
      runs[0]!.resolve(1);
      await flushMicrotasks();

      // The run's data landed and the revalidation it owed started in the same
      // batch: subscribers see the revalidation only.
      await expect(landed).resolves.toMatchObject({ payload: { status: "success", data: 1, isStale: true } });
      expect(statuses).toEqual(["pending", "invalidating"]);
      expect(runs).toHaveLength(2);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1, error: null });

      runs[1]!.resolve(2);
      await flushMicrotasks();
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });
      subscription.unsubscribe();
    });

    it("active, pending, run fails: the failure lands in error and the revalidation restarts from pending", async () => {
      const { entry, runs } = createControlledEntry({ invalidateInFlight: "trail" });
      entry.invalidate();

      const statuses: string[] = [];
      const subscription = entry.obs.subscribe((state) => statuses.push(state.payload.status));
      const failed = entry.waitFor((state) => state.payload.status === "error");
      const failure = new Error("boom");
      runs[0]!.reject(failure);
      await flushMicrotasks();

      await expect(failed).resolves.toMatchObject({ payload: { error: failure, isStale: true } });
      expect(statuses).toEqual(["pending", "pending"]);
      expect(runs).toHaveLength(2);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "pending", error: null });
      subscription.unsubscribe();
    });

    it("active, invalidating: marks the entry and lets the run settle; the settle revalidates at once", async () => {
      const { entry, runs } = await createInvalidating({ invalidateInFlight: "trail" });

      entry.invalidate();

      expect(runs).toHaveLength(2);
      expect(runs[1]!.signal.aborted).toBe(false);
      expect(isStale(entry)).toBe(true);

      runs[1]!.resolve(2);
      await flushMicrotasks();

      expect(runs).toHaveLength(3);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 2, error: null });

      runs[2]!.resolve(3);
      await flushMicrotasks();
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 3 });
    });

    it("active, invalidating, run fails: invalidate-error, then the revalidation clears the failure", async () => {
      const { entry, runs } = await createInvalidating({ invalidateInFlight: "trail" });
      entry.invalidate();

      runs[1]!.reject(new Error("boom"));
      await flushMicrotasks();

      expect(runs).toHaveLength(3);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1, error: null });
    });

    it("a waitFor for success settles with the trailed run's result, not the revalidation's", async () => {
      const { entry, runs } = createControlledEntry({ invalidateInFlight: "trail" });
      const fetched = entry.waitFor(isSuccess);
      entry.invalidate();

      runs[0]!.resolve(1);
      await expect(fetched).resolves.toMatchObject({ payload: { data: 1 } });
      expect(runs).toHaveLength(2);
    });

    it("a second invalidate() while trailing is a no-op", async () => {
      const { entry, runs } = createControlledEntry({ invalidateInFlight: "trail" });
      entry.invalidate();
      entry.invalidate();

      expect(runs).toHaveLength(1);
      runs[0]!.resolve(1);
      await flushMicrotasks();
      // One revalidation for both marks.
      expect(runs).toHaveLength(2);
    });

    it("melting, pending: marks the entry; the settle does nothing; the first hold revalidates", async () => {
      const { entry, runs } = createControlledEntry({ isHeld: false, invalidateInFlight: "trail" });

      entry.invalidate();

      expect(runs).toHaveLength(1);
      expect(runs[0]!.signal.aborted).toBe(false);
      expect(isStale(entry)).toBe(true);

      runs[0]!.resolve(1);
      await flushMicrotasks();

      // Settled with the mark kept: nobody is looking.
      expect(runs).toHaveLength(1);
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 1 });

      const release = entry.holdManually();
      expect(runs).toHaveLength(2);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1 });
      release();
    });

    it("melting, invalidating: marks the entry; the settle does nothing; the first hold revalidates", async () => {
      const { entry, runs } = await createInvalidating({ isHeld: false, invalidateInFlight: "trail" });

      entry.invalidate();

      expect(runs).toHaveLength(2);
      expect(runs[1]!.signal.aborted).toBe(false);
      expect(isStale(entry)).toBe(true);

      runs[1]!.resolve(2);
      await flushMicrotasks();

      expect(runs).toHaveLength(2);
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });

      entry.holdManually();
      expect(runs).toHaveLength(3);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 2 });
    });

    it("a hold taken while trailing starts nothing: the settle revalidates, because the entry is now held", async () => {
      const { entry, runs } = createControlledEntry({ isHeld: false, invalidateInFlight: "trail" });
      entry.invalidate();

      const release = entry.holdManually();
      // In flight: the hold has nothing to start yet.
      expect(runs).toHaveLength(1);
      expect(isStale(entry)).toBe(true);

      runs[0]!.resolve(1);
      await flushMicrotasks();

      expect(runs).toHaveLength(2);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1 });
      release();
    });

    it("a release before the settle turns the trailing run into a mark: the settle does nothing", async () => {
      const { entry, runs, release } = createControlledEntry({ invalidateInFlight: "trail" });
      entry.invalidate();
      release();

      runs[0]!.resolve(1);
      await flushMicrotasks();

      expect(runs).toHaveLength(1);
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 1 });
    });

    it("retry() on the failed trailed run of a melting entry clears the mark", async () => {
      const { entry, runs } = createControlledEntry({ isHeld: false, invalidateInFlight: "trail" });
      entry.invalidate();
      runs[0]!.reject(new Error("boom"));
      await flushMicrotasks();
      expect(payloadOf(entry).status).toBe("error");
      expect(isStale(entry)).toBe(true);

      entry.retry();

      expect(isStale(entry)).toBe(false);
      expect(runs).toHaveLength(2);
    });
  });

  // ---------- join ----------

  describe("join", () => {
    it("active, pending: a no-op — the run is not aborted, the entry is not marked, the settle re-queries nothing", async () => {
      const { entry, runs } = createControlledEntry({ invalidateInFlight: "join" });

      entry.invalidate();

      expect(runs).toHaveLength(1);
      expect(runs[0]!.signal.aborted).toBe(false);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry).status).toBe("pending");

      const statuses: string[] = [];
      const subscription = entry.obs.subscribe((state) => statuses.push(state.payload.status));
      runs[0]!.resolve(1);
      await flushMicrotasks();

      // The joined run's result is the answer to the invalidation.
      expect(statuses).toEqual(["pending", "success"]);
      expect(runs).toHaveLength(1);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 1 });
      subscription.unsubscribe();
    });

    it("active, invalidating: a no-op — the revalidation in flight settles and nothing follows it", async () => {
      const { entry, runs } = await createInvalidating({ invalidateInFlight: "join" });

      entry.invalidate();

      expect(runs).toHaveLength(2);
      expect(runs[1]!.signal.aborted).toBe(false);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1 });

      runs[1]!.resolve(2);
      await flushMicrotasks();

      expect(runs).toHaveLength(2);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });
    });

    it("active, pending, run fails: the failure lands in error and nothing re-queries", async () => {
      const { entry, runs } = createControlledEntry({ invalidateInFlight: "join" });
      entry.invalidate();

      runs[0]!.reject(new Error("boom"));
      await flushMicrotasks();

      expect(runs).toHaveLength(1);
      expect(payloadOf(entry).status).toBe("error");
    });

    it("melting, pending: a no-op — not marked, so the first hold after the settle starts nothing", async () => {
      const { entry, runs } = createControlledEntry({ isHeld: false, invalidateInFlight: "join" });

      entry.invalidate();

      expect(runs[0]!.signal.aborted).toBe(false);
      expect(isStale(entry)).toBe(false);

      runs[0]!.resolve(1);
      await flushMicrotasks();

      const release = entry.holdManually();
      expect(runs).toHaveLength(1);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 1 });
      release();
    });

    it("melting, invalidating: a no-op — not marked, the run settles as usual", async () => {
      const { entry, runs } = await createInvalidating({ isHeld: false, invalidateInFlight: "join" });

      entry.invalidate();

      expect(runs[1]!.signal.aborted).toBe(false);
      expect(isStale(entry)).toBe(false);

      runs[1]!.resolve(2);
      await flushMicrotasks();
      entry.holdManually();

      expect(runs).toHaveLength(2);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });
    });

    it("a waitFor for success settles with the joined run's result", async () => {
      const { entry, runs } = createControlledEntry({ invalidateInFlight: "join" });
      const fetched = entry.waitFor(isSuccess);
      entry.invalidate();

      runs[0]!.resolve(1);
      await expect(fetched).resolves.toMatchObject({ payload: { data: 1 } });
      expect(runs).toHaveLength(1);
    });

    it("leaves a mark set earlier (by a trailing call) as it is: the settle still revalidates", async () => {
      const { entry, runs } = createControlledEntry({ invalidateInFlight: "join" });
      entry.invalidate({ inFlight: "trail" });
      expect(isStale(entry)).toBe(true);

      entry.invalidate();
      expect(isStale(entry)).toBe(true);

      runs[0]!.resolve(1);
      await flushMicrotasks();
      expect(runs).toHaveLength(2);
      expect(isStale(entry)).toBe(false);
    });
  });

  // ---------- the call parameter ----------

  describe("a rebase that discards its own result (consistency violation)", () => {
    /** A held entry with data and a run in flight behind a pending patch on `items[0]`. */
    function createPatchedInvalidating(options: { invalidateInFlight?: TInFlightPolicy } = {}) {
      const runs: { resolve: (value: TData) => void; signal: AbortSignal }[] = [];
      const entry = createEntry<void, TData>({
        invalidateInFlight: options.invalidateInFlight,
        queryFn: (_args, signal) =>
          new Promise<TData>((resolve) => {
            runs.push({ resolve, signal });
          }),
      });
      const release = entry.holdManually();
      runs[0]!.resolve({ items: [{ n: 1 }] });
      return { entry, runs, release };
    }

    it("held: the run settled nothing, so the entry re-queries at once and stays invalidating", async () => {
      const { entry, runs } = createPatchedInvalidating();
      await flushMicrotasks();
      entry.invalidate();
      entry.createPatch((draft) => {
        draft.items[0]!.n = 99;
      });

      // The patch cannot replay over an empty list: the result is discarded.
      runs[1]!.resolve({ items: [] });
      await flushMicrotasks();

      expect(runs).toHaveLength(3);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: { items: [{ n: 99 }] } });

      runs[2]!.resolve({ items: [{ n: 5 }] });
      await flushMicrotasks();
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: { items: [{ n: 5 }] } });
    });

    it("melting: the violation only marks the entry; the first hold re-queries", async () => {
      const { entry, runs, release } = createPatchedInvalidating();
      await flushMicrotasks();
      entry.invalidate();
      entry.createPatch((draft) => {
        draft.items[0]!.n = 99;
      });
      release();
      expect(entry.isMelting).toBe(true);

      runs[1]!.resolve({ items: [] });
      await flushMicrotasks();

      // Nobody is looking: no follow-up run, the entry owes one.
      expect(runs).toHaveLength(2);
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry).status).toBe("invalidating");

      entry.holdManually();
      expect(runs).toHaveLength(3);
      expect(isStale(entry)).toBe(false);

      runs[2]!.resolve({ items: [{ n: 5 }] });
      await flushMicrotasks();
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: { items: [{ n: 5 }] } });
    });

    it("under a join default a violation raised by a settled promise run re-queries: that run is no longer in flight to join", async () => {
      const { entry, runs } = createPatchedInvalidating({ invalidateInFlight: "join" });
      await flushMicrotasks();
      entry.invalidate();
      entry.createPatch((draft) => {
        draft.items[0]!.n = 99;
      });

      runs[1]!.resolve({ items: [] });
      await flushMicrotasks();

      expect(runs).toHaveLength(3);
      expect(payloadOf(entry).status).toBe("invalidating");
    });

    // The dropped patches' changes stay in `data` until the re-query lands:
    // they are the base now, and no later patch settle may roll them back.

    it("a dropped patch settling afterwards leaves the data as it is", async () => {
      const { entry, runs } = createPatchedInvalidating();
      await flushMicrotasks();
      entry.invalidate();
      const dropped = entry.createPatch((draft) => {
        draft.items[0]!.n = 99;
      })!;
      runs[1]!.resolve({ items: [] });
      await flushMicrotasks();
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: { items: [{ n: 99 }] } });

      dropped.commit();

      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: { items: [{ n: 99 }] } });
    });

    it("a patch made afterwards and aborted rolls back to the data it was made on", async () => {
      const { entry, runs } = createPatchedInvalidating();
      await flushMicrotasks();
      entry.invalidate();
      entry.createPatch((draft) => {
        draft.items[0]!.n = 99;
      });
      runs[1]!.resolve({ items: [] });
      await flushMicrotasks();

      const next = entry.createPatch((draft) => {
        draft.items[0]!.n = 100;
      })!;
      expect(payloadOf(entry).data).toEqual({ items: [{ n: 100 }] });

      next.abort();

      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: { items: [{ n: 99 }] } });
    });

    // Until a server answer lands, the data is not one: the flag stays up
    // through later patches and settles — which must not re-query again.

    it("keeps the violation flagged through later patches and settles until the re-query lands", async () => {
      const { entry, runs } = createPatchedInvalidating();
      await flushMicrotasks();
      entry.invalidate();
      const dropped = entry.createPatch((draft) => {
        draft.items[0]!.n = 99;
      })!;
      runs[1]!.resolve({ items: [] });
      await flushMicrotasks();
      expect(runs).toHaveLength(3);

      dropped.commit();
      const next = entry.createPatch((draft) => {
        draft.items[0]!.n = 100;
      })!;
      expect(payloadOf(entry)).toMatchObject({ patchState: { isConsistencyViolation: true } });
      next.commit();

      expect(payloadOf(entry)).toMatchObject({
        status: "invalidating",
        data: { items: [{ n: 100 }] },
        patchState: { isConsistencyViolation: true, patches: [] },
      });
      expect(runs).toHaveLength(3);
      expect(runs[2]!.signal.aborted).toBe(false);

      runs[2]!.resolve({ items: [{ n: 5 }] });
      await flushMicrotasks();
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: { items: [{ n: 5 }] }, patchState: null });
    });

    it("a later settle that cannot replay re-queries again", async () => {
      const { entry, runs } = createPatchedInvalidating();
      await flushMicrotasks();
      entry.invalidate();
      entry.createPatch((draft) => {
        draft.items[0]!.n = 99;
      });
      runs[1]!.resolve({ items: [] });
      await flushMicrotasks();

      const pushed = entry.createPatch((draft) => {
        draft.items.push({ n: 2 });
      })!;
      entry.createPatch((draft) => {
        draft.items[1]!.n = 3;
      });
      pushed.abort();

      expect(runs).toHaveLength(4);
      expect(runs[2]!.signal.aborted).toBe(true);
      expect(payloadOf(entry)).toMatchObject({
        status: "invalidating",
        patchState: { isConsistencyViolation: true },
      });
    });
  });

  describe("the call parameter overrides the entry's default", () => {
    it("{ inFlight: 'join' } on a cancel entry is a no-op for the run in flight", () => {
      const { entry, runs } = createControlledEntry();

      entry.invalidate({ inFlight: "join" });

      expect(runs).toHaveLength(1);
      expect(runs[0]!.signal.aborted).toBe(false);
      expect(isStale(entry)).toBe(false);
    });

    it("{ inFlight: 'cancel' } / { inFlight: 'trail' } on a join entry override it", () => {
      const cancel = createControlledEntry({ invalidateInFlight: "join" });
      cancel.entry.invalidate({ inFlight: "cancel" });
      expect(cancel.runs).toHaveLength(2);
      expect(cancel.runs[0]!.signal.aborted).toBe(true);

      const trail = createControlledEntry({ invalidateInFlight: "join" });
      trail.entry.invalidate({ inFlight: "trail" });
      expect(trail.runs).toHaveLength(1);
      expect(isStale(trail.entry)).toBe(true);
    });

    it("{ inFlight: 'trail' } on a cancel entry marks instead of aborting", () => {
      const { entry, runs } = createControlledEntry();

      entry.invalidate({ inFlight: "trail" });

      expect(runs).toHaveLength(1);
      expect(runs[0]!.signal.aborted).toBe(false);
      expect(isStale(entry)).toBe(true);
    });

    it("{ inFlight: 'cancel' } on a trail entry aborts and restarts", () => {
      const { entry, runs } = createControlledEntry({ invalidateInFlight: "trail" });

      entry.invalidate({ inFlight: "cancel" });

      expect(runs).toHaveLength(2);
      expect(runs[0]!.signal.aborted).toBe(true);
      expect(isStale(entry)).toBe(false);
    });

    it("an empty options object falls back to the entry's default", () => {
      const { entry, runs } = createControlledEntry({ invalidateInFlight: "trail" });

      entry.invalidate({});

      expect(runs).toHaveLength(1);
      expect(isStale(entry)).toBe(true);
    });
  });
});

/**
* `invalidate()` while a stream run is in flight. For a stream "in flight" is
* an open subscription — `success` with a live stream included — so `trail`
* waits for the stream to complete or fail, an emission never clears the
* mark, and `join` leaves the open stream as it is.
*/
describe("QueryCacheEntry — invalidate() with a stream run in flight", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Subscriber handle and counters of a cold stream, one subscriber at a time. */
  function trackedStream<T>() {
    const state = {
      subscribeCount: 0,
      teardownCount: 0,
      subscriber: null as { next: (v: T) => void; error: (e: unknown) => void; complete: () => void } | null,
    };
    const stream = new Observable<T>((subscriber) => {
      state.subscribeCount += 1;
      state.subscriber = subscriber;
      return () => {
        state.teardownCount += 1;
      };
    });
    return { stream, state };
  }

  function createStreamEntry(options: { isHeld?: boolean; invalidateInFlight?: TInFlightPolicy } = {}) {
    const { stream, state } = trackedStream<number>();
    const entry = createEntry<void, number>({
      queryFn: () => stream,
      invalidateInFlight: options.invalidateInFlight,
    });
    const release = options.isHeld === false ? () => {} : entry.holdManually();
    return { entry, state, release };
  }

  describe("cancel (default)", () => {
    it("active, before the first emission: unsubscribes and resubscribes; the status stays pending", () => {
      const { entry, state } = createStreamEntry();

      entry.invalidate();

      expect(state.teardownCount).toBe(1);
      expect(state.subscribeCount).toBe(2);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry).status).toBe("pending");

      state.subscriber!.next(2);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });
    });

    it("active, stream open with data: unsubscribes and resubscribes; the first emission rebases", () => {
      const { entry, state } = createStreamEntry();
      state.subscriber!.next(1);

      entry.invalidate();

      expect(state.teardownCount).toBe(1);
      expect(state.subscribeCount).toBe(2);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1 });

      state.subscriber!.next(2);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });
    });

    it("a rebase discarded on the new stream's first emission restarts the stream (cancel semantics)", () => {
      const { stream, state } = trackedStream<TData>();
      const entry = createEntry<void, TData>({ queryFn: () => stream });
      entry.holdManually();
      state.subscriber!.next({ items: [{ n: 1 }] });

      entry.invalidate();
      expect(state.subscribeCount).toBe(2);
      const run2 = state.subscriber!;
      entry.createPatch((draft) => {
        draft.items[0]!.n = 99;
      });

      // The patch cannot replay over an empty list: the emission is
      // discarded and the violation invalidates under the entry's
      // policy — `cancel` reopens the stream at once.
      run2.next({ items: [] });

      expect(state.teardownCount).toBe(2);
      expect(state.subscribeCount).toBe(3);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: { items: [{ n: 99 }] } });

      state.subscriber!.next({ items: [{ n: 5 }] });
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: { items: [{ n: 5 }] } });
    });

    it("melting, stream open with data: unsubscribes now and marks the entry; the first hold resubscribes", () => {
      const { entry, state } = createStreamEntry({ isHeld: false });
      const run1 = state.subscriber!;
      run1.next(1);

      entry.invalidate();

      // The data is declared unreliable: the socket is not worth keeping.
      expect(state.teardownCount).toBe(1);
      expect(state.subscribeCount).toBe(1);
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 1 });

      // The torn-down producer keeps pushing — it no longer reaches the entry.
      run1.next(99);
      expect(payloadOf(entry).data).toBe(1);

      entry.holdManually();
      expect(state.subscribeCount).toBe(2);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1 });

      state.subscriber!.next(2);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });
    });

    it("melting, before the first emission: unsubscribes now and marks; the first hold resubscribes from pending", () => {
      const { entry, state } = createStreamEntry({ isHeld: false });

      entry.invalidate();

      expect(state.teardownCount).toBe(1);
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry).status).toBe("pending");

      entry.holdManually();
      expect(state.subscribeCount).toBe(2);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry).status).toBe("pending");
    });
  });

  describe("trail", () => {
    it("active, stream open with data: marks; emissions land without clearing the mark; completion resubscribes", () => {
      const { entry, state } = createStreamEntry({ invalidateInFlight: "trail" });
      const run1 = state.subscriber!;
      run1.next(1);

      entry.invalidate();

      expect(state.teardownCount).toBe(0);
      expect(state.subscribeCount).toBe(1);
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 1 });

      run1.next(2);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });
      expect(isStale(entry)).toBe(true);

      run1.complete();

      expect(state.subscribeCount).toBe(2);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 2, error: null });

      state.subscriber!.next(3);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 3 });
    });

    it("active, stream open with data: a stream error lands in invalidate-error and then revalidates", async () => {
      const { entry, state } = createStreamEntry({ invalidateInFlight: "trail" });
      const run1 = state.subscriber!;
      run1.next(1);
      entry.invalidate();

      const statuses: string[] = [];
      const subscription = entry.obs.subscribe((s) => statuses.push(s.payload.status));
      const failed = entry.waitFor((s) => s.payload.status === "invalidate-error");
      const failure = new Error("boom");
      run1.error(failure);

      await expect(failed).resolves.toMatchObject({ payload: { error: failure, data: 1 } });
      expect(statuses).toEqual(["success", "invalidating"]);
      expect(state.subscribeCount).toBe(2);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1, error: null });
      subscription.unsubscribe();
    });

    it("active, before the first emission: the first emission does not clear the mark; completion does", () => {
      const { entry, state } = createStreamEntry({ invalidateInFlight: "trail" });
      const run1 = state.subscriber!;

      entry.invalidate();
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry).status).toBe("pending");

      run1.next(1);
      // `success` with an open stream is still in flight under trail.
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 1 });
      expect(isStale(entry)).toBe(true);
      expect(state.subscribeCount).toBe(1);

      run1.complete();
      expect(state.subscribeCount).toBe(2);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 1 });
    });

    it("active, empty completion: the run fails with EmptyStreamError and the revalidation restarts from pending", async () => {
      const { entry, state } = createStreamEntry({ invalidateInFlight: "trail" });
      entry.invalidate();

      const statuses: string[] = [];
      const subscription = entry.obs.subscribe((s) => statuses.push(s.payload.status));
      const failed = entry.waitFor((s) => s.payload.status === "error");
      state.subscriber!.complete();

      await expect(failed).resolves.toMatchObject({ payload: { error: expect.any(EmptyStreamError) } });
      expect(statuses).toEqual(["pending", "pending"]);
      expect(state.subscribeCount).toBe(2);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "pending", error: null });
      subscription.unsubscribe();
    });

    it("melting, stream open with data: marks and keeps the stream; completion does nothing; the first hold resubscribes", () => {
      const { entry, state } = createStreamEntry({ isHeld: false, invalidateInFlight: "trail" });
      const run1 = state.subscriber!;
      run1.next(1);

      entry.invalidate();

      expect(state.teardownCount).toBe(0);
      expect(isStale(entry)).toBe(true);

      run1.next(2);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });
      expect(isStale(entry)).toBe(true);

      run1.complete();
      expect(state.subscribeCount).toBe(1);
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });

      entry.holdManually();
      expect(state.subscribeCount).toBe(2);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: 2 });
    });

    it("melting, stream still open: the first hold trusts the trailed stream and waits for its completion", () => {
      const { entry, state } = createStreamEntry({ isHeld: false, invalidateInFlight: "trail" });
      state.subscriber!.next(1);
      entry.invalidate();

      entry.holdManually();

      // Held, marked, a run in flight: the hold waits for the stream.
      expect(state.teardownCount).toBe(0);
      expect(state.subscribeCount).toBe(1);
      expect(isStale(entry)).toBe(true);

      state.subscriber!.complete();
      expect(state.subscribeCount).toBe(2);
      expect(isStale(entry)).toBe(false);
    });

    it("a rebase discarded on the new stream's first emission trails too: the stream lives on, its next emission settles", () => {
      const { stream, state } = trackedStream<TData>();
      const entry = createEntry<void, TData>({ queryFn: () => stream, invalidateInFlight: "trail" });
      entry.holdManually();
      state.subscriber!.next({ items: [{ n: 1 }] });

      // Run 2 opened by an explicit cancel; the violation below falls
      // back to the entry's own policy.
      entry.invalidate({ inFlight: "cancel" });
      expect(state.subscribeCount).toBe(2);
      const run2 = state.subscriber!;
      entry.createPatch((draft) => {
        draft.items[0]!.n = 99;
      });

      // Discarded: under `trail` the open stream is trusted and kept.
      run2.next({ items: [] });

      expect(state.teardownCount).toBe(1);
      expect(state.subscribeCount).toBe(2);
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: { items: [{ n: 99 }] } });

      // The next emission rebases over the now empty patch list and lands
      // in a clean success; the mark waits for the stream to complete.
      run2.next({ items: [{ n: 5 }] });
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: { items: [{ n: 5 }] } });
      expect(isStale(entry)).toBe(true);

      run2.complete();
      expect(state.subscribeCount).toBe(3);
      expect(isStale(entry)).toBe(false);
    });

    it("a consistency violation on a stream emission trails too: the stream lives on until it completes", () => {
      const { stream, state } = trackedStream<TData>();
      const entry = createEntry<void, TData>({ queryFn: () => stream, invalidateInFlight: "trail" });
      entry.holdManually();
      const run1 = state.subscriber!;
      run1.next({ items: [{ n: 1 }] });

      // A pending patch on items[0]; the next emission drops the item, so
      // the patch cannot be replayed — a consistency violation.
      entry.createPatch((draft) => {
        draft.items[0]!.n = 99;
      });
      run1.next({ items: [] });

      expect(state.teardownCount).toBe(0);
      expect(isStale(entry)).toBe(true);

      run1.complete();
      expect(state.subscribeCount).toBe(2);
      expect(isStale(entry)).toBe(false);
    });
  });

  describe("join", () => {
    it("active, stream open with data: a no-op — the stream lives on, nothing is marked, completion resubscribes nothing", () => {
      const { entry, state } = createStreamEntry({ invalidateInFlight: "join" });
      const run1 = state.subscriber!;
      run1.next(1);

      entry.invalidate();

      expect(state.teardownCount).toBe(0);
      expect(state.subscribeCount).toBe(1);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 1 });

      run1.next(2);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });

      run1.complete();
      expect(state.subscribeCount).toBe(1);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 2 });
    });

    it("active, before the first emission: a no-op — the first emission settles the entry", () => {
      const { entry, state } = createStreamEntry({ invalidateInFlight: "join" });

      entry.invalidate();
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry).status).toBe("pending");

      state.subscriber!.next(1);
      state.subscriber!.complete();

      expect(state.subscribeCount).toBe(1);
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: 1 });
    });

    it("melting, stream open with data: a no-op — the stream is kept, the first hold starts nothing", () => {
      const { entry, state } = createStreamEntry({ isHeld: false, invalidateInFlight: "join" });
      state.subscriber!.next(1);

      entry.invalidate();

      expect(state.teardownCount).toBe(0);
      expect(isStale(entry)).toBe(false);

      entry.holdManually();
      expect(state.subscribeCount).toBe(1);
      expect(isStale(entry)).toBe(false);
    });

    // Consistency violations re-query through `invalidate()` under the
    // entry's own policy — `join` included: the open stream is trusted to
    // bring the correction itself.

    it("a rebase discarded on the new stream's first emission joins: the stream lives on unmarked, completion re-queries nothing", () => {
      const { stream, state } = trackedStream<TData>();
      const entry = createEntry<void, TData>({ queryFn: () => stream, invalidateInFlight: "join" });
      entry.holdManually();
      state.subscriber!.next({ items: [{ n: 1 }] });

      entry.invalidate({ inFlight: "cancel" });
      expect(state.subscribeCount).toBe(2);
      const run2 = state.subscriber!;
      entry.createPatch((draft) => {
        draft.items[0]!.n = 99;
      });

      run2.next({ items: [] });

      expect(state.teardownCount).toBe(1);
      expect(state.subscribeCount).toBe(2);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry).status).toBe("invalidating");

      // The next emission rebases over the now empty patch list.
      run2.next({ items: [{ n: 5 }] });
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: { items: [{ n: 5 }] } });

      run2.complete();
      expect(state.subscribeCount).toBe(2);
      expect(isStale(entry)).toBe(false);
    });

    /** Join entry, held: stream 2's first emission is discarded by a violation and joined. */
    function createJoinedDiscardedRebase() {
      const { stream, state } = trackedStream<TData>();
      const entry = createEntry<void, TData>({ queryFn: () => stream, invalidateInFlight: "join" });
      const release = entry.holdManually();
      state.subscriber!.next({ items: [{ n: 1 }] });

      entry.invalidate({ inFlight: "cancel" });
      const run2 = state.subscriber!;
      entry.createPatch((draft) => {
        draft.items[0]!.n = 99;
      });
      run2.next({ items: [] });
      expect(payloadOf(entry).status).toBe("invalidating");
      expect(state.subscribeCount).toBe(2);
      return { entry, state, run2, release };
    }

    it("held: a joined stream that ends without landing the rebase leaves flight owing it — the entry re-queries at once", () => {
      const { entry, state, run2 } = createJoinedDiscardedRebase();

      run2.complete();

      expect(state.subscribeCount).toBe(3);
      expect(isInFlight(entry)).toBe(true);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry).status).toBe("invalidating");

      state.subscriber!.next({ items: [{ n: 5 }] });
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: { items: [{ n: 5 }] } });
    });

    it("melting: a joined stream that ends without landing the rebase marks the entry; the first hold re-queries", () => {
      const { entry, state, run2, release } = createJoinedDiscardedRebase();
      release();
      expect(entry.isMelting).toBe(true);

      run2.complete();

      expect(state.subscribeCount).toBe(2);
      expect(isInFlight(entry)).toBe(false);
      expect(isStale(entry)).toBe(true);
      expect(payloadOf(entry).status).toBe("invalidating");

      entry.holdManually();
      expect(state.subscribeCount).toBe(3);
      expect(isStale(entry)).toBe(false);

      state.subscriber!.next({ items: [{ n: 5 }] });
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: { items: [{ n: 5 }] } });
    });

    it.each(["cancel", "trail", "join"] as const)(
      "invalidate(%s) over a joined discarded rebase ends with the owed run landing",
      (policy) => {
        const { entry, state, run2 } = createJoinedDiscardedRebase();

        entry.invalidate({ inFlight: policy });
        // `cancel` reopened the stream; `trail` / `join` wait for run 2.
        if (policy !== "cancel") run2.complete();

        expect(state.subscribeCount).toBe(3);
        state.subscriber!.next({ items: [{ n: 5 }] });
        expect(payloadOf(entry)).toMatchObject({ status: "success", data: { items: [{ n: 5 }] } });
      },
    );

    // A violation raised while the stream sits in `success` discards the
    // data like a failed rebase does: the entry goes `invalidating`, and
    // under `join` the stream lives on unmarked — its next emission lands
    // the correction, and a stream that ends without one leaves the entry
    // owing the run.

    /** Join entry, held, stream 1 open with data and a pending patch on `items[0]`. */
    function createJoinedPatchedStream() {
      const { stream, state } = trackedStream<TData>();
      const entry = createEntry<void, TData>({ queryFn: () => stream, invalidateInFlight: "join" });
      entry.holdManually();
      const run1 = state.subscriber!;
      run1.next({ items: [{ n: 1 }] });
      return { entry, state, run1 };
    }

    it("a consistency violation on a stream emission joins: the entry goes invalidating, the stream lives on unmarked", () => {
      const { entry, state, run1 } = createJoinedPatchedStream();
      entry.createPatch((draft) => {
        draft.items[0]!.n = 99;
      });

      run1.next({ items: [] });

      expect(state.teardownCount).toBe(0);
      expect(isStale(entry)).toBe(false);
      expect(payloadOf(entry)).toMatchObject({ status: "invalidating", data: { items: [{ n: 99 }] } });

      run1.next({ items: [{ n: 5 }] });
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: { items: [{ n: 5 }] } });
    });

    it("a joined violation on a stream emission whose stream ends without another emission re-queries", () => {
      const { entry, state, run1 } = createJoinedPatchedStream();
      entry.createPatch((draft) => {
        draft.items[0]!.n = 99;
      });
      run1.next({ items: [] });

      run1.complete();

      expect(state.subscribeCount).toBe(2);
      state.subscriber!.next({ items: [{ n: 5 }] });
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: { items: [{ n: 5 }] } });
    });

    it("a joined violation on a patch settle whose stream ends without another emission re-queries", () => {
      const { entry, state, run1 } = createJoinedPatchedStream();

      // Patch 2 depends on the item patch 1 adds; aborting patch 1 makes
      // patch 2's replay fail on settle — a consistency violation.
      const h1 = entry.createPatch((draft) => {
        draft.items.push({ n: 2 });
      })!;
      entry.createPatch((draft) => {
        draft.items[1]!.n = 3;
      });
      h1.abort();

      expect(payloadOf(entry)).toMatchObject({
        status: "invalidating",
        patchState: { isConsistencyViolation: true },
      });
      expect(state.teardownCount).toBe(0);
      expect(isStale(entry)).toBe(false);

      run1.complete();
      expect(state.subscribeCount).toBe(2);
      state.subscriber!.next({ items: [{ n: 5 }] });
      expect(payloadOf(entry)).toMatchObject({ status: "success", data: { items: [{ n: 5 }] } });
    });
  });
});
