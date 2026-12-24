import { Observable, of, Subject } from "rxjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { flushMicrotasks } from "@/__tests__/helpers/async-helpers";
import { flushUnhandledRejections, trackUnhandledRejections } from "@/__tests__/helpers/unhandled-rejections";
import { CacheEntryRemovedError, EmptyStreamError, PreMappedError } from "@/query/core/errors";
import { toKeyed } from "@/query/lib/toKeyed";
import { Signal } from "@/signals";

import { Predicate } from "./Predicates";
import { QueryCacheEntry } from "./QueryCacheEntry";

import type { IQueryCacheEntryOptions } from "./types";
import type { IPatchHandle, TInFlightPolicy, TQueryEntryState, TQueryStartedContext } from "@/query/types";

type Options<T> = Omit<IQueryCacheEntryOptions<number, T>, "queryFn" | "keyedArgs">;
type Run = TQueryStartedContext<number, number>;

const snapshot = { status: "success" as const, args: 1, data: 10, isStale: false };

function createEntry<T>(queryFn: IQueryCacheEntryOptions<number, T>["queryFn"], options: Partial<Options<T>> = {}) {
  const entry = new QueryCacheEntry({ keyedArgs: toKeyed(1), retentionTime: false, ...options, queryFn });
  entry.start();
  return entry;
}

// Each request deliberately ignores cancellation so tests can deliver late responses.
function promises<T = number>(options: Partial<Options<T>> = {}) {
  const requests: (PromiseWithResolvers<T> & { signal: AbortSignal })[] = [];
  const entry = createEntry<T>((_, signal) => {
    const request = { ...Promise.withResolvers<T>(), signal };
    requests.push(request);
    return request.promise;
  }, options);
  return { entry, requests };
}

function streams<T = number>(options: Partial<Options<T>> = {}) {
  const sources: Subject<T>[] = [];
  const entry = createEntry<T>(() => {
    const source = new Subject<T>();
    sources.push(source);
    return source;
  }, options);
  return { entry, sources };
}

// The run is not part of the public state.
function runOf<T>(entry: QueryCacheEntry<number, T>) {
  return entry.cell$.peek().state;
}

// Once the test has delivered the result, only promise reactions should remain.
function byNextTurn<T>(promise: Promise<T>) {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => deadline.reject(new Error("Query still pending after delivery")), 0);
  return Promise.race([promise, deadline.promise]).finally(() => clearTimeout(timer));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("QueryCacheEntry activation", () => {
  it("publishes one state object to reads, hooks, waits and subscribers, and only when it changes", async () => {
    const writes = vi.fn();
    const seen = vi.fn();
    const entry = new QueryCacheEntry<number, number>({
      keyedArgs: toKeyed(1), retentionTime: false,
      hooks: [{ onChange: writes }],
      queryFn: () => new Observable((subscriber) => subscriber.next(1)),
    });
    const waiting = entry.waitFor(Predicate.isSuccess);
    const cold = entry.peek();
    const sub = entry.value$.obs.subscribe(seen);
    entry.start();
    const loaded = await byNextTurn(waiting);
    expect(loaded).toMatchObject({ status: "success", data: 1 });
    expect(entry.peek()).toBe(loaded);
    expect(entry.value$()).toBe(loaded);
    expect(entry.value$.peek()).toBe(loaded);
    expect(writes.mock.calls.at(-1)?.[0]).toBe(loaded);
    // The run starting and turning out to be a stream is internal.
    expect(seen.mock.calls).toEqual([[cold], [loaded]]);
    expect(runOf(entry).isStream).toBe(true);
    sub.unsubscribe();
    entry.complete();
  });

  it("waits for an explicit start and never starts a second request or a removed entry", () => {
    const queryFn = vi.fn(async () => 1);
    const args = { id: 1 };
    const entry = new QueryCacheEntry({ keyedArgs: toKeyed(args), retentionTime: false, queryFn });
    const initial = entry.peek();
    expect(initial.args).toBe(args);
    expect(queryFn).not.toHaveBeenCalled();
    entry.start();
    entry.start();
    expect(queryFn).toHaveBeenCalledOnce();
    expect(entry.peek().args).toBe(args);
    expect(initial).toEqual({ status: "pending", args, data: null, error: null, updatedAt: null, isStale: false });

    const removed = new QueryCacheEntry({ keyedArgs: toKeyed(2), retentionTime: false, queryFn });
    removed.complete();
    removed.start();
    expect(queryFn).toHaveBeenCalledOnce();
  });

  it("does not start a request cancelled by a subscriber during publication", () => {
    const { entry, requests } = promises({ initialState: snapshot });
    entry.obs.subscribe((state) => {
      if (state.status === "invalidating") entry.complete();
    });
    entry.invalidate();
    expect(requests).toHaveLength(0);
    expect(entry.isCompleted).toBe(true);
  });

  it("fails the run when subscribing to its stream throws, and can retry it", async () => {
    const closed = new Subject<number>();
    closed.unsubscribe();
    const sources = [closed, of(2)];
    const runs: Run[] = [];
    const entry = createEntry<number>(() => sources.shift()!, { onQueryStarted: (_, ctx) => { runs.push(ctx); } });
    expect(entry.peek()).toMatchObject({ status: "error", error: { name: "ObjectUnsubscribedError" } });
    expect(runOf(entry).inFlight).toBeNull();
    await expect(byNextTurn(runs[0].$queryFulfilled)).rejects.toMatchObject({ name: "ObjectUnsubscribedError" });
    entry.retry();
    expect(entry.peek()).toMatchObject({ status: "success", data: 2 });
  });

  it("still runs a published request when a subscriber throws", async () => {
    const failure = new Error("effect");
    const onUnhandledError = vi.fn();
    const { entry, requests } = promises({ initialState: snapshot, onUnhandledError });
    const effect = Signal.effect(() => {
      if (entry.value$().status === "invalidating") throw failure;
    });
    expect(() => entry.invalidate()).not.toThrow();
    expect(onUnhandledError.mock.calls).toEqual([[failure, "subscriber"]]);
    requests[0].resolve(20);
    await flushMicrotasks();
    expect(entry.peek()).toMatchObject({ status: "success", data: 20 });
    effect.unsubscribe();
  });

  it("restores even a zero timestamp and revalidates once on the first observation", async () => {
    const onActive = vi.fn();
    const onMelting = vi.fn();
    const { entry, requests } = promises({
      initialState: { ...snapshot, updatedAt: 0, isStale: true },
      onActive,
      onMelting,
    });
    expect(entry.peek()).toEqual({ ...snapshot, updatedAt: 0, isStale: true, patchState: null, error: null });
    await expect(entry.waitFor(Predicate.isSuccess, { hold: true })).resolves.toBe(entry.peek());
    const fresh = entry.waitFor(Predicate.isRevalidated);
    expect(requests).toHaveLength(0);

    const statuses: string[] = [];
    const subscription = entry.obs.subscribe((state) => statuses.push(state.status));
    const release = entry.holdManually();
    expect(onActive).toHaveBeenCalledOnce();
    expect(statuses).toEqual(["invalidating"]);
    expect(entry.peek()).toMatchObject({ data: 10, isStale: false });
    subscription.unsubscribe();
    expect(onMelting).not.toHaveBeenCalled();
    requests[0].resolve(20);
    await expect(byNextTurn(fresh)).resolves.toMatchObject({ data: 20 });
    release();
    expect(onMelting).toHaveBeenCalledOnce();
    entry.nudge();
    expect(requests).toHaveLength(1);
  });

  it("uses the current time when the snapshot has no timestamp", () => {
    vi.spyOn(Date, "now").mockReturnValue(123);
    const { entry, requests } = promises({ initialState: snapshot });
    entry.holdManually();
    expect(entry.peek().updatedAt).toBe(123);
    expect(requests).toHaveLength(0);
  });

  it("a held wait starts a deferred load", async () => {
    const { entry, requests } = promises({ initialState: { status: "pending", args: 1, isStale: true } });
    expect(entry.peek()).toMatchObject({ status: "pending", isStale: true });
    expect(requests).toHaveLength(0);
    const loaded = entry.waitFor(Predicate.isSuccess, { hold: true });
    expect(entry.isActive).toBe(true);
    expect(entry.peek()).toMatchObject({ status: "pending", isStale: false });
    requests[0].resolve(42);
    await expect(byNextTurn(loaded)).resolves.toMatchObject({ data: 42 });
    expect(entry.isMelting).toBe(true);
  });

  it("nudge revalidates without retaining the entry", () => {
    const { entry, requests } = promises({ initialState: { ...snapshot, isStale: true } });
    entry.nudge();
    expect(requests).toHaveLength(1);
    expect(entry.isMelting).toBe(true);
  });

  it("reads during activation do not become dependencies of the observing effect", () => {
    const token = Signal.state("first");
    const entry = createEntry(() => {
      token();
      return Promise.resolve(20);
    }, { initialState: { ...snapshot, isStale: true } });
    const seen: string[] = [];
    const effect = Signal.effect(() => {
      seen.push(entry.value$().status);
    });
    token.set("second");
    expect(seen).toEqual(["invalidating"]);
    expect(entry.isActive).toBe(true);
    effect.unsubscribe();
    expect(entry.isMelting).toBe(true);
  });

  it("reports invalidation and disposal even without subscribers, and nothing after removal", () => {
    const onChange = vi.fn();
    const onDispose = vi.fn();
    const { entry } = promises({ initialState: snapshot, hooks: [{ onChange, onDispose }] });
    entry.invalidate(undefined, "refresh");
    const marked = entry.peek();
    entry.complete();
    entry.invalidate();
    expect(onChange.mock.calls).toEqual([[marked, "refresh"]]);
    expect(onDispose).toHaveBeenCalledOnce();
    expect(entry.peek()).toBe(marked);
  });

  it("completes once, detaching the owner before notifying subscribers", async () => {
    const events: string[] = [];
    const { entry } = promises({ onComplete: () => events.push("owner") });
    const completed = entry.$completed;
    void completed.then(() => events.push("completed"));
    entry.obs.subscribe({ complete: () => events.push("subscriber") });
    await flushMicrotasks();
    expect(events).toEqual([]);

    entry.complete();
    entry.complete();
    expect(entry.$completed).toBe(completed);
    await expect(byNextTurn(completed)).resolves.toBeUndefined();
    expect(events).toEqual(["owner", "subscriber", "completed"]);
  });
});

