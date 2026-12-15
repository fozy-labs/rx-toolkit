import { Subject } from "rxjs";
import { describe, expect, it, vi } from "vitest";

import { toKeyed } from "@/query/lib/toKeyed";

import { Machine } from "../machine/Machine";

import { QueryCacheEntry } from "./QueryCacheEntry";

import type { IQueryCacheEntryOptions } from "@/query/types";

function createEntry(queryFn: IQueryCacheEntryOptions<number, number>["queryFn"]) {
  return new QueryCacheEntry({ keyedArgs: toKeyed(1), queryFn, retentionTime: false });
}

describe("QueryCacheEntry invalidation", () => {
  it("notifies hooks of invalidation, direct state writes and disposal without a subscription", () => {
    const onChange = vi.fn();
    const onDispose = vi.fn();
    const entry = new QueryCacheEntry({
      keyedArgs: toKeyed(1),
      initialState: { status: "success", args: 1, data: 2, isStale: false },
      queryFn: async () => 3,
      retentionTime: false,
      hooks: [{ onChange, onDispose }],
    });
    const initial = entry.peek();
    entry.invalidate(undefined, "invalidate");
    expect(onChange).toHaveBeenCalledWith(entry.peek(), "invalidate");
    entry.state$.set(initial, "restore");
    expect(onChange).toHaveBeenCalledWith(initial, "restore");
    entry.complete();
    expect(onDispose).toHaveBeenCalledOnce();
  });

  it("distinguishes a loaded null from a missing result throughout a refresh", async () => {
    const query = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce("failed");
    const entry = new QueryCacheEntry<number, null>({ keyedArgs: toKeyed(1), queryFn: query, retentionTime: false });
    const release = entry.holdManually();
    expect(Machine.hasData(entry.getMachine())).toBe(false);
    await Promise.resolve();
    expect(Machine.hasData(entry.getMachine())).toBe(true);
    entry.invalidate();
    expect(Machine.hasData(entry.getMachine())).toBe(true);
    await Promise.resolve();
    expect(Machine.hasData(entry.getMachine())).toBe(true);
    release();
  });

  it("revalidates a stale snapshot on first hold and notifies the owner on last release", async () => {
    const query = vi.fn().mockResolvedValue(2);
    const onMelting = vi.fn();
    const entry = new QueryCacheEntry({
      keyedArgs: toKeyed(1),
      initialState: { status: "success", args: 1, data: 1, isStale: true },
      queryFn: query,
      retentionTime: false,
      onMelting,
    });
    expect(query).not.toHaveBeenCalled();
    const first = entry.holdManually();
    const second = entry.holdManually();
    expect(query).toHaveBeenCalledTimes(1);
    first();
    expect(onMelting).not.toHaveBeenCalled();
    second();
    expect(onMelting).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(entry.peek().payload).toMatchObject({ data: 2, isStale: false });
  });

  it("publishes the new request together with the status so a subscriber can join it", async () => {
    const query = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    const entry = createEntry(query);
    await Promise.resolve();
    const seen: unknown[] = [];
    const subscription = entry.obs.subscribe(({ payload, inFlight }) => {
      if (payload.status !== "invalidating") return;
      seen.push(inFlight?.abortController.signal);
      if (seen.length === 1) entry.invalidate({ inFlight: "join" });
    });
    entry.invalidate();
    expect(query).toHaveBeenCalledTimes(2);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(query.mock.calls[1][1]);
    await Promise.resolve();
    subscription.unsubscribe();
  });

  it.each(["req", "stream"])("preserves synchronous patches made while starting a %s", async (kind) => {
    const stream = new Subject<{ count: number }>();
    let activeSignal: AbortSignal | undefined;
    const entry = new QueryCacheEntry<number, { count: number }>({
      keyedArgs: toKeyed(1),
      initialState: { status: "success", args: 1, data: { count: 1 }, isStale: false },
      retentionTime: false,
      queryFn: () => {
        activeSignal = entry.peek().inFlight?.abortController.signal;
        expect(entry.peek().inFlight?.isStreamReceived).toBe(false);
        entry.createPatch((draft) => { draft.count++; });
        return kind === "stream" ? stream : Promise.resolve({ count: 5 });
      },
    });
    const release = entry.holdManually();
    entry.invalidate();
    const { payload, inFlight } = entry.peek();
    expect(activeSignal).toBe(inFlight?.abortController.signal);
    expect(inFlight).toEqual({ isStreamReceived: kind === "stream", abortController: expect.any(AbortController) });
    expect(payload.data).toEqual({ count: 2 });
    stream.next({ count: 5 });
    stream.complete();
    await Promise.resolve();
    expect(entry.peek().payload.data).toEqual({ count: 6 });
    release();
  });

  it("clears the published run when the query throws synchronously", async () => {
    const error = new Error("failed");
    const entry = createEntry(() => { throw error; });
    await Promise.resolve();
    expect(entry.peek()).toMatchObject({ inFlight: null, payload: { status: "error", error } });
  });

  it("skips a query cancelled by a subscriber during start", async () => {
    const query = vi.fn().mockResolvedValue(1);
    const entry = createEntry(query);
    await Promise.resolve();
    entry.obs.subscribe(({ payload }) => {
      if (payload.status === "invalidating") entry.complete();
    });
    entry.invalidate();
    expect(query).toHaveBeenCalledOnce();
  });

  it("rebases a pending patch and keeps it through a failed refresh", async () => {
    const query = vi.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 5 })
      .mockRejectedValueOnce("failed").mockResolvedValueOnce({ count: 7 });
    const entry = new QueryCacheEntry<number, { count: number }>({ keyedArgs: toKeyed(1), queryFn: query, retentionTime: false });
    const release = entry.holdManually();
    await Promise.resolve();
    const patch = entry.createPatch((draft) => { draft.count++; });
    entry.invalidate();
    await Promise.resolve();
    expect(entry.peek().payload.data).toEqual({ count: 6 });
    entry.invalidate();
    await Promise.resolve();
    expect(entry.peek().payload).toMatchObject({ status: "invalidate-error", error: "failed", data: { count: 6 } });
    entry.invalidate();
    expect(entry.peek().payload).toMatchObject({ status: "invalidating", error: null, data: { count: 6 } });
    await Promise.resolve();
    patch?.abort();
    expect(entry.peek().payload.data).toEqual({ count: 7 });
    release();
  });

  it("cancels a trailed request in retention and ignores its late answer", async () => {
    const request = Promise.resolve(1);
    const query = vi.fn(() => request);
    const entry = createEntry(query);
    const meta = entry.peek().inFlight;
    expect(meta).toEqual({ isStreamReceived: false, abortController: expect.any(AbortController) });
    entry.invalidate({ inFlight: "trail" });
    expect(entry.peek().payload.isStale).toBe(true);
    entry.invalidate({ inFlight: "cancel" });
    expect(meta?.abortController.signal.aborted).toBe(true);
    const cancelled = entry.peek();
    entry.invalidate();
    await request;
    expect(entry.peek()).toBe(cancelled);
    expect(cancelled).toMatchObject({ inFlight: null, payload: { status: "pending", isStale: true } });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("retains data and aborts the old run when cancelling an active refresh", async () => {
    const query = vi.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockResolvedValueOnce(3);
    const entry = createEntry(query);
    const release = entry.holdManually();
    await Promise.resolve();
    entry.invalidate();
    const refresh = entry.peek();
    expect(refresh.payload).toMatchObject({ status: "invalidating", data: 1 });
    entry.invalidate({ inFlight: "join" });
    expect(entry.peek()).toBe(refresh);
    entry.invalidate({ inFlight: "cancel" });
    expect(refresh.inFlight?.abortController.signal.aborted).toBe(true);
    await Promise.resolve();
    expect(entry.peek()).toMatchObject({ inFlight: null, payload: { status: "success", data: 3 } });
    release();
  });

  it("waits for stream completion, not an emission, before consuming a trail", () => {
    const stream = new Subject<number>();
    const next = new Subject<number>();
    const query = vi.fn().mockReturnValueOnce(stream).mockReturnValue(next);
    const entry = createEntry(query);
    const first = entry.peek().inFlight;
    expect(first).toEqual({ isStreamReceived: true, abortController: expect.any(AbortController) });
    const release = entry.holdManually();
    stream.next(1);
    entry.invalidate({ inFlight: "trail" });
    stream.next(2);
    expect(entry.peek().inFlight).toBe(first);
    expect(entry.peek().payload).toMatchObject({ status: "success", data: 2, isStale: true });
    expect(query).toHaveBeenCalledTimes(1);
    stream.complete();
    expect(entry.peek().inFlight?.abortController.signal).toBe(query.mock.calls[1][1]);
    expect(entry.peek().inFlight?.isStreamReceived).toBe(true);
    expect(entry.peek().payload).toMatchObject({ status: "invalidating", data: 2, isStale: false });
    next.next(3);
    next.complete();
    release();
  });

  it("clears a failed load on the first hold after invalidation", async () => {
    const query = vi.fn().mockRejectedValueOnce("failed").mockResolvedValueOnce(1);
    const entry = createEntry(query);
    await Promise.resolve();
    entry.invalidate();
    expect(entry.peek().payload).toMatchObject({ status: "error", error: "failed", isStale: true });
    const release = entry.holdManually();
    expect(entry.peek().payload).toMatchObject({ status: "pending", error: null, isStale: false });
    await Promise.resolve();
    expect(entry.peek().payload.data).toBe(1);
    release();
  });
});
