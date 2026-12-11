import { describe, expect, it } from "vitest";

import { applyForwardPatches, createPatches } from "./Patcher";

describe("Patcher", () => {
    it("drafts Map and Set in query data without the app enabling Immer's MapSet plugin", () => {
        const base = { byId: new Map([["a", 1]]), tags: new Set(["x"]) };

        const [next, forward, inverse] = createPatches(base, (draft) => {
            draft.byId.set("b", 2);
            draft.tags.add("y");
        });

        expect([...next.byId]).toEqual([
            ["a", 1],
            ["b", 2],
        ]);
        expect([...next.tags]).toEqual(["x", "y"]);
        expect([...base.byId]).toEqual([["a", 1]]);

        const undone = applyForwardPatches(next, inverse);
        expect([...undone.byId]).toEqual([["a", 1]]);
        expect([...undone.tags]).toEqual(["x"]);

        const redone = applyForwardPatches(base, forward);
        expect([...redone.byId]).toEqual([...next.byId]);
    });
});