describe("QueryCacheEntry.waitFor", () => {
  it("recognizes a loaded null as data even during and after a failed refresh", async () => {
    const { entry, sources } = streams<number | null>();
    const loaded = entry.waitFor(Predicate.isDataState);
    sources[0].error("offline");
    entry.retry();
    sources[1].next(null);
    await expect(byNextTurn(loaded)).resolves.toMatchObject({ status: "success", data: null });

    const release = entry.holdManually();
    entry.invalidate();
    await expect(byNextTurn(entry.waitFor(Predicate.isDataState))).resolves.toMatchObject({ status: "invalidating", data: null });
    sources[2].error("offline");
    await expect(byNextTurn(entry.waitFor(Predicate.isDataState))).resolves.toMatchObject({ status: "invalidate-error", data: null, error: "offline" });
    release();
  });

  it.each(["throw", "abort"])("rejects an initial predicate %s before activating a stale entry", async (kind) => {
    const { entry, requests } = promises({ initialState: { ...snapshot, isStale: true } });
    const controller = new AbortController();
    const reason = new Error(kind);
    const wait = entry.waitFor(() => {
      if (kind === "throw") throw reason;
      controller.abort(reason);
      return true;
    }, { hold: true, signal: controller.signal });

    await expect(byNextTurn(wait)).rejects.toBe(reason);
    expect(requests).toHaveLength(0);
    expect(entry.isMelting).toBe(true);
  });

  it("shares a wait only for the same predicate, hold mode and signal", async () => {
    const { entry, requests } = promises();
    const controller = new AbortController();
    const { signal } = controller;
    const held = entry.waitFor(Predicate.isSuccess, { hold: true, signal });
    const plain = entry.waitFor(Predicate.isSuccess, { signal });
    const settled = entry.waitFor(Predicate.isSettled, { signal });
    const independent = entry.waitFor(Predicate.isSuccess, { hold: true });
    expect(entry.waitFor(Predicate.isSuccess, { signal, hold: true })).toBe(held);
    expect(settled).not.toBe(plain);
    expect(plain).not.toBe(held);
    expect(independent).not.toBe(held);

    controller.abort(new Error("cancelled"));
    await expect(held).rejects.toBe(signal.reason);
    await expect(plain).rejects.toBe(signal.reason);
    await expect(settled).rejects.toBe(signal.reason);
    expect(entry.isActive).toBe(true);
    expect(requests[0].signal.aborted).toBe(false);
    requests[0].resolve(42);
    await expect(byNextTurn(independent)).resolves.toMatchObject({ data: 42 });
    expect(entry.isMelting).toBe(true);
  });

  it("cancelling the last held wait releases the entry and stops checking its predicate", async () => {
    const { entry, requests } = promises();
    const controller = new AbortController();
    const predicate = vi.fn(Predicate.isSuccess);
    const options = { hold: true, signal: controller.signal };
    const wait = entry.waitFor(predicate, options);
    expect(entry.isActive).toBe(true);
    controller.abort();
    await expect(wait).rejects.toBe(controller.signal.reason);
    expect(entry.isMelting).toBe(true);
    requests[0].resolve(1);
    await flushMicrotasks();
    await expect(entry.waitFor(predicate, options)).rejects.toBe(controller.signal.reason);
    expect(predicate).toHaveBeenCalledOnce();
  });

  it("a failed activation releases the hold and allows another wait", async () => {
    const failure = new Error("offline");
    const onActive = vi.fn().mockImplementationOnce(() => { throw failure; });
    const { entry, requests } = promises({ onActive });
    await expect(entry.waitFor(Predicate.isSuccess, { hold: true })).rejects.toBe(failure);
    expect(entry.isMelting).toBe(true);
    const retry = entry.waitFor(Predicate.isSuccess, { hold: true });
    requests[0].resolve(1);
    await expect(byNextTurn(retry)).resolves.toMatchObject({ status: "success", data: 1 });
    expect(onActive).toHaveBeenCalledTimes(2);
  });

  it("a throwing predicate releases its hold without failing other waits", async () => {
    const { entry, requests } = promises();
    const failure = new Error("bad predicate");
    const bad = entry.waitFor((state) => {
      if (state.status === "success") throw failure;
      return false;
    }, { hold: true });
    const good = entry.waitFor(Predicate.isSuccess);
    requests[0].resolve(1);
    await expect(byNextTurn(bad)).rejects.toBe(failure);
    await expect(byNextTurn(good)).resolves.toMatchObject({ data: 1 });
    expect(entry.isMelting).toBe(true);
  });
});

