import { act, render, renderHook } from "@testing-library/react";
import { StrictMode, Suspense, createElement, startTransition, use, useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { useConstant } from "./useConstant";

describe("useConstant", () => {
    it("creates the value once without deps", () => {
        const create = vi.fn(() => ({}));
        const { result, rerender } = renderHook(() => useConstant(create));
        const first = result.current;

        rerender();

        expect(result.current).toBe(first);
        expect(create).toHaveBeenCalledTimes(1);
    });

    it("keeps an undefined value without creating it again", () => {
        const create = vi.fn(() => undefined);
        const { rerender } = renderHook(() => useConstant(create));

        rerender();

        expect(create).toHaveBeenCalledTimes(1);
    });

    it("recreates the value only when deps change, in the same render", () => {
        const rendered: Array<[dep: string, value: string]> = [];
        const create = vi.fn((dep: string) => ({ dep }));
        const { result, rerender } = renderHook(
            ({ dep }) => {
                const value = useConstant(() => create(dep), [dep]);
                rendered.push([dep, value.dep]);
                return value;
            },
            { initialProps: { dep: "a" } },
        );
        const first = result.current;

        rerender({ dep: "a" });
        expect(result.current).toBe(first);

        rerender({ dep: "b" });
        expect(result.current).toEqual({ dep: "b" });
        expect(create).toHaveBeenCalledTimes(2);
        expect(rendered.every(([dep, value]) => dep === value)).toBe(true);
    });

    // `useForm` relies on it: a second instance would take over the devtools keys of the live one.
    it("StrictMode: creates one value per mount and per deps change", () => {
        const create = vi.fn(() => ({}));
        const { rerender } = renderHook(({ dep }) => useConstant(create, [dep]), {
            initialProps: { dep: "a" },
            wrapper: StrictMode,
        });
        expect(create).toHaveBeenCalledTimes(1);

        rerender({ dep: "b" });
        expect(create).toHaveBeenCalledTimes(2);
    });

    it("keeps the committed value when a render with new deps is discarded", async () => {
        const never = new Promise<void>(() => {});
        const attempted: string[] = [];
        let value: object | undefined;
        let setDep!: (dep: string) => void;
        let forceRender!: (n: number) => void;

        function Probe() {
            const [dep, updateDep] = useState("a");
            const [, updateCount] = useState(0);
            setDep = updateDep;
            forceRender = updateCount;
            const current = useConstant(() => ({ dep }), [dep]);
            attempted.push(dep);
            if (dep === "b") use(never);
            value = current;
            return null;
        }

        render(createElement(Suspense, { fallback: null }, createElement(Probe)));
        const committed = value;

        // The transition suspends, so its render with "b" never commits.
        await act(async () => startTransition(() => setDep("b")));
        expect(attempted).toContain("b");

        await act(async () => forceRender(1));
        expect(value).toBe(committed);
    });
});
