# query

Cache manager: Resource — cached reads keyed by args, Command — mutations. [Docs](../../docs/query/concepts/architecture.md).

## Map

- `api/createApi.ts` — entry point.
- `core/` — internals, not exported.
  - `resource/`, `command/` — Resource and Command with their Clutches — per-args instances.
  - `cache/` — `QueryCacheEntry`, `Retainer`.
  - `machine/` — state transitions behind the entry state.
  - `revalidator/` — focus / reconnect / interval revalidation.
  - `projection-resource/` — per-item projections over a batched request.
  - `patcher/` — optimistic updates via Immer patches, rebased on the server response.
  - `snapshotter/` — SSR snapshots and hydration.
  - `syncer/` — cross-tab sync.
  - `api/` — Api container, hook composition.
  - `errors/` — typed error classes.
- `react/` — `ReactHooksPlugin`.
- `types/` — public types; api plugins .
- `lib/` — public helpers.