describe("QueryCacheEntry retention", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports the key of a failing retention policy and evicts on the next tick", () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("policy");
    const { entry } = promises({
      devtoolsKeyPrefix: "users",
      retentionTime: () => { throw failure; },
    });
    entry.obs.subscribe().unsubscribe();
    expect(report).toHaveBeenCalledWith(expect.stringContaining(`users:${entry.keyedArgs.key}`), failure);
    expect(entry.isCompleted).toBe(false);
    vi.advanceTimersByTime(0);
    expect(entry.isCompleted).toBe(true);
  });

  it.each([false, Infinity, 2_147_483_648] as const)("retains indefinitely for %s", (retentionTime) => {
    const { entry } = promises({ retentionTime });
    entry.nudge();
    vi.runAllTimers();
    expect(entry.isCompleted).toBe(false);
  });

  it.each([NaN, "1000"])("warns and evicts on the next tick for invalid retentionTime %s", (value) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // A JavaScript policy can also return a non-numeric value.
    const { entry, requests } = promises({ retentionTime: () => value as number });
    entry.nudge();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(String(value)));
    expect(entry.isCompleted).toBe(false);
    vi.advanceTimersByTime(0);
    expect(entry.isCompleted).toBe(true);
    expect(requests[0].signal.aborted).toBe(true);
  });

  it.each([[-1, 0], [0, 0], [2_147_483_647, 2_147_483_647]])(
    "retentionTime %i evicts after %i ms",
    (retentionTime, delay) => {
      const { entry, requests } = promises({ retentionTime });
      entry.nudge();
      if (delay) vi.advanceTimersByTime(delay - 1);
      expect(entry.isCompleted).toBe(false);
      vi.advanceTimersByTime(delay ? 1 : 0);
      expect(entry.isCompleted).toBe(true);
      expect(requests[0].signal.aborted).toBe(true);
    },
  );

  it("a new subscriber restarts retention; a plain wait does not prevent eviction", async () => {
    const { entry } = promises({ retentionTime: 10 });
    const wait = entry.waitFor(Predicate.isSuccess);
    entry.nudge();
    vi.advanceTimersByTime(9);
    const subscription = entry.obs.subscribe();
    vi.advanceTimersByTime(20);
    subscription.unsubscribe();
    vi.advanceTimersByTime(9);
    expect(entry.isCompleted).toBe(false);
    vi.advanceTimersByTime(1);
    await expect(wait).rejects.toBeInstanceOf(CacheEntryRemovedError);
  });

  it("holdTime extends but never shortens retention", { repeats: 30, shrink: true }, ({ random }) => {
    const delay = random.int(1, 100);
    const { entry } = promises({ retentionTime: delay });
    const before = random.int(0, 150);
    entry.holdTime(before);
    entry.nudge();
    const elapsed = random.int(0, delay - 1);
    vi.advanceTimersByTime(elapsed);
    const extensions = random.many("extensions", () => random.int(0, 200), { min: 1, max: 6 });
    for (const ms of extensions) entry.holdTime(ms);

    const remaining = Math.max(delay - elapsed, before - elapsed, ...extensions);
    vi.advanceTimersByTime(remaining - 1);
    expect(entry.isCompleted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(entry.isCompleted).toBe(true);
  });
});

