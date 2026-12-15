import { describe, expect, it, vi } from "vitest";

import { CacheEntry } from "./CacheEntry";

function createEntry() {
  const onActive = vi.fn();
  const onMelting = vi.fn();
  const entry = new CacheEntry<number>(0, { retentionTime: false, devtoolsKey: "test", onActive, onMelting });
  return { entry, onActive, onMelting };
}

describe("CacheEntry.obs", () => {
  it("holds the entry until the last subscriber leaves", () => {
    const { entry, onActive, onMelting } = createEntry();
    const first = entry.obs.subscribe();
    const second = entry.obs.subscribe();
    expect(onActive).toHaveBeenCalledOnce();
    first.unsubscribe();
    expect(entry.isActive).toBe(true);
    second.unsubscribe();
    expect(entry.isMelting).toBe(true);
    expect(onMelting).toHaveBeenCalledOnce();
  });

  it("replays the current state and stops delivering on unsubscribe", () => {
    const { entry } = createEntry();
    const seen: number[] = [];
    const subscription = entry.obs.subscribe((value) => seen.push(value));
    entry.set(1);
    subscription.unsubscribe();
    entry.set(2);
    expect(seen).toEqual([0, 1]);
  });

  it("delivers the state written on activation but not the one written on release", () => {
    const entry = new CacheEntry<number>(0, {
      devtoolsKey: "test",
      retentionTime: false,
      onActive: () => entry.set(1),
      onMelting: () => entry.set(2),
    });
    const seen: number[] = [];
    entry.obs.subscribe((value) => seen.push(value)).unsubscribe();
    expect(seen).toEqual([1]);
    expect(entry.peek()).toBe(2);
  });

  it("shares the hold count with manual holds", () => {
    const { entry, onActive, onMelting } = createEntry();
    const subscription = entry.obs.subscribe();
    const release = entry.holdManually();
    expect(onActive).toHaveBeenCalledOnce();
    subscription.unsubscribe();
    expect(entry.isActive).toBe(true);
    release();
    expect(entry.isMelting).toBe(true);
    expect(onMelting).toHaveBeenCalledOnce();
  });

  it("completes late subscriptions without activating the entry", () => {
    const { entry, onActive } = createEntry();
    entry.complete();
    const complete = vi.fn();
    entry.obs.subscribe({ complete });
    expect(complete).toHaveBeenCalledOnce();
    expect(onActive).not.toHaveBeenCalled();
  });
});
