# Main Instructions

## Project

`@fozy-labs/rx-toolkit` — a framework-agnostic reactive state-management library with first-class React support: signals, a query cache and forms.

- TypeScript-first, ESM-only; published to npm from `dist/`. Tooling: `typescript@5.9.2`, `pnpm@11.1.2`.
- Peer deps: `rxjs@^7.0.0`, `react@^19.0.0` (optional). Runtime dep: `immer@^10.1.3`.
- Schemas: any Standard Schema; `zod@4.1.11` is a devDependency for tests only, not shipped.
- Testing: `vitest`, `@vitest/coverage-v8` and `@vitest/ui` pinned together at `5.2.0-beta.3`, with `jsdom@^31.0.0` and `mootant@^0.4.0`.

## Commands

```bash
pnpm run lint:fix     # eslint src/ --fix
pnpm run check:all    # pnpm run (ts-check + test + lint)
pnpm run build        # rimraf dist && tsc && tsc-alias --resolve-full-paths
pnpm run demos        # pnpm --dir apps/demos run dev

pnpm vitest run [test-filter...]         # Run matching tests (default: all)
pnpm run test:mutation [source-path...]  # Mutate files or directories (default: src/)
pnpm run test:coverage [test-filter...]  # Run matching tests with coverage (default: all)
```

## Map

- `src/index.ts`, `src/react.ts` — public entries: framework-agnostic root and `./react`.
- `src/signals/` — reactive primitives. [Docs](docs/signals/README.md).
  - `base/core.ts` — the push-pull engine: a write marks dependents, a read brings a node up to date. Internal, not exported.
  - `base/` — the rest of the engine: `ReceiverNode` — a node fed by an RxJS upstream; `LiveSourceNode` — a per-part source for keyed and proxy signals; `Batcher`, `SourceSignal`, `Devtools`, `SignalCycleError` — public.
  - `signals/` — public primitives: `Signal` facade, `State`, `Computed`, `Effect`, `FromSignal`, `LocalState`, `LocalSignal`.
  - `keyed/` — `unstable_KeyedSignal`.
  - `proxy/` — `unstable_ProxySignal`.
  - `react/` — `useSignal`.
  - `__tests__/differential/` — differential tests against `@preact/signals-core`.
- `src/query/` — cache manager: Resource — cached reads keyed by args, Command — mutations. Entry point — `api/createApi.ts`. [Docs](docs/query/concepts/architecture.md).
  - `core/` — internals, not exported.
    - `resource/`, `command/` — Resource and Command with their Clutches — per-args instances.
    - `cache/` — `QueryCacheEntry`, `Retainer`.
    - `machine/` — state transitions behind the entry state.
    - `revalidator/` — focus / reconnect / interval revalidation.
    - `projection-resource/` — per-item projections over a batched request.
    - `patcher/` — optimistic updates via Immer patches, rebased on the server response.
    - `snapshotter/` — SSR snapshots and hydration.
    - `api/` — Api container, hook composition.
    - `errors/` — typed error classes.
  - `react/` — `ReactHooksPlugin`.
  - `types/` — public types; api plugins.
  - `lib/` — public helpers.
- `src/form/` — forms on signals and query; a field schema is any sync Standard Schema. [Docs](docs/form/README.md).
  - `FormSignal.ts` — `unstable_FormSignal`: definitions, `state()` creates an instance.
  - `formsPlugin.ts`, `react/` — `unstable_formsPlugin`, `unstable_formsReactPlugin`.
  - `core/definition/` — builders.
  - `core/nodes/` — field / group / list runtime, query nodes.
  - `core/runtime/`, `core/validation/`, `core/submit/` — actions and values, validation, submit.
- `src/common/` — shared utils, devtools, global default options, common helpers.
- `src/__tests__/` — integrations tests and shared tests utils.
- `apps/demos/` — demos app package.
- `.tmp/` — temporary files and scratches. Gitignored.
- `AGENTS.md` — this file.

## Code style

- Path alias: `@/*` → `src/*`.
- Each module has its own `index.ts` barrel.
- File naming: classes/types PascalCase (`Signal.ts`), factories/utilities camelCase (`createResource.ts`); type suffixes like `XDefinition`, `XInstance`.
- Code and code comments in **English**.
- No new rxjs in core.

## Testing

- Base tests live next to code (`MyModule.test.ts`).
- No useless tests.
- No deepest hidden logic implement (only public api).
- For generated inputs and action sequences, use [Vitest Seeded Tests](https://main.vitest.dev/guide/seeded-tests/) (`context.random`, `repeats`, `shrink: true`). Start each run with fresh state.
- Reproduce a failure with the `Replay` command Vitest prints. Keep the minimized example as a regression case when it exposes a bug.
- `pnpm run test:mutation` fixes the Vitest seed at `42` so the baseline and mutants see the same inputs. Use `pnpm vitest run <test-file> --seed 42` to reproduce them.

## Workflow

- Documentation in `docs/` in **Russian**.
- Conventional Commits, with adaptations: `chore(..)` for AI-environment setup.
- Load `git-rules` skill before any Git or GitHub operation.
- `docs/CHANGELOG.md` follows Keep a Changelog (links at the end of the file).
- When changing `src/`, consider updating the matching demos in `apps/demos/`.

## Documentation

The user maintains all project documentation, including the changelog, agent instructions and rules. Do not create, edit or delete documentation without an explicit command. When documentation is out of sync with the code, tell the user.

Code comments are exempt from this rule.