describe("QueryCacheEntry outcomes", () => {
  function milestones(run: Run) {
    return Promise.allSettled([run.$queryFulfilled, run.$queryStream.firstReceived, run.$queryStream.allReceived]);
  }

  it("rejects every milestone when queryFn removes its entry before onQueryStarted", async () => {
    let run!: Run;
    let signal!: AbortSignal;
    const entry = createEntry<number>((_, current) => {
      signal = current;
      entry.complete();
      return Promise.resolve(20);
    }, {
      initialState: snapshot,
      onQueryStarted: (_, ctx) => { run = ctx; },
    });
    entry.holdManually();
    entry.invalidate();

    expect(signal.aborted).toBe(true);
    await expect(byNextTurn(milestones(run))).resolves.toEqual(Array(3).fill({
      status: "rejected", reason: signal.reason,
    }));
    expect(entry.peek().data).toBe(snapshot.data);
  });

  it("maps a synchronous throw only for the cache and gives each retry its own outcome", async () => {
    const raw = new Error("offline");
    const query = vi.fn<() => Promise<number>>().mockImplementationOnce(() => { throw raw; }).mockResolvedValue(42);
    const started = vi.fn<NonNullable<Options<number>["onQueryStarted"]>>();
    const entry = createEntry(query, { mapError: () => "mapped", onQueryStarted: started });
    expect(started).toHaveBeenCalledWith(1, expect.objectContaining({ entry }));
    await expect(byNextTurn(started.mock.calls[0][1].$queryFulfilled)).rejects.toBe(raw);
    expect(entry.peek()).toMatchObject({ status: "error", error: "mapped" });
    expect(runOf(entry).inFlight).toBeNull();
    entry.retry();
    await expect(byNextTurn(started.mock.calls[1][1].$queryFulfilled)).resolves.toEqual({ data: 42 });
    expect(entry.peek()).toMatchObject({ status: "success", data: 42, error: null });
  });

  it("unwraps an upstream error without mapping it twice", async () => {
    const mapped = { status: 404 };
    const mapError = vi.fn();
    const entry = createEntry(() => Promise.reject(new PreMappedError(mapped)), { mapError });
    await flushMicrotasks();
    expect(entry.peek().error).toBe(mapped);
    expect(mapError).not.toHaveBeenCalled();
  });

  it("settles held waits with the original rejection and allows retry when mapError throws", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const raw = new Error("offline");
    const mapperFailure = new Error("broken mapper");
    const runs: Run[] = [];
    const { entry, requests } = promises({
      mapError: () => { throw mapperFailure; },
      onQueryStarted: (_, run) => { runs.push(run); },
    });
    const settled = entry.waitFor(Predicate.isSettled, { hold: true });
    requests[0].reject(raw);

    await expect(byNextTurn(runs[0].$queryFulfilled)).rejects.toBe(raw);
    const failed = await byNextTurn(settled);
    expect(failed.error).toBe(raw);
    expect(entry.peek()).toMatchObject({ status: "error", isStale: false });
    expect(runOf(entry).inFlight).toBeNull();
    expect(entry.isActive).toBe(false);
    expect(report).toHaveBeenCalledWith(expect.any(String), mapperFailure);

    expect(entry.retry()).toBe(true);
    requests[1].resolve(42);
    await expect(byNextTurn(runs[1].$queryFulfilled)).resolves.toEqual({ data: 42 });
    expect(entry.peek()).toMatchObject({ status: "success", data: 42, error: null });
  });

  it.each(["sync", "async"])("isolates a failing %s lifecycle hook", async (kind) => {
    const failure = new Error("hook");
    const entry = createEntry(async () => 1, {
      onQueryStarted: () => {
        if (kind === "sync") throw failure;
        return Promise.reject(failure);
      },
    });
    await flushUnhandledRejections();
    expect(entry.peek()).toMatchObject({ status: "success", data: 1 });
  });

  it.each(["success", "error"])("settles all milestones on %s even if an effect throws", async (status) => {
    const onUnhandledError = vi.fn();
    const raw = new Error("producer");
    const reaction = new Error("effect");
    const settled = vi.fn();
    const { entry, requests } = promises({
      onUnhandledError,
      mapError: () => "mapped",
      onQueryStarted: (_, run) => milestones(run).then(settled),
    });
    const effect = Signal.effect(() => {
      if (entry.value$().status === status) throw reaction;
    });
    const tracker = await trackUnhandledRejections();
    try {
      if (status === "success") requests[0].resolve(42);
      else requests[0].reject(raw);
      await flushUnhandledRejections();
      expect(entry.peek()).toMatchObject(status === "success" ? { status, data: 42 } : { status, error: "mapped" });
      expect(settled).toHaveBeenCalledWith(status === "success" ? [
        { status: "fulfilled", value: { data: 42 } },
        { status: "fulfilled", value: 42 },
        { status: "fulfilled", value: 42 },
      ] : Array(3).fill({ status: "rejected", reason: raw }));
      expect(tracker.unhandled).toEqual([]);
      expect(onUnhandledError.mock.calls).toEqual([[reaction, "subscriber"]]);
    } finally {
      tracker.stop();
      effect.unsubscribe();
    }
  });

  it.each(["promise", "stream", "error"])("discards a failed %s write without reporting success", async (kind) => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("write failed");
    const raw = new Error("producer");
    const stream = new Subject<number>();
    let run!: Run;
    const entry = createEntry<number>(() => {
      if (kind === "promise") return Promise.resolve(1);
      if (kind === "error") return Promise.reject(raw);
      return stream;
    }, {
      hooks: [{
        onChange: (state) => {
          if (state.status !== "pending") throw failure;
        },
      }],
      onQueryStarted: (_, ctx) => { run = ctx; },
    });
    stream.next(1);
    await expect(byNextTurn(milestones(run))).resolves.toEqual(Array(3).fill({
      status: "rejected", reason: kind === "error" ? raw : failure,
    }));
    expect(entry.peek()).toMatchObject({ status: "pending", isStale: true });
    expect(runOf(entry).inFlight).toBeNull();
    expect(report).toHaveBeenCalledWith(expect.any(String), failure);
    expect(stream.observed).toBe(false);
  });

  it.each(["write hook", "abort listener"])("a failed write preserves the replacement started by the %s", async (source) => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const failure = new Error("cannot publish");
    const { entry, requests } = promises({
      hooks: [{
        onChange: (state) => {
          if (state.data !== 1) return;
          if (source === "write hook") entry.invalidate();
          throw failure;
        },
      }],
    });
    entry.holdManually();
    if (source === "abort listener") requests[0].signal.addEventListener("abort", () => entry.invalidate());
    requests[0].resolve(1);
    await flushMicrotasks();
    expect(report).toHaveBeenCalledWith(expect.any(String), failure);
    expect(requests).toHaveLength(2);
    expect(requests[1].signal.aborted).toBe(false);
    expect(runOf(entry).abortController?.signal).toBe(requests[1].signal);
    requests[1].resolve(2);
    await flushMicrotasks();
    expect(entry.peek().data).toBe(2);
  });

  it("does not overwrite a run started during error mapping", async () => {
    const runs: Run[] = [];
    const { entry, requests } = promises({
      mapError: () => {
        entry.invalidate();
        return "mapped";
      },
      onQueryStarted: (_, ctx) => { runs.push(ctx); },
    });
    entry.holdManually();
    requests[0].reject(new Error("old"));
    await expect(byNextTurn(runs[0].$queryFulfilled)).rejects.toMatchObject({ name: "AbortError" });
    expect(entry.peek()).toMatchObject({ status: "pending", error: null });
    requests[1].resolve(2);
    await expect(byNextTurn(runs[1].$queryFulfilled)).resolves.toEqual({ data: 2 });
    expect(entry.peek().data).toBe(2);
  });

  it("does not publish an error if the entry is removed during mapping", async () => {
    const { entry, requests } = promises({
      mapError: () => {
        entry.complete();
        return "mapped";
      },
    });
    const pending = entry.peek();
    requests[0].reject(new Error("offline"));
    await flushMicrotasks();
    expect(requests[0].signal.aborted).toBe(true);
    expect(entry.peek()).toBe(pending);
  });

  it("keeps a stream open after an effect throws on the first emission", async () => {
    const onUnhandledError = vi.fn();
    const reaction = new Error("effect");
    let run!: Run;
    const { entry, sources } = streams({ onUnhandledError, onQueryStarted: (_, ctx) => { run = ctx; } });
    const effect = Signal.effect(() => {
      if (entry.value$().data === 1) throw reaction;
    });
    try {
      sources[0].next(1);
      await expect(byNextTurn(run.$queryFulfilled)).resolves.toEqual({ data: 1 });
      sources[0].next(2);
      sources[0].complete();
      await expect(byNextTurn(run.$queryStream.allReceived)).resolves.toBe(2);
      expect(entry.peek()).toMatchObject({ status: "success", data: 2 });
      expect(runOf(entry).inFlight).toBeNull();
      expect(onUnhandledError.mock.calls).toEqual([[reaction, "subscriber"]]);
    } finally {
      effect.unsubscribe();
    }
  });

  it("does not subscribe to a stream cancelled by onQueryStarted", async () => {
    const subscribe = vi.fn();
    let run!: Run;
    createEntry<number>(() => new Observable(subscribe), {
      onQueryStarted: (_, ctx) => {
        run = ctx;
        ctx.entry.invalidate();
      },
    });
    expect(subscribe).not.toHaveBeenCalled();
    await expect(byNextTurn(milestones(run))).resolves.toEqual(Array(3).fill({
      status: "rejected", reason: expect.objectContaining({ name: "AbortError" }),
    }));
  });

  it("runs the hook before synchronous emissions without tracking producer, hook or subscription reads", () => {
    const token = Signal.state(1);
    const events: string[] = [];
    const entry = new QueryCacheEntry<number, number>({
      keyedArgs: toKeyed(1),
      retentionTime: false,
      queryFn: () => {
        events.push(`query ${token()}`);
        return new Observable((subscriber) => {
          events.push(`subscribe ${token()}`);
          subscriber.next(2);
          subscriber.complete();
        });
      },
      onQueryStarted: () => { events.push(`hook ${token()}`); },
    });
    const effect = Signal.effect(() => {
      entry.start();
      events.push(`returned ${entry.peek().data}`);
    });
    token.set(2);
    effect.unsubscribe();
    expect(events).toEqual(["query 1", "hook 1", "subscribe 1", "returned 2"]);
    expect(runOf(entry).inFlight).toBeNull();
  });

  it("keeps the first emission when an observer replaces the stream during subscribe", async () => {
    const runs: Run[] = [];
    const teardown = vi.fn();
    const first = new Observable<number>((subscriber) => {
      subscriber.next(1);
      subscriber.next(99);
      subscriber.complete();
      return teardown;
    });
    const replacement = Promise.withResolvers<number>();
    const query = vi.fn<IQueryCacheEntryOptions<number, number>["queryFn"]>()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(replacement.promise);
    const entry = createEntry(query, {
      initialState: snapshot,
      onQueryStarted: (_, run) => { runs.push(run); },
    });
    const subscription = entry.obs.subscribe((state) => {
      if (state.status === "success" && state.data === 1) entry.invalidate();
    });
    entry.invalidate();

    expect(teardown).toHaveBeenCalledOnce();
    expect(runs).toHaveLength(2);
    expect(entry.peek()).toMatchObject({ status: "invalidating", data: 1 });
    await expect(byNextTurn(milestones(runs[0]))).resolves.toEqual([
      { status: "fulfilled", value: { data: 1 } },
      { status: "fulfilled", value: 1 },
      { status: "rejected", reason: expect.objectContaining({ name: "AbortError" }) },
    ]);
    replacement.resolve(2);
    await expect(byNextTurn(runs[1].$queryStream.allReceived)).resolves.toBe(2);
    expect(entry.peek()).toMatchObject({ status: "success", data: 2 });
    expect(runOf(entry).inFlight).toBeNull();
    subscription.unsubscribe();
  });

  it("rejects pending milestones on producer teardown without completion", async () => {
    let run!: Run;
    createEntry<number>(() => new Observable((subscriber) => subscriber.unsubscribe()), {
      onQueryStarted: (_, ctx) => { run = ctx; },
    });
    await expect(byNextTurn(run.$queryStream.allReceived)).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("A producer refreshing its own entry", () => {
  it.each(["promise", "stream"])("a %s producer joins its own run instead of starting another", async (kind) => {
    const query = vi.fn(() => {
      entry.invalidate({ inFlight: "join" });
      return kind === "promise" ? Promise.resolve(2) : of(2);
    });
    const entry: QueryCacheEntry<number, number> = createEntry<number>(query, { initialState: snapshot });
    entry.holdManually();
    entry.invalidate();
    await flushMicrotasks();
    expect(query).toHaveBeenCalledOnce();
    expect(entry.peek()).toMatchObject({ status: "success", data: 2, isStale: false });
  });

  it.each(["promise", "stream"])("a %s run replaced by its own producer never delivers", async (kind) => {
    const subscribe = vi.fn();
    const signals: AbortSignal[] = [];
    const entry: QueryCacheEntry<number, number> = createEntry<number>((_, signal) => {
      signals.push(signal);
      if (signals.length === 2) return Promise.resolve(2);
      entry.invalidate({ inFlight: "cancel" });
      return kind === "promise" ? Promise.resolve(1) : new Observable(subscribe);
    }, { initialState: snapshot });
    entry.holdManually();
    entry.invalidate();
    await flushMicrotasks();
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
    expect(subscribe).not.toHaveBeenCalled();
    expect(entry.peek()).toMatchObject({ status: "success", data: 2 });
  });
});

describe("QueryCacheEntry retry and invalidation", () => {
  it.each([
    { status: "pending", initialState: undefined, data: null, failed: "error" },
    { status: "invalidating", initialState: snapshot, data: 10, failed: "invalidate-error" },
  ])("retry preserves the failure in $status, invalidate clears it", async ({ status, initialState, data, failed }) => {
    const { entry, requests } = promises({ initialState });
    const release = entry.holdManually();
    if (initialState) entry.invalidate();
    const failure = new Error("offline");
    requests[0].reject(failure);
    await flushMicrotasks();
    const rejected = entry.peek();
    const updatedAt = initialState ? expect.any(Number) : null;
    expect(rejected).toMatchObject({ status: failed, data, error: failure, updatedAt });
    expect(runOf(entry).inFlight).toBeNull();

    release();
    entry.invalidate();
    expect(entry.peek()).toMatchObject({ status: failed, isStale: true, error: failure });
    expect(entry.retry()).toBe(true);
    expect(entry.peek()).toMatchObject({ status, isStale: false, error: failure, data, updatedAt });
    const again = new Error("still offline");
    requests[1].reject(again);
    await flushMicrotasks();
    expect(entry.peek().error).toBe(again);
    expect(rejected.error).toBe(failure);
    expect(rejected.isStale).toBe(false);

    entry.holdManually();
    entry.invalidate();
    expect(entry.peek()).toMatchObject({ status, data, error: null });
    requests[2].resolve(3);
    await flushMicrotasks();
    expect(entry.peek()).toMatchObject({ status: "success", data: 3, error: null });
    expect(requests).toHaveLength(3);
  });

  it("refuses retry before failure or after removal", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { entry, requests } = promises();
    entry.holdManually();
    expect(entry.retry()).toBe(false);
    requests[0].resolve(1);
    await flushMicrotasks();
    expect(entry.retry()).toBe(false);
    entry.invalidate();
    expect(entry.retry()).toBe(false);
    requests[1].reject("failed");
    await flushMicrotasks();
    entry.complete();
    expect(entry.retry()).toBe(false);
    expect(requests).toHaveLength(2);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining("pending"), expect.stringContaining("success"), expect.stringContaining("invalidating"),
    ]);
  });

  it("a veto blocks cancellation and invalidation but not retry", async () => {
    const beforeInvalidate = vi.fn<() => boolean | void>(() => false);
    const { entry, requests } = promises({ beforeInvalidate });
    entry.invalidate();
    expect(requests[0].signal.aborted).toBe(false);
    requests[0].reject("offline");
    await flushMicrotasks();
    const failed = entry.peek();
    entry.invalidate();
    expect(entry.peek()).toBe(failed);
    entry.holdManually();
    entry.invalidate();
    expect(entry.peek()).toBe(failed);
    expect(entry.retry()).toBe(true);
    expect(beforeInvalidate).toHaveBeenCalledTimes(3);
    beforeInvalidate.mockReturnValue(undefined);
    entry.invalidate();
    expect(requests[1].signal.aborted).toBe(true);
    expect(requests).toHaveLength(3);
  });

  it.each(["cancel", "trail", "join"] as const)("after settlement %s waits for the first hold when idle", async (policy) => {
    const { entry, requests } = promises({ invalidateInFlight: policy });
    requests[0].resolve(1);
    await flushMicrotasks();
    entry.invalidate();
    const marked = entry.peek();
    entry.invalidate();
    expect(entry.peek()).toBe(marked);
    expect(marked).toMatchObject({ isStale: true, data: 1 });
    expect(requests).toHaveLength(1);

    const release = entry.holdManually();
    expect(entry.peek()).toMatchObject({ status: "invalidating", isStale: false, data: 1 });
    requests[1].resolve(2);
    await flushMicrotasks();
    release();
    entry.holdManually();
    expect(requests).toHaveLength(2);
    expect(entry.peek().data).toBe(2);
  });

  it.each([
    ["join", "cancel", true, false],
    ["trail", "cancel", true, false],
    ["cancel", "join", false, false],
    ["cancel", "trail", false, true],
    ["join", "trail", false, true],
    ["trail", undefined, false, true],
  ] as const)("%s default, %s override", (policy, inFlight, aborted, stale) => {
    const { entry, requests } = promises({ invalidateInFlight: policy });
    entry.holdManually();
    entry.invalidate({ inFlight });
    expect(requests[0].signal.aborted).toBe(aborted);
    expect(requests).toHaveLength(aborted ? 2 : 1);
    expect(entry.peek().isStale).toBe(stale);
  });

  it("an idle cancel after trail clears the flight but still owes a load", async () => {
    const { entry, requests } = promises();
    entry.invalidate({ inFlight: "trail" });
    entry.invalidate();
    expect(requests[0].signal.aborted).toBe(true);
    expect(entry.peek()).toMatchObject({ status: "pending", isStale: true });
    expect(runOf(entry).inFlight).toBeNull();
    requests[0].resolve(1);
    await flushMicrotasks();
    expect(requests).toHaveLength(1);
    const fresh = entry.waitFor(Predicate.isSuccess, { hold: true });
    requests[1].resolve(2);
    await expect(byNextTurn(fresh)).resolves.toMatchObject({ data: 2, isStale: false });
    expect(entry.isMelting).toBe(true);
  });

});

