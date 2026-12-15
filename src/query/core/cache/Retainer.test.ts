import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_TIMEOUT_DELAY } from "@/common/utils";

import { Retainer, type TRetainerOptions } from "./Retainer";

// ==================== Helpers ====================

function createRetainer(overrides: Partial<TRetainerOptions> = {}) {
    const opts = {
        retentionTime: vi.fn(() => 1000),
        key: "test:1",
        onActive: vi.fn(),
        onMelting: vi.fn(),
        onExpire: vi.fn(),
        ...overrides,
    };
    return { retainer: new Retainer(opts), opts };
}

// ==================== Tests ====================

describe("Retainer", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    // ==================== Birth ====================

    it("is born melting, without a timer: the policy runs on the active → retention transition only", () => {
        const { retainer, opts } = createRetainer();

        expect(retainer.isMelting).toBe(true);
        expect(opts.retentionTime).not.toHaveBeenCalled();

        vi.advanceTimersByTime(60_000);
        expect(opts.onExpire).not.toHaveBeenCalled();
        expect(opts.onActive).not.toHaveBeenCalled();
    });

    // ==================== hold / release ====================

    it("hold() makes it active, the release makes it melting again", () => {
        const { retainer, opts } = createRetainer();

        const release = retainer.hold();
        expect(retainer.isMelting).toBe(false);
        expect(opts.onActive).toHaveBeenCalledTimes(1);
        expect(opts.onMelting).not.toHaveBeenCalled();

        release();
        expect(retainer.isMelting).toBe(true);
        expect(opts.onMelting).toHaveBeenCalledTimes(1);
    });

    it("the hooks fire on the 0 ↔ 1 edges only", () => {
        const { retainer, opts } = createRetainer();

        const releaseA = retainer.hold();
        const releaseB = retainer.hold();
        expect(opts.onActive).toHaveBeenCalledTimes(1);

        releaseA();
        expect(retainer.isMelting).toBe(false);
        expect(opts.onMelting).not.toHaveBeenCalled();

        releaseB();
        expect(retainer.isMelting).toBe(true);
        expect(opts.onMelting).toHaveBeenCalledTimes(1);
    });

    it("a repeated release is a no-op", () => {
        const { retainer, opts } = createRetainer();

        const release = retainer.hold();
        release();
        release();

        expect(opts.onMelting).toHaveBeenCalledTimes(1);
        expect(opts.retentionTime).toHaveBeenCalledTimes(1);

        // The count did not go negative: the next hold is a real 0 → 1 edge.
        retainer.hold();
        expect(retainer.isMelting).toBe(false);
        expect(opts.onActive).toHaveBeenCalledTimes(2);
    });

    // ==================== Retention timer ====================

    it("the last release arms the policy's delay; expiry fires onExpire once", () => {
        const { retainer, opts } = createRetainer({ retentionTime: () => 5000 });

        retainer.hold()();

        vi.advanceTimersByTime(4999);
        expect(opts.onExpire).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1);
        expect(opts.onExpire).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(60_000);
        expect(opts.onExpire).toHaveBeenCalledTimes(1);
    });

    it("a hold before expiry disarms the timer", () => {
        const { retainer, opts } = createRetainer({ retentionTime: () => 5000 });

        retainer.hold()();
        vi.advanceTimersByTime(3000);

        const release = retainer.hold();
        vi.advanceTimersByTime(10_000);
        expect(opts.onExpire).not.toHaveBeenCalled();

        // The next release starts a fresh cycle with the full delay.
        release();
        vi.advanceTimersByTime(4999);
        expect(opts.onExpire).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(opts.onExpire).toHaveBeenCalledTimes(1);
    });

    it("the policy runs once per melting cycle, after onMelting", () => {
        const order: string[] = [];
        const { retainer, opts } = createRetainer({
            retentionTime: vi.fn(() => {
                order.push("retentionTime");
                return 1000;
            }),
            onMelting: vi.fn(() => {
                order.push("onMelting");
            }),
        });

        retainer.hold()();
        expect(order).toEqual(["onMelting", "retentionTime"]);

        retainer.hold()();
        expect(opts.retentionTime).toHaveBeenCalledTimes(2);
    });

    it.each([false, MAX_TIMEOUT_DELAY + 1, Infinity] as const)("a delay of %s arms no timer", (delay) => {
        const { retainer, opts } = createRetainer({ retentionTime: () => delay });

        retainer.hold()();
        expect(retainer.isMelting).toBe(true);

        expect(vi.getTimerCount()).toBe(0);
        expect(opts.onExpire).not.toHaveBeenCalled();
    });

    it.each([-1, 0, NaN])("a delay of %s expires on the next timer tick", (delay) => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const { retainer, opts } = createRetainer({ retentionTime: () => delay });
        retainer.hold()();
        expect(opts.onExpire).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledTimes(Number.isNaN(delay) ? 1 : 0);
        vi.advanceTimersByTime(0);
        expect(opts.onExpire).toHaveBeenCalledOnce();
    });

    it("a throwing policy is logged with the key and read as an immediate eviction", () => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        const { retainer, opts } = createRetainer({
            key: "users:1",
            retentionTime: () => {
                throw new Error("retention boom");
            },
        });

        // The throw must not escape the release (a consumer's teardown).
        expect(() => retainer.hold()()).not.toThrow();

        expect(consoleError).toHaveBeenCalledTimes(1);
        expect(String(consoleError.mock.calls[0]?.[0])).toContain("users:1");

        vi.advanceTimersByTime(0);
        expect(opts.onExpire).toHaveBeenCalledTimes(1);
    });

    // ==================== onActive throwing ====================

    it("a throwing onActive hands the hold back and rethrows", () => {
        const failure = new Error("active boom");
        const { retainer, opts } = createRetainer({
            onActive: vi.fn(() => {
                throw failure;
            }),
        });

        expect(() => retainer.hold()).toThrow(failure);
        expect(retainer.isMelting).toBe(true);
        expect(opts.onMelting).toHaveBeenCalledTimes(1);
    });

    // ==================== holdTime ====================

    it("holdTime() puts off an eviction due within it to its end", () => {
        const { retainer, opts } = createRetainer({ retentionTime: () => 0 });

        retainer.holdTime(100);
        retainer.hold()();
        expect(retainer.isMelting).toBe(true);
        expect(opts.onMelting).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(99);
        expect(opts.onExpire).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(opts.onExpire).toHaveBeenCalledTimes(1);
    });

    it("holdTime() extends an armed timer and a shorter call cannot shorten it", () => {
        const { retainer, opts } = createRetainer({ retentionTime: () => 10 });

        retainer.hold()();
        retainer.holdTime(100);
        retainer.holdTime(50);

        vi.advanceTimersByTime(99);
        expect(opts.onExpire).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(opts.onExpire).toHaveBeenCalledTimes(1);
    });

    it("holdTime() does not shorten a longer retention", () => {
        const { retainer, opts } = createRetainer({ retentionTime: () => 1000 });

        retainer.holdTime(500);
        retainer.hold()();

        vi.advanceTimersByTime(999);
        expect(opts.onExpire).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(opts.onExpire).toHaveBeenCalledTimes(1);
    });

    it("holdTime() neither holds nor arms: a never-held entry still never expires", () => {
        const { retainer, opts } = createRetainer({ retentionTime: () => 0 });

        retainer.holdTime(100);
        expect(retainer.isMelting).toBe(true);
        expect(opts.onActive).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);

        vi.advanceTimersByTime(60_000);
        expect(opts.onExpire).not.toHaveBeenCalled();
    });

    // ==================== dispose ====================

    it("dispose() disarms the timer", () => {
        const { retainer, opts } = createRetainer({ retentionTime: () => 5000 });

        retainer.hold()();
        retainer.dispose();

        vi.advanceTimersByTime(60_000);
        expect(opts.onExpire).not.toHaveBeenCalled();
    });

    it("dispose() with live holds: their later release is a no-op", () => {
        const { retainer, opts } = createRetainer();

        const release = retainer.hold();
        retainer.dispose();
        release();

        expect(opts.onMelting).not.toHaveBeenCalled();
        expect(opts.retentionTime).not.toHaveBeenCalled();
    });

    it("hold() after dispose() is a no-op returning a no-op release", () => {
        const { retainer, opts } = createRetainer();
        retainer.dispose();

        const release = retainer.hold();
        expect(retainer.isMelting).toBe(true);
        expect(opts.onActive).not.toHaveBeenCalled();

        release();
        expect(opts.onMelting).not.toHaveBeenCalled();
    });
});
