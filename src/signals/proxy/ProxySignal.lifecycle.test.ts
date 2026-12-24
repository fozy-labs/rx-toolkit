import { Signal } from "../signals";

import { unstable_ProxySignal as ProxySignal } from "./ProxySignal";
import type { ProxyStateSignal } from "./types";

describe("unstable_ProxySignal lifecycle", () => {
    describe("dormant computed correctness", () => {
        it("computed.peek() reflects a mutate that happened while the computed was unobserved", () => {
            const s$ = ProxySignal.state({ a: { b: 1 } });
            const c = Signal.compute(() => s$.root.a.b());
            const eff = Signal.effect(() => {
                c();
            });
            expect(c.peek()).toBe(1);

            // make the computed dormant
            eff.unsubscribe();

            s$.mutate((draft) => {
                draft.a.b = 42;
            });

            expect(c.peek()).toBe(42);

            c.dispose();
            s$.dispose();
        });

        it("computed re-observed after several mutates emits the current value, not a stale one", () => {
            const s$ = ProxySignal.state({ a: { b: 1 } });
            const c = Signal.compute(() => s$.root.a.b());
            const eff1 = Signal.effect(() => {
                c();
            });
            expect(c.peek()).toBe(1);
            eff1.unsubscribe();

            s$.mutate((draft) => {
                draft.a.b = 2;
            });
            s$.mutate((draft) => {
                draft.a.b = 3;
            });
            s$.mutate((draft) => {
                draft.a.b = 4;
            });

            const seen: number[] = [];
            const eff2 = Signal.effect(() => {
                seen.push(c());
            });
            expect(seen).toEqual([4]);

            eff2.unsubscribe();
            c.dispose();
            s$.dispose();
        });

        it("effect unsubscribed and a new effect on the same path sees updates from subsequent mutates", () => {
            const s$ = ProxySignal.state({ a: { b: 1 } });

            const seen1: number[] = [];
            const c1 = Signal.compute(() => s$.root.a.b());
            const eff1 = Signal.effect(() => {
                seen1.push(c1());
            });
            expect(seen1).toEqual([1]);
            eff1.unsubscribe();
            c1.dispose();

            s$.mutate((draft) => {
                draft.a.b = 2;
            });

            const seen2: number[] = [];
            const c2 = Signal.compute(() => s$.root.a.b());
            const eff2 = Signal.effect(() => {
                seen2.push(c2());
            });
            expect(seen2).toEqual([2]);

            s$.mutate((draft) => {
                draft.a.b = 3;
            });
            expect(seen2).toEqual([2, 3]);

            eff2.unsubscribe();
            c2.dispose();
            s$.dispose();
        });
    });

    describe("long-lived stores", () => {
        it("reading many distinct dynamic paths then deleting those entries keeps subsequent reads returning undefined", () => {
            const s$ = ProxySignal.state<{ items: Record<string, { v: number }> }>({
                items: {},
            });

            s$.mutate((draft) => {
                for (let i = 0; i < 100; i++) {
                    draft.items[String(i)] = { v: i };
                }
            });

            for (let i = 0; i < 100; i++) {
                const key = String(i);
                expect((s$.root as any).items[key].v()).toBe(i);
            }

            s$.mutate((draft) => {
                for (let i = 0; i < 100; i++) {
                    delete draft.items[String(i)];
                }
            });

            for (let i = 0; i < 100; i++) {
                const key = String(i);
                expect((s$.root as any).items[key]?.()).toBeUndefined();
                expect((s$.root as any).items[key].v()).toBeUndefined();
            }

            s$.dispose();
        });

        it("a path recreated after its subtree was deleted and re-added still tracks updates in an active effect", () => {
            const s$ = ProxySignal.state<{ a?: { b: number } }>({ a: { b: 1 } });

            const seen: (number | undefined)[] = [];
            const c = Signal.compute(() => s$.root.a.b());
            const eff = Signal.effect(() => {
                seen.push(c());
            });
            expect(seen).toEqual([1]);

            s$.mutate((draft) => {
                delete draft.a;
            });
            expect(seen[seen.length - 1]).toBeUndefined();

            s$.mutate((draft) => {
                draft.a = { b: 7 };
            });
            expect(seen[seen.length - 1]).toBe(7);

            s$.mutate((draft) => {
                draft.a!.b = 8;
            });
            expect(seen[seen.length - 1]).toBe(8);

            eff.unsubscribe();
            c.dispose();
            s$.dispose();
        });
    });

    describe("collections inside the store", () => {
        it("mutate can set into a Map held in the state and root subscriber sees a new root reference", () => {
            const s$ = ProxySignal.state<{ m: Map<string, number> }>({
                m: new Map([["a", 1]]),
            });
            const roots: { m: Map<string, number> }[] = [];
            const sub = s$.obs.subscribe((v) => roots.push(v));
            const before = s$.peek();

            s$.mutate((draft) => {
                draft.m.set("b", 2);
            });

            expect(s$.peek()).not.toBe(before);
            expect(s$.peek().m.get("b")).toBe(2);
            expect(roots).toHaveLength(2);
            expect(roots[1]).toBe(s$.peek());

            sub.unsubscribe();
            s$.dispose();
        });

        it("mutate can add to a Set held in the state and s$.peek() reflects it", () => {
            const s$ = ProxySignal.state<{ s: Set<number> }>({
                s: new Set([1]),
            });

            s$.mutate((draft) => {
                draft.s.add(2);
            });

            expect(s$.peek().s.has(2)).toBe(true);
            expect(s$.peek().s.size).toBe(2);

            s$.dispose();
        });

        it("replacing a Map wholesale via update() notifies a computed reading the parent object path", () => {
            const s$ = ProxySignal.state<{ container: { m: Map<string, number> } }>({
                container: { m: new Map([["a", 1]]) },
            });

            const seen: { m: Map<string, number> }[] = [];
            const c = Signal.compute(() => s$.root.container());
            const eff = Signal.effect(() => {
                seen.push(c());
            });
            expect(seen).toHaveLength(1);

            s$.update((prev) => ({
                ...prev,
                container: { m: new Map([["b", 2]]) },
            }));

            expect(seen).toHaveLength(2);
            expect(seen[1].m.get("b")).toBe(2);

            eff.unsubscribe();
            c.dispose();
            s$.dispose();
        });
    });

    describe("retention (cold-path reaping)", () => {
        const flushMicrotasks = () => new Promise<void>((r) => setTimeout(r, 0));

        it("prunes a cold node after its last observer leaves, yet re-reads stay live", async () => {
            const s$ = ProxySignal.state<{ hot: { n: number }; store: { items: Record<string, { v: number }> } }>({
                hot: { n: 0 },
                store: { items: { keep: { v: 0 } } },
            });
            // A sibling observer keeps `store` alive so a hot write never walks items.
            const keep = Signal.effect(() => (s$.root as any).store.items.keep.v());

            // Read a dynamic item reactively, then drop it → node goes cold.
            const eff = Signal.effect(() => (s$.root as any).store.items.cold.v());
            eff.unsubscribe();
            await flushMicrotasks();

            // The cold node is gone, but a fresh read still returns the live value.
            expect((s$.root as any).store.items.cold.v()).toBeUndefined();
            s$.mutate((d) => {
                d.store.items.cold = { v: 9 };
            });
            expect((s$.root as any).store.items.cold.v()).toBe(9);

            keep.unsubscribe();
            s$.dispose();
        });

        it("dropping one of two observers does not reap a still-observed path", async () => {
            const s$ = ProxySignal.state({ a: { b: 1 } });
            const seen: number[] = [];
            const c = Signal.compute(() => s$.root.a.b());
            const survivor = Signal.effect(() => {
                seen.push(c());
            }); // stays subscribed
            const transient = Signal.effect(() => {
                c();
            });
            transient.unsubscribe(); // refcount drops but stays > 0
            await flushMicrotasks();

            s$.mutate((d) => {
                d.a.b = 2;
            });
            expect(seen).toEqual([1, 2]); // path survived; survivor still updated

            survivor.unsubscribe();
            c.dispose();
            s$.dispose();
        });

        it("a stale scheduled reap does not detach a node recreated for the same path", async () => {
            const s$ = ProxySignal.state<{ a: { b: number; c: number } }>({ a: { b: 1, c: 0 } });

            // A sibling observer keeps `a` alive so a hot write walks INTO it.
            const keepA = Signal.effect(() => (s$.root as any).a.c());

            // Observe a.b then drop it → schedules a deferred reap holding the old node.
            const eff1 = Signal.effect(() => (s$.root as any).a.b());
            eff1.unsubscribe();

            // A commit descends into `a` and prunes the cold `b` node synchronously,
            // before the scheduled reap microtask runs.
            s$.mutate((d) => {
                d.a.b = 2;
            });

            // Re-observe the same path → a fresh, live node is created under `a`.
            const seen: (number | undefined)[] = [];
            const eff2 = Signal.effect(() => {
                seen.push((s$.root as any).a.b());
            });
            expect(seen).toEqual([2]);

            // The stale reap fires now; it must NOT unlink the freshly created node.
            await flushMicrotasks();

            s$.mutate((d) => {
                d.a.b = 3;
            });
            expect(seen).toEqual([2, 3]); // new node stayed attached and reactive

            eff2.unsubscribe();
            keepA.unsubscribe();
            s$.dispose();
        });

        it("reaping does not disturb a still-observed sibling path", async () => {
            const s$ = ProxySignal.state<Record<string, { v: number }>>({ a: { v: 1 }, b: { v: 2 } });
            const seenA: (number | undefined)[] = [];
            const effA = Signal.effect(() => {
                seenA.push((s$.root as any).a.v());
            });

            const effB = Signal.effect(() => (s$.root as any).b.v());
            effB.unsubscribe(); // b goes cold and is reaped
            await flushMicrotasks();

            s$.mutate((d) => {
                d.a = { v: 10 };
            });
            expect(seenA.at(-1)).toBe(10); // a still fully reactive

            effA.unsubscribe();
            s$.dispose();
        });
    });

    // A path proxy is cached on its trie node, so getting the same proxy back
    // after a tick means the node was retained.
    describe("retention (never-observed paths)", () => {
        const flushMicrotasks = () => new Promise<void>((r) => setTimeout(r, 0));
        type Cache = { cache: Record<string, number>; other: number };

        it.each([
            ["navigated", (s$: ProxyStateSignal<Cache>, key: string) => void s$.root.cache[key]],
            ["read untracked", (s$: ProxyStateSignal<Cache>, key: string) => void s$.root.cache[key]()],
            [
                "read by an unobserved computed",
                (s$: ProxyStateSignal<Cache>, key: string) => {
                    Signal.compute(() => s$.root.cache[key]()).peek();
                },
            ],
            [
                "checked with `in` by an unobserved computed",
                (s$: ProxyStateSignal<Cache>, key: string) => {
                    Signal.compute(() => key in s$.root.cache[key]).peek();
                },
            ],
        ])("drops a path that is only %s, under an observed branch", async (_, access) => {
            const s$ = ProxySignal.state<Cache>({ cache: { hot: 1 }, other: 0 });
            const keep = Signal.effect(() => void s$.root.cache.hot());
            const kept = ["k0", "k1", "k2", "hot"].map((key) => {
                access(s$, key);
                return s$.root.cache[key];
            });
            await flushMicrotasks();
            s$.mutate((d) => void (d.other = 1));

            expect(["k0", "k1", "k2", "hot"].map((key, i) => s$.root.cache[key] === kept[i])).toEqual([
                false,
                false,
                false,
                true,
            ]);
            keep.unsubscribe();
        });

        // Counts trie nodes the end-of-tick reap visits: each visit reads a
        // node's children Map. Unobserved siblings sitting before an observed
        // one must not be rewalked for every reaped sibling.
        it("reaps many navigated siblings of an observed path in linear work", async () => {
            const count = 1000;
            const s$ = ProxySignal.state<{ c: Record<string, number> }>({ c: {} });
            for (let i = 0; i < count; i++) void s$.root.c[`k${i}`];
            const hot = Signal.effect(() => void s$.root.c.hot());

            const values = vi.spyOn(Map.prototype, "values");
            try {
                await flushMicrotasks();
                expect(values.mock.calls.length).toBeLessThan(10 * count);
            } finally {
                values.mockRestore();
            }
            const kept = s$.root.c.hot;
            await flushMicrotasks();
            expect(s$.root.c.hot).toBe(kept);
            hot.unsubscribe();
        });

        it("a computed whose path was dropped wakes its later observer", async () => {
            const s$ = ProxySignal.state({ a: { b: 1 } });
            const c = Signal.compute(() => s$.root.a.b());
            expect(c.peek()).toBe(1);
            await flushMicrotasks();

            const seen: number[] = [];
            const eff = Signal.effect(() => {
                seen.push(c());
            });
            s$.mutate((d) => void (d.a.b = 2));
            expect(seen).toEqual([1, 2]);
            eff.unsubscribe();
        });

        it("an update reaches an effect through a nested computed after the path node was dropped", async () => {
            const s$ = ProxySignal.state({ a: { b: 1 } });
            const inner = Signal.compute(() => s$.root.a.b());
            const outer = Signal.compute(() => inner() * 10);
            expect(outer.peek()).toBe(10);
            await flushMicrotasks();

            const seen: number[] = [];
            const eff = Signal.effect(() => {
                seen.push(outer());
            });
            s$.mutate((d) => void (d.a.b = 2));
            expect(seen).toEqual([10, 20]);
            eff.unsubscribe();
        });

        it("a computed over Object.keys whose path was dropped wakes its later observer", async () => {
            const s$ = ProxySignal.state<{ a: Record<string, number> }>({ a: { x: 1 } });
            const c = Signal.compute(() => Object.keys(s$.root.a).join());
            expect(c.peek()).toBe("x");
            await flushMicrotasks();

            const seen: string[] = [];
            const eff = Signal.effect(() => {
                seen.push(c());
            });
            s$.mutate((d) => void (d.a.y = 2));
            expect(seen).toEqual(["x", "x,y"]);
            eff.unsubscribe();
        });
    });
});
