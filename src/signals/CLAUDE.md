# signals

Reactive primitives, [docs](../../docs/signals/README.md).

## Map

- `base/core.ts` — the push-pull engine: a write marks dependents, a read brings a node up to date. Internal, not exported.
- `base/` — the rest of the engine: `ReceiverNode` — a node fed by an RxJS upstream; `LiveSourceNode` — a per-part source for keyed and proxy signals; `Batcher`, `SourceSignal`, `Devtools`, `SignalCycleError` — public.
- `signals/` — public primitives: `Signal` facade, `State`, `Computed`, `Effect`, `FromSignal`, `LocalState`, `LocalSignal`.
- `keyed/` — `unstable_KeyedSignal`.
- `proxy/` — `unstable_ProxySignal`.
- `react/` — `useSignal`.
- `__tests__/differential/` — differential tests against `@preact/signals-core`.