describe("Trailing refresh", () => {
  it.each(["success", "error"])("waiters see the intermediate %s, observers see one batch", async (outcome) => {
    const { entry, requests } = promises({ invalidateInFlight: "trail" });
    entry.invalidate();
    const marked = entry.peek();
    entry.invalidate();
    entry.invalidate({ inFlight: "join" });
    expect(entry.peek()).toBe(marked);
    expect(marked.isStale).toBe(true);
    expect(requests[0].signal.aborted).toBe(false);

    const seen: string[] = [];
    const subscription = entry.obs.subscribe((state) => seen.push(state.status));
    expect(requests).toHaveLength(1);
    const intermediate = entry.waitFor(Predicate.isSettled);
    const fresh = entry.waitFor(Predicate.isRevalidated);
    if (outcome === "success") requests[0].resolve(1);
    else requests[0].reject("offline");
    await expect(byNextTurn(intermediate)).resolves.toMatchObject({ status: outcome, isStale: true });
    expect(seen).toEqual(["pending", outcome === "success" ? "invalidating" : "pending"]);
    expect(entry.peek()).toMatchObject({ data: outcome === "success" ? 1 : null, error: null, isStale: false });
    requests[1].resolve(2);
    await expect(byNextTurn(fresh)).resolves.toMatchObject({ status: "success", data: 2 });
    expect(requests).toHaveLength(2);
    subscription.unsubscribe();
  });

  it("distinguishes cached data, a failed refresh and the fresh outcome", async () => {
    const { entry, requests } = promises({ initialState: snapshot, invalidateInFlight: "trail" });
    entry.holdManually();
    entry.invalidate();
    entry.invalidate();
    const loaded = entry.waitFor(Predicate.isLoaded);
    const settled = entry.waitFor(Predicate.isSettled);
    const fresh = entry.waitFor(Predicate.isRevalidated);
    requests[0].reject("offline");
    await expect(loaded).resolves.toMatchObject({ status: "invalidating", data: 10 });
    await expect(byNextTurn(settled)).resolves.toMatchObject({ status: "invalidate-error", error: "offline", isStale: true });
    expect(entry.peek()).toMatchObject({ status: "invalidating", data: 10, error: null });
    requests[1].resolve(20);
    await expect(byNextTurn(fresh)).resolves.toMatchObject({ data: 20 });
  });

  it("releasing before settlement defers the follow-up until the next hold", async () => {
    const { entry, requests } = promises({ initialState: snapshot, invalidateInFlight: "trail" });
    const release = entry.holdManually();
    entry.invalidate();
    entry.invalidate();
    release();
    requests[0].resolve(20);
    await flushMicrotasks();
    expect(entry.peek()).toMatchObject({ status: "success", data: 20, isStale: true });
    expect(runOf(entry).inFlight).toBeNull();
    expect(requests).toHaveLength(1);
    entry.holdManually();
    expect(requests).toHaveLength(2);
    expect(entry.peek()).toMatchObject({ status: "invalidating", data: 20, isStale: false });
  });
});

