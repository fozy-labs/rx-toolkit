import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { Activity, Component, Fragment, StrictMode, Suspense, createElement, createRef, startTransition, useState } from "react";
import type { ChangeEvent, ReactNode } from "react";
import { flushSync } from "react-dom";
import { concat, defer, map, of, timer } from "rxjs";

import { Batcher } from "@/signals/base/Batcher";
import { Signal } from "@/signals/signals/Signal";
import type { ReadonlySignal, StateSignal } from "@/signals/types";

import { flushMicrotasks } from "../../__tests__/helpers/async-helpers";

import { useSignal } from "./useSignal";

describe("useSignal", () => {
    it("returns current signal value on first render", () => {
        const signal = Signal.state(42);
        const { result } = renderHook(() => useSignal(signal));

        expect(result.current).toBe(42);
    });

    it("updates component when signal.set() is called", async () => {
        const signal = Signal.state(0);
        const { result } = renderHook(() => useSignal(signal));

        expect(result.current).toBe(0);

        await act(async () => {
            signal.set(10);
            await flushMicrotasks();
        });

        expect(result.current).toBe(10);
    });

    it("returns updated value after multiple sets", async () => {
        const signal = Signal.state("a");
        const { result } = renderHook(() => useSignal(signal));

        expect(result.current).toBe("a");

        await act(async () => {
            signal.set("b");
            await flushMicrotasks();
        });

        expect(result.current).toBe("b");

        await act(async () => {
            signal.set("c");
            await flushMicrotasks();
        });

        expect(result.current).toBe("c");
    });

    it("unsubscribes on unmount", () => {
        const source = Signal.state(1);
        const computeFn = vi.fn(() => source() * 10);
        const signal = Signal.compute(computeFn);
        const { result, unmount } = renderHook(() => useSignal(signal));
        expect(result.current).toBe(10);

        // Observed: a write recomputes the signal right away
        act(() => source.set(2));
        expect(result.current).toBe(20);

        unmount();
        computeFn.mockClear();

        // Unobserved: a write leaves a lazy computed alone
        source.set(3);
        expect(computeFn).not.toHaveBeenCalled();
    });

    describe("several components reading one signal", () => {
        it("reads the signal once per write, however many components show it", () => {
            const source = Signal.state(0);
            const read = vi.fn(() => source());
            const signal: ReadonlySignal<number> = Object.assign(read, {
                obs: source.obs,
                get: read,
                peek: () => source.peek(),
            });
            function Display() {
                return createElement("i", null, useSignal(signal));
            }
            const { container } = render(
                createElement(Fragment, null, createElement(Display), createElement(Display), createElement(Display)),
            );
            read.mockClear();

            act(() => source.set(1));

            expect(container.textContent).toBe("111");
            expect(read).toHaveBeenCalledTimes(1);
        });

        it("keeps the signal observed until the last of them unmounts, and observes it again after a remount", () => {
            const source = Signal.state(1);
            const computeFn = vi.fn(() => source() * 10);
            const signal = Signal.compute(computeFn);
            const first = renderHook(() => useSignal(signal));
            const second = renderHook(() => useSignal(signal));

            first.unmount();
            act(() => source.set(2));
            expect(second.result.current).toBe(20);

            second.unmount();
            computeFn.mockClear();
            source.set(3);
            expect(computeFn).not.toHaveBeenCalled();

            const third = renderHook(() => useSignal(signal));
            expect(third.result.current).toBe(30);
            act(() => source.set(4));
            expect(third.result.current).toBe(40);
        });
    });

    it("resubscribes when signal reference changes", async () => {
        const signal1 = Signal.state(100);
        const signal2 = Signal.state(200);

        let currentSignal = signal1;
        const { result, rerender } = renderHook(() => useSignal(currentSignal));

        expect(result.current).toBe(100);

        // Switch to signal2
        currentSignal = signal2;
        rerender();

        expect(result.current).toBe(200);

        // Updates from signal2 should be reflected
        await act(async () => {
            signal2.set(300);
            await flushMicrotasks();
        });

        expect(result.current).toBe(300);

        // Updates from signal1 should NOT be reflected
        await act(async () => {
            signal1.set(999);
            await flushMicrotasks();
        });

        expect(result.current).toBe(300);
    });

    it("keeps the caret of a controlled input in place while typing", () => {
        const signal = Signal.state("abc");

        function Input() {
            const value = useSignal(signal);
            return createElement("input", {
                "data-testid": "input",
                value,
                onChange: (e: ChangeEvent<HTMLInputElement>) => signal.set(e.target.value),
            });
        }

        render(createElement(Input, null));
        const input = screen.getByTestId("input") as HTMLInputElement;

        // Typing "X" after "a": the browser has already put the new value and the caret into the DOM
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setValue.call(input, "aXbc");
        input.setSelectionRange(2, 2);
        act(() => {
            fireEvent.input(input);
        });

        expect(input.value).toBe("aXbc");
        expect(input.selectionStart).toBe(2);
    });

    describe("re-render batching (regression guard)", () => {
        function renderCountingDisplay(signal: StateSignal<number>) {
            const renders = { count: 0 };

            function Display() {
                renders.count++;
                const v = useSignal(signal);
                return createElement("div", { "data-testid": "value" }, String(v));
            }

            return { renders, Display };
        }

        it("mounts with a single render (subscribing must not re-render)", async () => {
            const signal = Signal.state(0);
            const { renders, Display } = renderCountingDisplay(signal);

            render(createElement(Display, null));
            await act(async () => {
                await flushMicrotasks();
            });

            expect(screen.getByTestId("value").textContent).toBe("0");
            expect(renders.count).toBe(1);
        });

        it("batches multiple synchronous sets into a single re-render with the last value", async () => {
            const signal = Signal.state(0);
            const { renders, Display } = renderCountingDisplay(signal);

            render(createElement(Display, null));
            const mountRenders = renders.count;

            await act(async () => {
                signal.set(1);
                signal.set(2);
                signal.set(3);
                await flushMicrotasks();
            });

            expect(screen.getByTestId("value").textContent).toBe("3");
            expect(renders.count - mountRenders).toBe(1);
        });

        it("does not re-render when the value returns to the original within one batch (a→b→a)", async () => {
            const signal = Signal.state(0);
            const { renders, Display } = renderCountingDisplay(signal);

            render(createElement(Display, null));
            const mountRenders = renders.count;

            await act(async () => {
                Batcher.run(() => {
                    signal.set(1);
                    signal.set(0);
                });
                await flushMicrotasks();
            });

            expect(screen.getByTestId("value").textContent).toBe("0");
            expect(renders.count - mountRenders).toBe(0);
        });

        it("shows the fresh value in a sync render right after set() without an extra re-render afterwards", async () => {
            const signal = Signal.state(0);
            const { renders, Display } = renderCountingDisplay(signal);

            let bumpTick: () => void;
            function Parent() {
                const [, setTick] = useState(0);
                bumpTick = () => setTick((t) => t + 1);
                return createElement(Display, null);
            }

            render(createElement(Parent, null));
            const mountRenders = renders.count;

            act(() => {
                signal.set(1);
                // A committed sync render reads the snapshot before the
                // subscription notification is processed.
                flushSync(() => bumpTick());
                expect(screen.getByTestId("value").textContent).toBe("1");
            });

            await act(async () => {
                await flushMicrotasks();
            });

            expect(screen.getByTestId("value").textContent).toBe("1");
            // The sync render already committed the fresh value — the
            // notification must not cause a second re-render.
            expect(renders.count - mountRenders).toBe(1);
        });

        it("keeps two components subscribed to the same signal consistent", async () => {
            const signal = Signal.state(0);

            function Display({ id }: { id: string }) {
                const v = useSignal(signal);
                return createElement("div", { "data-testid": id }, String(v));
            }

            render(
                createElement(
                    Fragment,
                    null,
                    createElement(Display, { id: "a" }),
                    createElement(Display, { id: "b" }),
                ),
            );

            await act(async () => {
                signal.set(7);
                await flushMicrotasks();
            });

            expect(screen.getByTestId("a").textContent).toBe("7");
            expect(screen.getByTestId("b").textContent).toBe("7");
        });
    });

    it("shows a value written while hidden by <Activity>", () => {
        const signal = Signal.state(0);
        let rerenderDisplay: () => void;

        function Display() {
            const [, setTick] = useState(0);
            rerenderDisplay = () => setTick((t) => t + 1);
            return createElement("div", { "data-testid": "value" }, String(useSignal(signal)));
        }

        // The same element every time: showing it again subscribes without a render.
        const display = createElement(Display);
        const app = (mode: "visible" | "hidden") => createElement(Activity, { mode }, display);
        const view = render(app("visible"));
        // After an update React does not check the snapshot on a new subscription by itself.
        act(() => rerenderDisplay());

        view.rerender(app("hidden"));
        act(() => signal.set(5));
        view.rerender(app("visible"));

        expect(screen.getByTestId("value").textContent).toBe("5");
    });

    describe("getSnapshot contract: update delivery must survive snapshot reads", () => {
        // useSyncExternalStore relies on `subscribe` invoking its callback
        // whenever the store changes. React is allowed to call `getSnapshot`
        // at any moment — including from renders it later discards (an
        // interrupted transition, a suspended render). If such a read
        // swallows the pending notification, React never learns about the
        // change and the committed UI stays stale forever.

        it("does not lose an update read only by a discarded render (suspended transition)", async () => {
            const signal = Signal.state(0);
            let emitted = false;

            // The emission happens during the render phase of the transition:
            // it models a store changing while React renders a tree it will
            // throw away. A reference implementation of this hook — plain
            // useSyncExternalStore(subscribe, () => signal.peek()) — delivers
            // "1" to the committed UI in this exact scenario.
            function EmitOnce({ when }: { when: boolean }) {
                if (when && !emitted) {
                    emitted = true;
                    signal.set(1);
                }
                return null;
            }

            function Display() {
                const v = useSignal(signal);
                return createElement("div", { "data-testid": "value" }, String(v));
            }

            function Gate({ suspend }: { suspend: boolean }) {
                if (suspend) throw new Promise(() => {});
                return null;
            }

            let startSuspend: () => void;
            function App() {
                const [n, setN] = useState(0);
                startSuspend = () => setN(1);
                return createElement(
                    Suspense,
                    { fallback: createElement("div", null, "FALLBACK") },
                    createElement(EmitOnce, { when: n === 1 }),
                    createElement(Display, null),
                    createElement(Gate, { suspend: n === 1 }),
                );
            }

            // Delivering the update from inside the render phase triggers a
            // React warning about updating a component during render; it is
            // expected noise for this scenario, not the subject of the test.
            const originalConsoleError = console.error;
            const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
                const isRenderPhaseUpdateWarning =
                    typeof args[0] === "string" && args[0].includes("Cannot update a component");
                if (!isRenderPhaseUpdateWarning) {
                    originalConsoleError(...args);
                }
            });

            try {
                render(createElement(App, null));
                expect(screen.getByTestId("value").textContent).toBe("0");

                await act(async () => {
                    startTransition(() => startSuspend());
                    await flushMicrotasks();
                });
                await flushMicrotasks();

                // The transition is suspended forever, so the previously
                // committed UI stays on screen. The signal update must still
                // reach it — silently keeping "0" while the signal holds 1
                // is a lost update.
                expect(signal.peek()).toBe(1);
                expect(screen.getByTestId("value").textContent).toBe("1");
            } finally {
                consoleErrorSpy.mockRestore();
            }
        });
    });

    describe("error state", () => {
        type BoundaryState = { error: unknown };

        class Boundary extends Component<{ children?: ReactNode }, BoundaryState> {
            state: BoundaryState = { error: null };

            static getDerivedStateFromError(error: unknown): BoundaryState {
                return { error };
            }

            reset() {
                this.setState({ error: null });
            }

            render() {
                if (this.state.error) {
                    return createElement("div", { "data-testid": "error" }, (this.state.error as Error).message);
                }
                return this.props.children;
            }
        }

        function setup(strict = false) {
            const source = Signal.state(1);
            const c = Signal.compute(() => {
                if (source() < 0) throw new Error("negative");
                return source() * 10;
            });

            function Display() {
                const v = useSignal(c);
                return createElement("div", { "data-testid": "value" }, String(v));
            }

            const boundary = createRef<Boundary>();
            const tree = createElement(Boundary, { ref: boundary }, createElement(Display, null));
            render(strict ? createElement(StrictMode, null, tree) : tree);

            return { source, boundary };
        }

        let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

        beforeEach(() => {
            // React reports errors caught by a boundary through console.error
            consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        });

        afterEach(() => {
            consoleErrorSpy.mockRestore();
        });

        it("throws into the nearest ErrorBoundary and works again after the boundary resets", async () => {
            const { source, boundary } = setup();
            expect(screen.getByTestId("value").textContent).toBe("10");

            await act(async () => {
                source.set(-1);
                await flushMicrotasks();
            });
            expect(screen.getByTestId("error").textContent).toBe("negative");

            await act(async () => {
                source.set(2);
                boundary.current!.reset();
                await flushMicrotasks();
            });
            expect(screen.getByTestId("value").textContent).toBe("20");

            await act(async () => {
                source.set(3);
                await flushMicrotasks();
            });
            expect(screen.getByTestId("value").textContent).toBe("30");
        });

        it.each([false, true])(
            "keeps updating when the signal recovers before React renders (StrictMode: %s)",
            async (strict) => {
                const { source } = setup(strict);

                await act(async () => {
                    source.set(-1);
                    source.set(2);
                    await flushMicrotasks();
                });
                expect(screen.getByTestId("value").textContent).toBe("20");

                await act(async () => {
                    source.set(3);
                    await flushMicrotasks();
                });
                expect(screen.getByTestId("value").textContent).toBe("30");
            },
        );

        it("keeps updating when the signal fails and recovers to the same value before React renders", async () => {
            const { source } = setup();

            await act(async () => {
                source.set(-1);
                source.set(1);
                await flushMicrotasks();
            });
            expect(screen.getByTestId("value").textContent).toBe("10");

            await act(async () => {
                source.set(3);
                await flushMicrotasks();
            });
            expect(screen.getByTestId("value").textContent).toBe("30");
        });
    });

    describe("over Signal.from", () => {
        class Boundary extends Component<{ children?: ReactNode }, { error: unknown }> {
            state = { error: null as unknown };
            static getDerivedStateFromError(error: unknown) {
                return { error };
            }
            render() {
                if (this.state.error) {
                    return createElement("div", { "data-testid": "error" }, (this.state.error as Error).message);
                }
                return this.props.children;
            }
        }

        describe("an async source error", () => {
            let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
            beforeEach(() => {
                vi.useFakeTimers();
                consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
            });
            afterEach(() => {
                consoleErrorSpy.mockRestore();
                vi.useRealTimers();
            });

            // A request-like source: every subscription is a new request that fails after 10 ms.
            function failingRequest() {
                let requests = 0;
                const source = defer(() => {
                    requests++;
                    return timer(10).pipe(
                        map((): string => {
                            throw new Error("500 Internal Server Error");
                        }),
                    );
                });
                return { source, requests: () => requests };
            }

            it("with a default: shows the error in the ErrorBoundary and does not re-request in a loop", async () => {
                const { source, requests } = failingRequest();
                const user$ = Signal.from(source, { default: "loading" });
                function Display() {
                    return createElement("div", { "data-testid": "value" }, useSignal(user$));
                }
                render(createElement(Boundary, null, createElement(Display)));
                expect(requests()).toBe(1);

                await act(async () => {
                    await vi.advanceTimersByTimeAsync(100);
                });

                expect(requests(), "requests made in 100 ms").toBeLessThanOrEqual(2);
                expect(screen.queryByTestId("error")?.textContent ?? null).toBe("500 Internal Server Error");
            });

            it("without a default: the ErrorBoundary gets the source error, not 'No value emitted'", async () => {
                // A live feed: the first subscription emits, then fails after 10 ms;
                // a new subscription is a new request that fails the same way.
                let requests = 0;
                const fail = () =>
                    timer(10).pipe(
                        map((): string => {
                            throw new Error("connection lost");
                        }),
                    );
                const feed$ = Signal.from(defer(() => (requests++ === 0 ? concat(of("ok"), fail()) : fail())));
                function Display() {
                    return createElement("div", { "data-testid": "value" }, useSignal(feed$));
                }
                render(createElement(Boundary, null, createElement(Display)));
                expect(screen.getByTestId("value").textContent).toBe("ok");

                await act(async () => {
                    await vi.advanceTimersByTimeAsync(10);
                });

                expect(screen.queryByTestId("error")?.textContent ?? null).toBe("connection lost");
            });
        });

        it("shows the new signal's value when the signal$ prop changes", () => {
            const a = Signal.from(of("a"));
            const b = Signal.from(of("b"));
            function Display({ s }: { s: typeof a }) {
                return createElement("div", { "data-testid": "value" }, useSignal(s));
            }
            const view = render(createElement(Display, { s: a }));
            expect(screen.getByTestId("value").textContent).toBe("a");

            view.rerender(createElement(Display, { s: b }));
            expect(screen.getByTestId("value").textContent).toBe("b");
        });
    });
});
