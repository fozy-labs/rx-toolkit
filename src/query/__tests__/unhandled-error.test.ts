import { afterEach, describe, expect, it, vi } from "vitest";

import { flushMicrotasks } from "@/__tests__/helpers/async-helpers";
import { createApi } from "@/query/api/createApi";
import { Signal } from "@/signals";

import type { IApi, IResource, TOnUnhandledError } from "@/query/types";

type Item = { value: string };

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function loadedItem(api: IApi) {
  const queryFn = vi.fn(async (id: number): Promise<Item> => ({ value: `item-${id}` }));
  const resource = api.createResource<number, Item>({ key: "items", queryFn, retentionTime: false });
  const entry = resource.getEntry(1, true);
  await flushMicrotasks();
  return { resource, entry, queryFn };
}

/** An effect that reads the entry and throws on every change after its first run. */
function throwOnChange(resource: IResource<number, Item>, failure: Error) {
  const entry = resource.getEntry(1)!;
  let isFirstRun = true;
  const effect = Signal.effect(() => {
    entry.value$();
    if (!isFirstRun) throw failure;
    isFirstRun = false;
  });
  cleanups.push(() => effect.unsubscribe());
}

const itemContext = { source: "resource", key: "items", entryKey: "1", args: 1 };

describe("onUnhandledError — a subscriber of an entry throws", () => {
  it("invalidate() does not throw, re-queries and reports the error with its entry", async () => {
    const onUnhandledError = vi.fn<TOnUnhandledError>();
    const { resource, entry, queryFn } = await loadedItem(createApi({ onUnhandledError }));
    const failure = new Error("effect");
    throwOnChange(resource, failure);

    expect(() => resource.invalidate(1)).not.toThrow();
    expect(onUnhandledError.mock.calls).toEqual([[failure, { ...itemContext, origin: "subscriber" }]]);
    await flushMicrotasks();
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(entry.peek().status).toBe("success");
  });

  it("createPatch() returns a handle that still rolls the patch back", async () => {
    const onUnhandledError = vi.fn<TOnUnhandledError>();
    const { resource, entry } = await loadedItem(createApi({ onUnhandledError }));
    const failure = new Error("effect");
    throwOnChange(resource, failure);

    const handle = entry.createPatch((draft) => { draft.value = "patched"; });
    expect(entry.peek().data).toEqual({ value: "patched" });
    handle!.abort();
    expect(entry.peek()).toMatchObject({ data: { value: "item-1" }, patchState: null });
    expect(onUnhandledError.mock.calls.map(([error]) => error)).toEqual([failure, failure]);
  });

  it("does not replace the outcome of a command that patched the entry", async () => {
    const onUnhandledError = vi.fn<TOnUnhandledError>();
    const api = createApi({ onUnhandledError });
    const { resource, entry } = await loadedItem(api);
    const failure = new Error("effect");
    throwOnChange(resource, failure);
    const onCacheEntryAdded = vi.fn();
    const request = Promise.withResolvers<string>();
    const queryFn = vi.fn(() => request.promise);
    const command = api.createCommand<number, string>({
      queryFn,
      onCacheEntryAdded,
      links: (link) => link({
        resource,
        forwardArgs: (id) => id,
        optimisticUpdate: (draft) => { draft.value = "optimistic"; },
      }),
    });

    const settled = vi.fn();
    const result = command.execute(1);
    result.catch(settled);
    await flushMicrotasks();
    expect(queryFn).toHaveBeenCalledOnce();
    expect(onCacheEntryAdded).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
    expect(onUnhandledError).toHaveBeenCalledWith(failure, expect.objectContaining({ source: "command" }));
    expect(entry.peek().data).toEqual({ value: "optimistic" });
    request.reject(new Error("offline"));
    await expect(result).rejects.not.toBe(failure);
    expect(entry.peek()).toMatchObject({ data: { value: "item-1" }, patchState: null });
  });

  it("does not interrupt the creation of an entry", async () => {
    const onUnhandledError = vi.fn<TOnUnhandledError>();
    const onCacheEntryAdded = vi.fn();
    const resource = createApi({ onUnhandledError }).createResource<number, string>({
      key: "items",
      queryFn: async () => "data",
      retentionTime: false,
      onCacheEntryAdded,
    });
    const failure = new Error("effect");
    const entry$ = resource.getEntry$(1);
    const effect = Signal.effect(() => {
      if (entry$()) throw failure;
    });
    cleanups.push(() => effect.unsubscribe());

    const entry = resource.getEntry(1, true);
    expect(resource.getEntry(1)).toBe(entry);
    expect(onCacheEntryAdded).toHaveBeenCalledOnce();
    expect(onUnhandledError.mock.calls).toEqual([[failure, { ...itemContext, origin: "subscriber" }]]);
  });

  it("without a handler throws the error from a timer", async () => {
    const { resource, entry } = await loadedItem(createApi());
    const failure = new Error("effect");
    throwOnChange(resource, failure);
    vi.useFakeTimers();

    expect(entry.createPatch((draft) => { draft.value = "patched"; })).not.toBeNull();
    expect(() => vi.runAllTimers()).toThrow(failure);
  });

  it("a throwing handler is logged and does not cost the caller its handle", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = new Error("handler");
    const failure = new Error("effect");
    const { resource, entry } = await loadedItem(createApi({ onUnhandledError: () => { throw broken; } }));
    throwOnChange(resource, failure);

    expect(entry.createPatch((draft) => { draft.value = "patched"; })).not.toBeNull();
    const logged = report.mock.calls.flat();
    expect(logged).toContain(broken);
    expect(logged).toContain(failure);
  });

  it("does not make the handler's reads dependencies of the caller", async () => {
    const token = Signal.state(0);
    const onUnhandledError = vi.fn(() => { token(); });
    const { resource, entry } = await loadedItem(createApi({ onUnhandledError }));
    throwOnChange(resource, new Error("effect"));
    const runs = vi.fn();
    const caller = Signal.effect(() => {
      runs();
      entry.createPatch((draft) => { draft.value += "!"; });
    });
    cleanups.push(() => caller.unsubscribe());
    expect(onUnhandledError).toHaveBeenCalledOnce();
    token.set(1);
    expect(runs).toHaveBeenCalledOnce();
  });

  it("does not report a failed query", async () => {
    const onUnhandledError = vi.fn<TOnUnhandledError>();
    const resource = createApi({ onUnhandledError }).createResource<number, string>({
      queryFn: () => Promise.reject(new Error("offline")),
      retentionTime: false,
    });
    await expect(resource.ensure(1)).rejects.toThrow("offline");
    expect(onUnhandledError).not.toHaveBeenCalled();
  });
});