describe("Open streams", () => {
  it.each([
    { held: true, data: null },
    { held: false, data: null },
    { held: true, data: 1 },
    { held: false, data: 1 },
  ])("cancel disconnects the old source (held: $held, data: $data)", ({ held, data }) => {
    const { entry, sources } = streams();
    if (held) entry.holdManually();
    if (data !== null) sources[0].next(data);
    entry.invalidate();

    expect(sources[0].observed).toBe(false);
    sources[0].next(99);
    expect(sources).toHaveLength(held ? 2 : 1);
    expect(entry.peek()).toMatchObject({ data, isStale: !held });
    if (!held) entry.holdManually();
    expect(entry.peek()).toMatchObject({ status: data === null ? "pending" : "invalidating", isStale: false });
    sources[1].next(2);
    expect(entry.peek()).toMatchObject({ status: "success", data: 2 });
  });

  it.each(["join", "trail"] as const)("%s keeps accepting emissions until completion", (policy) => {
    const { entry, sources } = streams({ invalidateInFlight: policy });
    entry.invalidate();
    sources[0].next(1);
    expect(entry.peek()).toMatchObject({ status: "success", data: 1, isStale: policy === "trail" });
    entry.holdManually();
    entry.invalidate();
    sources[0].next(2);
    expect(sources).toHaveLength(1);
    expect(entry.peek()).toMatchObject({ data: 2, isStale: policy === "trail" });

    sources[0].complete();
    expect(sources).toHaveLength(policy === "trail" ? 2 : 1);
    expect(entry.peek()).toMatchObject({
      status: policy === "trail" ? "invalidating" : "success", data: 2, isStale: false,
    });
  });

  it.each(["empty", "error"])("batches a trailed %s termination with the next subscription", async (kind) => {
    const { entry, sources } = streams({ invalidateInFlight: "trail" });
    if (kind === "error") sources[0].next(1);
    entry.invalidate();
    const statuses: string[] = [];
    const subscription = entry.obs.subscribe((state) => statuses.push(state.status));
    const failed = entry.waitFor((state) => state.error !== null);
    if (kind === "empty") sources[0].complete();
    else sources[0].error("offline");

    const state = await byNextTurn(failed);
    expect(state).toMatchObject(kind === "empty"
      ? { status: "error", error: expect.any(EmptyStreamError) }
      : { status: "invalidate-error", error: "offline", data: 1 });
    expect(statuses).toEqual(kind === "empty" ? ["pending", "pending"] : ["success", "invalidating"]);
    expect(sources).toHaveLength(2);
    expect(entry.peek()).toMatchObject({ error: null, isStale: false });
    subscription.unsubscribe();
  });

  it("removal aborts the producer, completes observers and rejects waits", async () => {
    const { entry, sources } = streams();
    const complete = vi.fn();
    entry.obs.subscribe({ complete });
    const held = entry.waitFor(Predicate.isSuccess, { hold: true });
    const { signal } = runOf(entry).abortController!;
    entry.complete();
    await entry.$completed;
    await expect(held).rejects.toBeInstanceOf(CacheEntryRemovedError);
    await expect(entry.waitFor(() => true)).rejects.toBeInstanceOf(CacheEntryRemovedError);
    expect(signal.aborted).toBe(true);
    expect(sources[0].observed).toBe(false);
    expect(complete).toHaveBeenCalledOnce();
  });
});

