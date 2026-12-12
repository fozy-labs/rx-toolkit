import { act, fireEvent, render, screen } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { outsideAct, sleep, withSlowSiblings } from "@/__tests__/helpers/concurrent-react";
import {
    COMMIT_TIMEOUT,
    createRenderStream,
    disableActEnvironment,
    expectNoMoreRenders,
} from "@/__tests__/helpers/render-stream";
import { createApi } from "@/query/api/createApi";
import { SKIP } from "@/query/constants";
import { reactHooksPlugin } from "@/query/react/ReactHooksPlugin";
import type { TResourceOptions } from "@/query/types";
import { useSuspenseResource } from "@/react";

import { flushMicrotasks } from "../../__tests__/helpers/async-helpers";

import { useSuspenseResources } from "./useSuspenseResources";

// ==================== Helpers ====================

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
}

function defer<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

const h = React.createElement;

type TUser = { id: number; name: string };
type TStats = { posts: number };

function controlled<TData>(
    api: ReturnType<typeof createApi>,
    retentionTime?: TResourceOptions<{ id: number }, TData>["retentionTime"],
) {
    const calls: { id: number; deferred: Deferred<TData> }[] = [];
    const resource = api.createResource<{ id: number }, TData>({
        queryFn: ({ id }) => {
            const deferred = defer<TData>();
            calls.push({ id, deferred });
            return deferred.promise;
        },
        retentionTime,
    });
    const last = (id: number) => [...calls].reverse().find((call) => call.id === id)!.deferred;
    return { resource, calls, last };
}

function setup() {
    const api = createApi({ plugins: [reactHooksPlugin()] });
    return { api, users: controlled<TUser>(api), stats: controlled<TStats>(api) };
}

/** Let the queries a suspended render starts in a microtask begin, settle, and re-render. */
async function flush(fn?: () => void): Promise<void> {
    await act(async () => {
        await flushMicrotasks();
        fn?.();
        await flushMicrotasks();
        await flushMicrotasks();
    });
}

class ErrorBoundary extends React.Component<
    { fallback: React.ReactNode | ((error: unknown) => React.ReactNode); children?: React.ReactNode },
    { error: unknown }
> {
    state: { error: unknown } = { error: null };

    static getDerivedStateFromError(error: unknown) {
        return { error };
    }

    render() {
        const { fallback, children } = this.props;
        const { error } = this.state;
        if (error == null) return children;
        return typeof fallback === "function" ? fallback(error) : fallback;
    }
}

function shell(
    children: React.ReactNode,
    fallback: React.ComponentProps<typeof ErrorBoundary>["fallback"] = h("span", { "data-testid": "boundary" }, "boom"),
) {
    return h(
        ErrorBoundary,
        { fallback },
        h(React.Suspense, { fallback: h("span", { "data-testid": "fallback" }, "loading") }, children),
    );
}

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

// ==================== Tests ====================