describe("onUnhandledError — a user callback throws", () => {
  it("receives a mapError failure instead of the console, and the query keeps its raw error", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const onUnhandledError = vi.fn<TOnUnhandledError>();
    const broken = new Error("mapper");
    const raw = new Error("offline");
    const resource = createApi({
      onUnhandledError,
      mapError: () => { throw broken; },
    }).createResource<number, string>({ key: "items", queryFn: () => Promise.reject(raw), retentionTime: false });

    await expect(resource.ensure(1)).rejects.toBe(raw);
    expect(onUnhandledError.mock.calls).toEqual([[broken, { ...itemContext, origin: "mapError" }]]);
    expect(report).not.toHaveBeenCalled();
  });

  it("receives a retentionTime failure instead of the console, and the entry is still evicted", async () => {
    vi.useFakeTimers();
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const onUnhandledError = vi.fn<TOnUnhandledError>();
    const broken = new Error("retention");
    const resource = createApi({ onUnhandledError }).createResource<number, string>({
      key: "items",
      queryFn: async () => "data",
      retentionTime: () => { throw broken; },
    });
    const entry = resource.getEntry(1, true);
    await flushMicrotasks();
    entry.obs.subscribe().unsubscribe();

    expect(onUnhandledError.mock.calls).toEqual([[broken, { ...itemContext, origin: "retentionTime" }]]);
    expect(report).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(resource.getEntry(1)).toBeNull();
  });

  it("receives a link failure instead of the console, naming the command", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => {});
    const onUnhandledError = vi.fn<TOnUnhandledError>();
    const api = createApi({ onUnhandledError });
    const { resource } = await loadedItem(api);
    const broken = new Error("update");
    const command = api.createCommand<number, string>({
      key: "save",
      queryFn: async () => "saved",
      links: (link) => link({
        resource,
        forwardArgs: (id) => id,
        update: () => { throw broken; },
      }),
    });

    void command.execute(1, "k1").catch(() => {});
    await flushMicrotasks();
    expect(onUnhandledError.mock.calls).toEqual([
      [broken, { source: "command", origin: "link", key: "save", entryKey: "k1", args: 1 }],
    ]);
    expect(report).not.toHaveBeenCalled();
  });
});