describe("Optimistic patches", () => {
  it("discards an emission if the stream closes during patch replay", () => {
    const { entry, sources } = streams<{ count: number }>();
    const [source] = sources;
    const { signal } = runOf(entry).abortController!;
    source.next({ count: 1 });
    entry.createPatch((draft) => {
      if (draft.count === 5) source.complete();
      draft.count++;
    });

    source.next({ count: 5 });
    expect(entry.peek()).toMatchObject({ status: "success", data: { count: 2 } });
    expect(runOf(entry).inFlight).toBeNull();
    expect(signal.aborted).toBe(true);
  });

  it("refuses a patch before there is data, including after a failed first load", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { entry, sources } = streams();
    const patch = vi.fn();
    expect(entry.createPatch(patch)).toBeNull();
    sources[0].error("offline");
    expect(entry.createPatch(patch)).toBeNull();
    expect(patch).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("pending"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("error"));
  });

  it("publishes rebased data but gives the hook the first and last raw stream values", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(100);
    const source = new Subject<{ count: number }>();
    const initial = { count: 1 };
    let run!: TQueryStartedContext<number, typeof initial>;
    const entry = createEntry(() => source, {
      initialState: { ...snapshot, data: initial, updatedAt: 0 },
      onQueryStarted: (_, ctx) => {
        run = ctx;
        // A no-op on the snapshot may change incoming data.
        ctx.entry.createPatch((draft) => { if (draft.count > 1) draft.count++; });
      },
    });
    entry.holdManually();
    entry.invalidate();
    expect(entry.peek()).toMatchObject({ status: "invalidating", data: { count: 1 }, updatedAt: 0 });
    const settled = vi.fn();
    void run.$queryStream.allReceived.then(settled, settled);
    const first = { count: 5 };
    source.next(first);
    const published = entry.peek();
    await expect(byNextTurn(run.$queryFulfilled)).resolves.toEqual({ data: first });
    await expect(byNextTurn(run.$queryStream.firstReceived)).resolves.toBe(first);
    expect(published).toMatchObject({ status: "success", data: { count: 6 }, updatedAt: 100 });

    now.mockReturnValue(200);
    const last = { count: 8 };
    source.next(last);
    await flushMicrotasks();
    expect(settled).not.toHaveBeenCalled();
    expect(entry.peek()).toMatchObject({ status: "success", data: { count: 9 }, updatedAt: 200 });
    expect(published).toMatchObject({ data: { count: 6 }, updatedAt: 100 });
    now.mockReturnValue(300);
    source.complete();
    await expect(byNextTurn(run.$queryStream.allReceived)).resolves.toBe(last);
    expect(entry.peek()).toMatchObject({ data: { count: 9 }, updatedAt: 200 });
    expect(runOf(entry).inFlight).toBeNull();
  });

  it.each(["retry", "invalidate"] as const)("preserves patches across a stream failure and %s", async (action) => {
    const now = vi.spyOn(Date, "now").mockReturnValue(100);
    type Data = { count: number };
    const runs: TQueryStartedContext<number, Data>[] = [];
    const { entry, sources } = streams<Data>({
      mapError: () => "mapped",
      onQueryStarted: (_, run) => { runs.push(run); },
    });
    entry.holdManually();
    sources[0].next({ count: 1 });
    const pending = entry.createPatch((draft) => { draft.count++; })!;
    const raw = new Error("disconnected");
    now.mockReturnValue(200);
    sources[0].error(raw);
    await expect(byNextTurn(runs[0].$queryStream.allReceived)).rejects.toBe(raw);
    await expect(byNextTurn(runs[0].$queryFulfilled)).resolves.toEqual({ data: { count: 1 } });
    const failed = { status: "invalidate-error", error: "mapped", updatedAt: 100 };
    expect(entry.peek()).toMatchObject({ ...failed, data: { count: 2 } });
    expect(runOf(entry).inFlight).toBeNull();
    const edit = entry.createPatch((draft) => { draft.count += 10; })!;
    expect(entry.peek()).toMatchObject({ ...failed, data: { count: 12 } });

    entry[action]();
    const refreshing = { status: "invalidating", error: action === "retry" ? "mapped" : null, updatedAt: 100 };
    edit.commit();
    expect(entry.peek()).toMatchObject({ ...refreshing, data: { count: 12 } });
    // The server already includes the committed edit behind the pending one.
    sources[1].next({ count: 20 });
    expect(entry.peek()).toMatchObject({ status: "success", data: { count: 21 }, error: null, updatedAt: 200 });
    pending.abort();
    expect(entry.peek()).toMatchObject({ data: { count: 20 }, patchState: null });
    sources[1].complete();
    await expect(byNextTurn(runs[1].$queryStream.allReceived)).resolves.toEqual({ count: 20 });
  });

  it("folds settled edits in order and ignores a second settlement of each handle", () => {
    const { entry } = promises({ initialState: { ...snapshot, data: { count: 1 } } });
    const original = entry.peek();
    const first = entry.createPatch((draft) => { draft.count++; })!;
    const middle = entry.createPatch((draft) => { draft.count *= 10; })!;
    const last = entry.createPatch((draft) => { draft.count += 5; })!;
    first.commit();
    expect(entry.peek()).toMatchObject({ data: { count: 25 }, patchState: { originalData: { count: 2 } } });
    last.commit();
    const waiting = entry.peek();
    expect(waiting).toMatchObject({
      patchState: { originalData: { count: 2 }, patches: [{ status: "pending" }, { status: "committed" }] },
    });
    last.abort();
    expect(entry.peek()).toBe(waiting);
    middle.abort();
    const settled = entry.peek();
    expect(settled).toMatchObject({ status: "success", data: { count: 7 }, patchState: null });
    middle.commit();
    expect(entry.peek()).toBe(settled);
    expect(original).toMatchObject({ data: { count: 1 }, patchState: null });
  });

  it.each(["promise", "stream"])("keeps a patch made synchronously inside a %s producer", async (kind) => {
    const source = new Subject<{ count: number }>();
    const entry = createEntry<{ count: number }>(() => {
      entry.createPatch((draft) => { draft.count++; });
      return kind === "stream" ? source : Promise.resolve({ count: 5 });
    }, { initialState: { ...snapshot, data: { count: 1 } } });
    entry.holdManually();
    entry.invalidate();
    expect(entry.peek().data).toEqual({ count: 2 });
    expect(runOf(entry).isStream).toBe(kind === "stream");
    source.next({ count: 5 });
    source.complete();
    await flushMicrotasks();
    expect(entry.peek().data).toEqual({ count: 6 });
  });

  it("rolls back to the last successful refresh, even after a later failure", async () => {
    const { entry, requests } = promises({ initialState: { ...snapshot, data: { count: 1 } } });
    entry.holdManually();
    const patch = entry.createPatch((draft) => { draft.count++; })!;
    entry.invalidate();
    requests[0].resolve({ count: 5 });
    await flushMicrotasks();
    entry.invalidate();
    requests[1].reject("offline");
    await flushMicrotasks();
    expect(entry.peek()).toMatchObject({ status: "invalidate-error", data: { count: 6 }, error: "offline" });
    patch.abort();
    expect(entry.peek()).toMatchObject({ data: { count: 5 }, patchState: null });
  });

  type Items = { n: number }[];
  const initialState = { ...snapshot, data: [{ n: 1 }], updatedAt: 0 };
  const editFirst = (items: Items) => { items[0].n = 99; };

  function patchFacts(state: TQueryEntryState<number, Items>) {
    if (!("patchState" in state)) return null;
    return state.patchState?.patches.map(({ status, forward, inverse }) => ({ status, forward, inverse }));
  }

  function breakDependentPatch(entry: QueryCacheEntry<number, Items>) {
    const append = entry.createPatch((items) => { items.push({ n: 2 }); })!;
    entry.createPatch((items) => { items[1].n = 3; });
    append.abort();
  }

  it.each([true, false])("a discarded response needs another load even under join (held: %s)", async (held) => {
    const { entry, requests } = promises<Items>({ initialState, invalidateInFlight: "join" });
    const release = entry.holdManually();
    entry.invalidate();
    const dropped = entry.createPatch(editFirst)!;
    if (!held) release();
    requests[0].resolve([]);
    await flushMicrotasks();
    expect(requests).toHaveLength(held ? 2 : 1);
    expect(entry.peek()).toMatchObject({
      status: "invalidating", data: [{ n: 99 }], updatedAt: 0, isStale: !held,
      patchState: { isConsistencyViolation: true, patches: [] },
    });

    if (!held) entry.holdManually();
    dropped.commit();
    const later = entry.createPatch((items) => { items[0].n++; })!;
    expect(entry.peek().data).toEqual([{ n: 100 }]);
    later.abort();
    expect(entry.peek()).toMatchObject({ data: [{ n: 99 }], patchState: { isConsistencyViolation: true } });
    expect(requests).toHaveLength(2);
    requests[1].resolve([{ n: 5 }]);
    await flushMicrotasks();
    expect(entry.peek()).toMatchObject({ status: "success", data: [{ n: 5 }], patchState: null });
  });

  it("committing a later edit cannot confirm discarded data or start another load", async () => {
    const { entry, requests } = promises<Items>({ initialState });
    entry.holdManually();
    entry.invalidate();
    entry.createPatch(editFirst);
    requests[0].resolve([]);
    await flushMicrotasks();
    entry.createPatch((items) => { items[0].n++; })!.commit();
    expect(entry.peek()).toMatchObject({
      data: [{ n: 100 }], patchState: { isConsistencyViolation: true, patches: [] },
    });
    expect(requests).toHaveLength(2);
    expect(requests[1].signal.aborted).toBe(false);
    breakDependentPatch(entry);
    expect(requests[1].signal.aborted).toBe(true);
    expect(requests).toHaveLength(3);
  });

  it("does not change an earlier state when a patch settles or is rebased", () => {
    const source = new Subject<Items>();
    const entry = createEntry<Items>(() => source);
    entry.holdManually();
    source.next([{ n: 1 }]);
    const recipe = (draft: Items) => { draft[draft.length - 1].n++; };
    entry.createPatch(recipe);
    const second = entry.createPatch(recipe)!;
    const before = entry.peek();
    const copy = structuredClone(patchFacts(before));
    second.commit();
    source.next([{ n: 5 }, { n: 6 }]);
    expect(entry.peek().data).toEqual([{ n: 5 }, { n: 7 }]);
    expect(patchFacts(before)).toEqual(copy);
  });

  it("keeps a rollback made while the error is being mapped", async () => {
    let patch: IPatchHandle | null = null;
    const { entry, requests } = promises<Items>({
      initialState,
      mapError: (error) => {
        patch?.abort();
        return error;
      },
    });
    entry.holdManually();
    entry.invalidate();
    patch = entry.createPatch(editFirst);
    requests[0].reject("failed");
    await flushMicrotasks();
    expect(entry.peek()).toMatchObject({
      status: "invalidate-error", error: "failed", data: initialState.data, patchState: null,
    });
  });

  it("ignores a handle settled after a server answer has superseded its patch", async () => {
    const { entry, requests } = promises<Items>({ initialState });
    entry.holdManually();
    entry.invalidate();
    const patch = entry.createPatch(editFirst)!;
    requests[0].resolve([]);
    await flushMicrotasks();
    requests[1].resolve([{ n: 5 }]);
    await flushMicrotasks();
    const answered = entry.peek();
    patch.abort();
    expect(entry.peek()).toBe(answered);
  });

  it.each(["promise", "stream", "complete"])("tears down a stream replaced during subscribe (%s)", async (kind) => {
    const teardown = vi.fn();
    const onStreamPatch = vi.fn();
    const live = new Subject<Items>();
    const broken = new Observable<Items>((subscriber) => {
      subscriber.next([]);
      if (kind === "complete") subscriber.complete();
      return teardown;
    });
    const query = vi.fn<IQueryCacheEntryOptions<number, Items>["queryFn"]>()
      .mockReturnValueOnce(broken)
      .mockReturnValueOnce(kind === "stream" ? live : Promise.resolve([{ n: 5 }]));
    const entry = createEntry(query, { initialState, onStreamPatch });
    entry.holdManually();
    entry.createPatch(editFirst);
    entry.invalidate();
    expect(teardown).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledTimes(2);
    live.next([{ n: 5 }]);
    await flushMicrotasks();
    expect(entry.peek()).toMatchObject({ status: "success", data: [{ n: 5 }] });
    entry.createPatch(editFirst);
    expect(onStreamPatch).toHaveBeenCalledTimes(kind === "stream" ? 1 : 0);
  });

  function discardedStream(policy: TInFlightPolicy, refresh: boolean) {
    const { entry, sources } = streams<Items>({ invalidateInFlight: policy });
    const release = entry.holdManually();
    sources[0].next([{ n: 1 }]);
    if (refresh) entry.invalidate({ inFlight: "cancel" });
    const source = sources.at(-1)!;
    entry.createPatch(editFirst);
    source.next([]);
    return { entry, sources, source, release };
  }

  describe.each(["cancel", "trail", "join"] as const)("discarded stream data under %s", (policy) => {
    it.each([true, false])("accepts a correction from the right source (refresh: %s)", (refresh) => {
      const { entry, sources, source } = discardedStream(policy, refresh);
      expect(entry.peek()).toMatchObject({
        status: "invalidating", data: [{ n: 99 }], isStale: policy === "trail",
      });
      expect(source.observed).toBe(policy !== "cancel");
      const correcting = sources.at(-1)!;
      correcting.next([{ n: 5 }]);
      expect(entry.peek()).toMatchObject({ status: "success", data: [{ n: 5 }], patchState: null });
      correcting.complete();
      expect(entry.peek().isStale).toBe(false);
      expect(sources).toHaveLength((refresh ? 2 : 1) + (policy === "join" ? 0 : 1));
    });

    it("can invalidate a joined stream before it delivers a correction", () => {
      const { entry, sources, source } = discardedStream("join", true);
      entry.invalidate({ inFlight: policy });
      expect(source.observed).toBe(policy !== "cancel");
      source.complete();
      expect(sources).toHaveLength(3);
      sources[2].next([{ n: 5 }]);
      expect(entry.peek()).toMatchObject({ status: "success", data: [{ n: 5 }] });
    });
  });

  it.each([true, false])("a joined stream ending without a correction still owes a load (held: %s)", (held) => {
    const { entry, sources, source, release } = discardedStream("join", false);
    if (!held) release();
    source.complete();
    expect(entry.peek()).toMatchObject({ status: "invalidating", isStale: !held });
    expect(sources).toHaveLength(held ? 2 : 1);
    if (!held) entry.holdManually();
    sources[1].next([{ n: 5 }]);
    expect(entry.peek()).toMatchObject({ status: "success", data: [{ n: 5 }] });
  });

  it("a broken dependent patch waits for the live source before requesting a correction", () => {
    const { entry, sources } = streams<Items>();
    entry.holdManually();
    sources[0].next([{ n: 1 }]);
    breakDependentPatch(entry);
    expect(entry.peek()).toMatchObject({ status: "invalidating", patchState: { isConsistencyViolation: true } });
    expect(sources[0].observed).toBe(true);
    sources[0].complete();
    expect(sources).toHaveLength(2);
    sources[1].next([{ n: 5 }]);
    expect(entry.peek().data).toEqual([{ n: 5 }]);
  });

  it("a broken dependent patch with no live source immediately requests a correction", async () => {
    const { entry, requests } = promises<Items>({ initialState });
    entry.holdManually();
    breakDependentPatch(entry);
    expect(requests).toHaveLength(1);
    requests[0].resolve([{ n: 5 }]);
    await flushMicrotasks();
    expect(entry.peek()).toMatchObject({ status: "success", data: [{ n: 5 }], patchState: null });
  });
});
