import { afterEach, describe, expect, it } from "vitest";

import { flushMicrotasks } from "@/__tests__/helpers/async-helpers";
import type { DevtoolsLike } from "@/common/devtools";
import { SharedOptions } from "@/common/options/SharedOptions";
import { type IQueryCacheEntryOptions, QueryCacheEntry } from "@/query/core/cache";
import Resource from "@/query/core/resource/Resource";
import { stableStringify } from "@/query/lib/stableStringify";
import { toKeyed } from "@/query/lib/toKeyed";
import type { IResourceConfig } from "@/query/types";

// ==================== Helpers ====================

type TPush = { key: string; value: unknown; actionName: string | undefined };

/** Installs a recording devtools driver and exposes the captured traffic. */
function installDevtools() {
    const created: Array<{ key: string; initState: unknown }> = [];
    const pushes: TPush[] = [];

    const devtools: DevtoolsLike = {
        state<T>(key: string, initState: T) {
            created.push({ key, initState });

            return (value: T, actionName?: string) => {
                pushes.push({ key, value, actionName });
            };
        },
    };

    SharedOptions.DEVTOOLS = devtools;

    return {
        created,
        pushes,
        /** Action names in push order. */
        actions: () => pushes.map((push) => push.actionName),
    };
}

function createResource<TArgs, TData>(
    overrides: Partial<IResourceConfig<TArgs, TData>> & {
        queryFn: IResourceConfig<TArgs, TData>["queryFn"];
    },
) {
    return new Resource<TArgs, TData>({
        retentionTime: false,
        serializeArgs: stableStringify as (args: TArgs) => string,
        ...overrides,
    });
}

function createEntry<TArgs, TData>(
    overrides: Partial<IQueryCacheEntryOptions<TArgs, TData>> & {
        queryFn: IQueryCacheEntryOptions<TArgs, TData>["queryFn"];
        keyedArgs: IQueryCacheEntryOptions<TArgs, TData>["keyedArgs"];
    },
) {
    const entry = new QueryCacheEntry<TArgs, TData>({
        retentionTime: false,
        devtoolsKeyPrefix: "user",
        ...overrides,
    });
    entry.start();
    return entry;
}

afterEach(() => {
    SharedOptions.reset();
});

// ==================== Action names ====================