describe("useSuspenseResources", () => {
    it("starts every slot in the same suspended render, then renders all data", async () => {
        const { users, stats } = setup();
        function Card() {
            const { data } = useSuspenseResources({
                user: users.resource.bind({ id: 1 }),
                stats: stats.resource.bind({ id: 1 }),
            });
            return h("span", { "data-testid": "card" }, `${data.user.name}:${data.stats.posts}`);
        }

        render(shell(h(Card)));
        await flush();

        expect(screen.getByTestId("fallback")).toBeTruthy();
        expect(users.calls).toHaveLength(1);
        expect(stats.calls).toHaveLength(1);

        await flush(() => users.last(1).resolve({ id: 1, name: "Ada" }));
        expect(screen.getByTestId("fallback")).toBeTruthy();

        await flush(() => stats.last(1).resolve({ posts: 3 }));
        expect(screen.getByTestId("card").textContent).toBe("Ada:3");
    });

    it("unlike sequential useSuspenseResource calls, which waterfall", async () => {
        const { users, stats } = setup();
        function Card() {
            useSuspenseResource(users.resource, { id: 1 });
            useSuspenseResource(stats.resource, { id: 1 });
            return h("span", { "data-testid": "card" }, "ok");
        }

        render(shell(h(Card)));
        await flush();

        expect(users.calls).toHaveLength(1);
        expect(stats.calls).toHaveLength(0);
    });

    it("maps an array in order", async () => {
        const { users } = setup();
        function Rows() {
            const { data } = useSuspenseResources([1, 2].map((id) => users.resource.bind({ id })));
            return h("span", { "data-testid": "rows" }, data.map((user) => user.name).join(","));
        }

        render(shell(h(Rows)));
        await flush();
        expect(users.calls).toHaveLength(2);

        await flush(() => {
            users.last(2).resolve({ id: 2, name: "b" });
            users.last(1).resolve({ id: 1, name: "a" });
        });
        expect(screen.getByTestId("rows").textContent).toBe("a,b");
    });

    it("renders an empty input at once", () => {
        function Empty() {
            const state = useSuspenseResources([]);
            return h("span", { "data-testid": "empty" }, `${state.status}:${state.data.length}`);
        }

        render(shell(h(Empty)));

        expect(screen.getByTestId("empty").textContent).toBe("success:0");
    });

    it("throws the first failure in slot order to the Error Boundary, without waiting for the rest", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const { users, stats } = setup();
        const thrown: unknown[] = [];
        class Catch extends ErrorBoundary {
            static getDerivedStateFromError(error: unknown) {
                thrown.push(error);
                return { error };
            }
        }
        function Card() {
            useSuspenseResources({ user: users.resource.bind({ id: 1 }), stats: stats.resource.bind({ id: 1 }) });
            return h("span", { "data-testid": "card" }, "ok");
        }

        render(
            h(
                Catch,
                { fallback: h("span", { "data-testid": "boundary" }, "boom") },
                h(React.Suspense, { fallback: h("span", { "data-testid": "fallback" }, "loading") }, h(Card)),
            ),
        );
        await flush();

        const failure = new Error("stats down");
        await flush(() => stats.last(1).reject(failure));

        expect(screen.getByTestId("boundary")).toBeTruthy();
        expect(thrown[0]).toBe(failure);
    });

    it("does not re-query at zero retention during error recovery with a yielding fallback", async () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const api = createApi({ plugins: [reactHooksPlugin()] });
        const users = controlled<TUser>(api, 0);
        const stats = controlled<TStats>(api, 0);
        const failure = new Error("down");
        function Card() {
            useSuspenseResources({ user: users.resource.bind({ id: 1 }), stats: stats.resource.bind({ id: 1 }) });
            return null;
        }
        const actEnv = disableActEnvironment();
        try {
            const stream = createRenderStream({ snapshotDOM: true });
            const fallback = vi.fn((_error: unknown) =>
                withSlowSiblings(h("span", { "data-testid": "boundary" }, "boom"), 0),
            );
            await stream.render(shell(h(Card), fallback));
            const initial = await stream.takeRender({ timeout: COMMIT_TIMEOUT });
            expect(initial.withinDOM().queryByTestId("fallback")).not.toBeNull();
            await sleep(0);
            users.last(1).resolve({ id: 1, name: "Ada" });
            stats.last(1).reject(failure);

            const caught = await stream.takeRender({ timeout: COMMIT_TIMEOUT });
            expect(stats.calls).toHaveLength(1);
            expect(caught.withinDOM().queryByTestId("boundary")).not.toBeNull();
            expect(fallback.mock.calls.length).toBeGreaterThanOrEqual(2);
            for (const [error] of fallback.mock.calls) expect(error).toBe(failure);
            await expectNoMoreRenders(stream);
            expect(users.calls).toHaveLength(1);
            expect(stats.calls).toHaveLength(1);
        } finally {
            actEnv.cleanup();
        }
    });

    it.each(["retry", "invalidate"] as const)(
        "resets after %s of just the failed slot, outside render",
        async (action) => {
            vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
            vi.spyOn(console, "error").mockImplementation(() => {});
            const args = { id: 1 };
            const api = createApi({
                plugins: [reactHooksPlugin()],
                mapError: (error, ctx) => (ctx.source === "query" ? { cause: error, retry: ctx.retry } : null),
            });
            const userFn = vi.fn(async () => ({ id: 1, name: "Ada" }));
            const calls: Deferred<TStats>[] = [];
            const ranInRender: boolean[] = [];
            let rendering = false;
            const user = api.createResource<typeof args, TUser>({ queryFn: userFn });
            const stats = api.createResource<typeof args, TStats>({
                retentionTime: 0,
                queryFn: () => {
                    ranInRender.push(rendering);
                    const call = defer<TStats>();
                    calls.push(call);
                    return call.promise;
                },
            });
            function Card() {
                rendering = true;
                try {
                    const { data } = useSuspenseResources({ user: user.bind(args), stats: stats.bind(args) });
                    return h("span", { "data-testid": "card" }, `${data.user.name}:${data.stats.posts}`);
                } finally {
                    rendering = false;
                }
            }
            function App() {
                const [key, setKey] = React.useState(0);
                return h(
                    React.Fragment,
                    { key },
                    shell(h(Card), (error) =>
                        h(
                            "button",
                            {
                                onClick: () => {
                                    if (action === "retry") {
                                        (error as { retry: () => void }).retry();
                                        React.startTransition(() => setKey(key + 1));
                                    } else {
                                        stats.invalidate(args);
                                        setKey(key + 1);
                                    }
                                },
                            },
                            "Reset",
                        ),
                    ),
                );
            }
            render(h(App));
            await flush(() => calls[0].reject(new Error("down")));
            await vi.advanceTimersByTimeAsync(4999);
            const failedEntry = stats.getEntry(args);
            expect(failedEntry?.isMelting).toBe(true);

            if (action === "retry") {
                await outsideAct(async () => {
                    screen.getByRole("button", { name: "Reset" }).click();
                    vi.advanceTimersByTime(1);
                    await vi.waitFor(() => expect(screen.getByTestId("fallback")).toBeTruthy());
                });
            } else {
                await flush(() => fireEvent.click(screen.getByRole("button", { name: "Reset" })));
            }
            expect(screen.getByTestId("fallback")).toBeTruthy();
            expect(ranInRender).toEqual([false, false]);
            expect(stats.getEntry(args) === failedEntry).toBe(true);
            await flush(() => calls[1].resolve({ posts: 7 }));
            expect(screen.getByTestId("card").textContent).toBe("Ada:7");
            expect(userFn).toHaveBeenCalledTimes(1);
            expect(calls).toHaveLength(2);
        },
    );

    it("does not re-suspend on a background invalidation", async () => {
        const { users, stats } = setup();
        let invalidate!: () => void;
        function Card() {
            const state = useSuspenseResources({
                user: users.resource.bind({ id: 1 }),
                stats: stats.resource.bind({ id: 1 }),
            });
            invalidate = state.invalidate;
            return h("span", { "data-testid": "card" }, `${state.status}:${state.isInvalidating}`);
        }

        render(shell(h(Card)));
        await flush();
        await flush(() => {
            users.last(1).resolve({ id: 1, name: "Ada" });
            stats.last(1).resolve({ posts: 3 });
        });
        expect(screen.getByTestId("card").textContent).toBe("success:false");

        act(() => invalidate());

        expect(screen.queryByTestId("fallback")).toBeNull();
        expect(screen.getByTestId("card").textContent).toBe("pending:true");
    });

    it("throws a TypeError on a SKIP slot", () => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        const { users } = setup();
        function Card() {
            useSuspenseResources({ user: users.resource.bind({ id: 1 }), off: SKIP } as never);
            return null;
        }

        expect(() => render(h(Card))).toThrow(/slot "off" is SKIP/);
    });
});

