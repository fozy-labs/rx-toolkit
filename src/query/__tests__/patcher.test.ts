import { applyPatches } from "immer";
import { describe, expect, it } from "vitest";

import { createPatches, rebasePatches, replayPatchEntries } from "@/query/core/patcher/Patcher";

describe("createPatches", () => {
    it("produces next state and forward/inverse patches", () => {
        const base = { name: "Alice", age: 30 };
        const [next, forward, inverse] = createPatches(base, (draft) => {
            draft.age = 31;
        });

        expect(next).toEqual({ name: "Alice", age: 31 });
        expect(forward.length).toBeGreaterThan(0);
        expect(inverse.length).toBeGreaterThan(0);
        expect(forward[0]).toMatchObject({ op: "replace", path: ["age"], value: 31 });
        expect(inverse[0]).toMatchObject({ op: "replace", path: ["age"], value: 30 });
    });

    it("returns empty patches when recipe makes no changes", () => {
        const base = { x: 1 };
        const [next, forward, inverse] = createPatches(base, () => {});

        expect(next).toEqual({ x: 1 });
        expect(forward).toEqual([]);
        expect(inverse).toEqual([]);
    });

    it("handles nested object mutations", () => {
        const base = { user: { name: "Bob", scores: [10, 20] } };
        const [next, forward] = createPatches(base, (draft) => {
            draft.user.scores.push(30);
        });

        expect(next.user.scores).toEqual([10, 20, 30]);
        expect(forward.length).toBeGreaterThan(0);
    });

    it("does not mutate the original base object", () => {
        const base = { value: 1 };
        const copy = { ...base };
        createPatches(base, (draft) => {
            draft.value = 99;
        });

        expect(base).toEqual(copy);
    });
});

describe("rebasePatches", () => {
    it("re-derives patches by replaying forward patches on a new base", () => {
        const original = { count: 0 };
        const [, forwardFromOriginal] = createPatches(original, (draft) => {
            draft.count = 5;
        });

        const newBase = { count: 10 };
        const [result, newForward, newInverse] = rebasePatches(newBase, forwardFromOriginal);

        expect(result).toEqual({ count: 5 });
        expect(newForward.length).toBeGreaterThan(0);
        expect(newInverse.length).toBeGreaterThan(0);
        expect(newInverse[0]).toMatchObject({ op: "replace", path: ["count"], value: 10 });
    });

    it("returns empty patches when forward patches are empty", () => {
        const base = { x: 1 };
        const [result, forward, inverse] = rebasePatches(base, []);

        expect(result).toEqual({ x: 1 });
        expect(forward).toEqual([]);
        expect(inverse).toEqual([]);
    });

    it("produces inverse patches that can undo the rebase", () => {
        const base = { name: "A", score: 100 };
        const [, originalForward] = createPatches({ name: "A", score: 0 }, (draft) => {
            draft.score = 50;
        });

        const [rebased, , inversePatches] = rebasePatches(base, originalForward);
        expect(rebased.score).toBe(50);

        const undone = applyPatches(rebased, inversePatches);
        expect(undone).toEqual(base);
    });
});

/**
 * Replays (`replayPatchEntries`, the settled-fold paths) apply each entry over
 * the base at hand. An entry created through `createPatch` carries its recipe
 * and re-runs it — a recipe written against the data it finds still lands on
 * the element it targeted after a shift. An entry without a recipe (built by
 * hand, e.g. a restored snapshot) falls back to its recorded forward patches.
 */
describe("replayPatchEntries", () => {
    it("re-runs the recipe on the new base and returns a refreshed copy of the entry", () => {
        const base = { items: [1, 2, 3] };
        const [patched, forward, inverse] = createPatches(base, (draft: typeof base) => {
            draft.items.splice(0, 1);
        });
        expect(patched.items).toEqual([2, 3]);

        const entry = {
            id: Symbol("patch"),
            forward,
            inverse,
            status: "pending" as const,
            recipe: (draft: typeof base) => {
                draft.items.splice(0, 1);
            },
        };

        // The recorded `remove [0]` would drop item 1 again; the recipe re-run
        // removes the head of the *new* base.
        const result = replayPatchEntries({ items: [10, 20] }, [entry]);
        expect(result).toMatchObject({
            ok: true,
            data: { items: [20] },
            patchState: { patches: [{ id: entry.id, status: "pending", recipe: entry.recipe }] },
        });

        // The refreshed inverse undoes the patch on the new base, the given entry keeps its own.
        const [replayed] = (result.ok && result.patchState?.patches) || [];
        expect(applyPatches({ items: [20] }, replayed.inverse)).toEqual({ items: [10, 20] });
        expect(entry.forward).toBe(forward);
        expect(entry.inverse).toBe(inverse);
    });

    it("a throwing recipe reports a consistency violation", () => {
        const entry = {
            id: Symbol("patch"),
            forward: [],
            inverse: [],
            status: "pending" as const,
            recipe: (draft: { items: number[] }) => {
                draft.items[5]!.toFixed();
            },
        };

        expect(replayPatchEntries({ items: [1] }, [entry])).toEqual({ ok: false });
    });

    it("an entry without a recipe still replays its recorded forward patches", () => {
        const [patched, forward, inverse] = createPatches({ count: 0 }, (draft: { count: number }) => {
            draft.count = 5;
        });
        expect(patched.count).toBe(5);

        const entry = { id: Symbol("patch"), forward, inverse, status: "pending" as const };
        const result = replayPatchEntries({ count: 10 }, [entry]);

        expect(result).toEqual({
            ok: true,
            data: { count: 5 },
            patchState: {
                originalData: { count: 10 },
                patches: [{ ...entry, inverse: [{ op: "replace", path: ["count"], value: 10 }] }],
                isConsistencyViolation: false,
            },
        });
    });
});