describe("query devtools — action names", () => {
    it.each([false, true])("only sends the public run view to devtools (transform: %s)", (transform) => {
        const devtools = installDevtools();
        const values: unknown[] = [];
        const entry = createEntry({
            keyedArgs: toKeyed(1),
            queryFn: () => new Promise<number>(() => {}),
            beforeDevtoolsPush: transform ? (state, push, action) => {
                values.push(state);
                push(state, action);
            } : undefined,
        });
        if (transform) expect(values.at(-1)).toBe(entry.peek());
        expect(devtools.created).toHaveLength(1);
        expect(devtools.pushes).toHaveLength(1);
        expect(devtools.pushes[0].value).toBe(entry.peek());
        expect(entry.peek().inFlight).toStrictEqual({ signal: expect.any(AbortSignal), isStream: false });
        entry.complete();
    });

    it('labels a settled query as "success"', async () => {
        const devtools = installDevtools();
        const resource = createResource<number, string>({
            key: "user",
            queryFn: async () => "data",
        });

        resource.getEntry(1, true);
        await flushMicrotasks();

        expect(devtools.created.map((entry) => entry.key)).toEqual(["user:1"]);
        expect(devtools.actions()).toEqual(["success"]);
    });

    it('labels a failed query as "error"', async () => {
        const devtools = installDevtools();
        const resource = createResource<number, string>({
            key: "user",
            queryFn: async () => {
                throw new Error("boom");
            },
        });

        resource.getEntry(1, true);
        await flushMicrotasks();

        expect(devtools.actions()).toEqual(["error"]);
    });

    it('labels retry as "retry" and its outcome as "success"', async () => {
        const devtools = installDevtools();
        let attempt = 0;
        const resource = createResource<number, string>({
            key: "user",
            queryFn: async () => {
                attempt += 1;
                if (attempt === 1) throw new Error("boom");
                return "data";
            },
        });

        resource.getEntry(1, true);
        await flushMicrotasks();

        resource.getEntry(1, true).retry();
        await flushMicrotasks();

        expect(devtools.actions()).toEqual(["error", "retry", "success"]);
    });

    it('labels invalidate as "invalidate" and the invalidated result as "rebase"', async () => {
        const devtools = installDevtools();
        let attempt = 0;
        const resource = createResource<number, string>({
            key: "user",
            queryFn: async () => {
                attempt += 1;
                return `data-${attempt}`;
            },
        });

        // Held: an active entry re-runs at once on invalidate.
        resource.getEntry(1, true).hold();
        await flushMicrotasks();

        resource.invalidate(1);
        await flushMicrotasks();

        expect(devtools.actions()).toEqual(["success", "invalidate", "rebase"]);
    });

    it('labels optimistic patches as "patch" and their settle as "patch-settled"', async () => {
        const devtools = installDevtools();
        const resource = createResource<number, { count: number }>({
            key: "user",
            queryFn: async () => ({ count: 1 }),
        });

        resource.getEntry(1, true);
        await flushMicrotasks();

        const handle = resource.getEntry(1, true).createPatch((data) => {
            data.count = 2;
        });
        handle!.commit();

        expect(devtools.actions()).toEqual(["success", "patch", "patch-settled"]);
    });

    it('labels a failed background invalidation as "invalidate-error", not "error"', async () => {
        const devtools = installDevtools();
        let attempt = 0;
        const resource = createResource<number, string>({
            key: "user",
            queryFn: async () => {
                attempt += 1;
                if (attempt === 2) throw new Error("boom");
                return "data";
            },
        });

        resource.getEntry(1, true).hold();
        await flushMicrotasks();

        resource.invalidate(1);
        await flushMicrotasks();

        expect(devtools.actions()).toEqual(["success", "invalidate", "invalidate-error"]);
    });

    it('labels a deferred revalidation as "revalidate" when the marked entry is first held', async () => {
        const devtools = installDevtools();
        let attempt = 0;
        const resource = createResource<number, string>({
            key: "user",
            queryFn: async () => {
                attempt += 1;
                return `data-${attempt}`;
            },
        });

        resource.getEntry(1, true);
        await flushMicrotasks();

        // Nobody holds the entry: the invalidation is only recorded.
        resource.invalidate(1);
        expect(devtools.actions()).toEqual(["success"]);

        resource.getEntry(1, true).hold();
        await flushMicrotasks();

        expect(devtools.actions()).toEqual(["success", "revalidate", "rebase"]);
    });

    it('labels an aborted patch as "patch-settled" too', async () => {
        const devtools = installDevtools();
        const resource = createResource<number, { count: number }>({
            key: "user",
            queryFn: async () => ({ count: 1 }),
        });

        resource.getEntry(1, true);
        await flushMicrotasks();

        const handle = resource.getEntry(1, true).createPatch((data) => {
            data.count = 2;
        });
        handle!.abort();

        expect(devtools.actions()).toEqual(["success", "patch", "patch-settled"]);
    });

    it('labels a cold-load hit as "cold-load"', async () => {
        const devtools = installDevtools();
        const entry = new QueryCacheEntry<number, string>(
            {
                keyedArgs: toKeyed(1),
                queryFn: async () => "from-query",
                devtoolsKeyPrefix: "user",
                retentionTime: false,
            },
            { coldLoad: async () => ({ data: "from-cold-load" }) },
        );

        await expect(entry.whenLoaded()).resolves.toBe("from-cold-load");
        expect(devtools.actions()).toEqual(["cold-load"]);
    });

    it("sends $COMPLETED without an action name when the entry is removed", async () => {
        const devtools = installDevtools();
        const resource = createResource<number, string>({
            key: "user",
            queryFn: async () => "data",
        });

        resource.getEntry(1, true);
        await flushMicrotasks();

        resource.getEntry(1, true).complete();

        expect(devtools.pushes.at(-1)).toEqual({
            key: "user:1",
            value: "$COMPLETED",
            actionName: undefined,
        });
    });
});

// ==================== beforeDevtoolsPush ====================

describe("query devtools — beforeDevtoolsPush", () => {
    it("receives the action name and can forward it", async () => {
        const devtools = installDevtools();
        const entry = createEntry<number, string>({
            queryFn: async () => "data",
            keyedArgs: toKeyed(1),
            beforeDevtoolsPush: (state, push, actionName) => {
                push(state, actionName === undefined ? undefined : `wrapped:${actionName}`);
            },
        });

        await flushMicrotasks();

        expect(devtools.actions()).toEqual(["wrapped:success"]);

        entry.complete();
    });

    it("can drop a push, keeping the entry out of the tree until it passes", async () => {
        const devtools = installDevtools();
        const entry = createEntry<number, string>({
            queryFn: async () => "data",
            keyedArgs: toKeyed(1),
            beforeDevtoolsPush: (state, push) => {
                if (state.status !== "pending") push(state);
            },
        });

        expect(devtools.created).toEqual([]);

        await flushMicrotasks();

        expect(devtools.created.map((created) => created.key)).toEqual(["user:1"]);
        expect(devtools.pushes).toEqual([]);

        entry.complete();
    });

    it("is taken from the resource config by every entry of the resource", async () => {
        const devtools = installDevtools();
        const resource = createResource<number, string>({
            key: "user",
            queryFn: async (id) => `data-${id}`,
            beforeDevtoolsPush: (state, push, actionName) => {
                push(state, actionName === undefined ? undefined : `resource:${actionName}`);
            },
        });

        resource.getEntry(1, true);
        resource.getEntry(2, true);
        await flushMicrotasks();

        // Independent of the action labels themselves: every labelled push of
        // both entries went through the resource's interceptor.
        const labelled = devtools.pushes.filter((push) => push.actionName !== undefined);
        expect(labelled.map((push) => push.key)).toEqual(["user:1", "user:2"]);
        expect(labelled.every((push) => push.actionName!.startsWith("resource:"))).toBe(true);
    });
});
