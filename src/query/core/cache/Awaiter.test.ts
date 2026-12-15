import { describe, expect, it, vi } from "vitest";

import { CacheEntryRemovedError } from "../errors";

import { CacheEntry } from "./CacheEntry";

function createEntry() {
  return new CacheEntry<number>(0, { devtoolsKey: "test", retentionTime: false });
}

describe("CacheEntry.waitFor", () => {
  it("shares pending waits and releases the entry after the last predicate matches", async () => {
    const entry = createEntry();
    const positive = vi.fn((value: number) => value > 0);
    const first = entry.waitFor(positive);
    expect(entry.waitFor(positive)).toBe(first);
    const second = entry.waitFor((value) => value === 2);
    entry.state$.update((value) => value + 1);
    await expect(first).resolves.toBe(1);
    expect(positive).toHaveBeenCalledTimes(2);
    expect(entry.isActive).toBe(true);
    entry.set(2);
    await expect(second).resolves.toBe(2);
    expect(entry.isActive).toBe(false);
    await expect(entry.waitFor(positive)).resolves.toBe(2);
  });

  it("captures a synchronous match during activation", async () => {
    const entry = new CacheEntry<number>(0, {
      devtoolsKey: "test",
      retentionTime: false,
      onActive: () => entry.set(1),
    });
    await expect(entry.waitFor((value) => value === 1)).resolves.toBe(1);
  });

  it("isolates throwing predicates and rejects pending and future waits on disposal", async () => {
    const entry = createEntry();
    const bad = entry.waitFor((value) => {
      if (value) throw new Error("bad predicate");
      return false;
    });
    const pending = entry.waitFor(() => false);
    entry.set(1);
    await expect(bad).rejects.toThrow("bad predicate");
    entry.state$.dispose();
    await expect(pending).rejects.toBeInstanceOf(CacheEntryRemovedError);
    await expect(entry.waitFor(() => true)).rejects.toBeInstanceOf(CacheEntryRemovedError);
  });
});