// ==================== Retention across a suspension ====================

describe("useSuspenseResources — a short retentionTime", () => {
    // A slot that settles more than 5 s (a single clutch's settle keep) before
    // the slowest one: the aggregate wait must hold it until the whole set
    // settles, or the retried render finds it evicted and suspends again.
    it("keeps a fast slot until the slowest one settles: every slot is loaded once", { timeout: 15_000 }, async () => {
        const api = createApi({ plugins: [reactHooksPlugin()] });
        const fastFn = vi.fn(async ({ id }: { id: number }) => ({ id, name: `user-${id}` }));
        const slowFn = vi.fn(async () => {
            await sleep(5_500);
            return { posts: 1 };
        });
        const fast = api.createResource<{ id: number }, TUser>({ queryFn: fastFn, retentionTime: 0 });
        const slow = api.createResource<{ id: number }, TStats>({ queryFn: slowFn, retentionTime: 0 });
        function Card() {
            const { data } = useSuspenseResources({ user: fast.bind({ id: 1 }), stats: slow.bind({ id: 1 }) });
            return h("span", { "data-testid": "card" }, `${data.user.name}:${data.stats.posts}`);
        }

        await outsideAct(async () => {
            render(shell(h(Card)));
            await sleep(6_300);
        });

        expect(screen.getByTestId("card").textContent).toBe("user-1:1");
        expect(fastFn).toHaveBeenCalledTimes(1);
        expect(slowFn).toHaveBeenCalledTimes(1);
    });

    for (const retentionTime of [0, 50]) {
        it(`retentionTime ${retentionTime}: the data the suspension waited for renders, loaded once`, async () => {
            const api = createApi({ plugins: [reactHooksPlugin()] });
            const queryFn = vi.fn(async ({ id }: { id: number }) => {
                await sleep(5 * id);
                return { id, name: `user-${id}` };
            });
            const resource = api.createResource<{ id: number }, TUser>({ queryFn, retentionTime });
            function Rows() {
                const { data } = useSuspenseResources([1, 4].map((id) => resource.bind({ id })));
                return h("span", { "data-testid": "rows" }, data.map((user) => user.name).join(","));
            }

            await outsideAct(async () => {
                render(shell(h(Rows)));
                await sleep(800);
            });

            expect(screen.getByTestId("rows").textContent).toBe("user-1,user-4");
            expect(queryFn).toHaveBeenCalledTimes(2);
        });
    }
});
