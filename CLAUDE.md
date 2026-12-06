# CLAUDE.md

## Project

`@fozy-labs/rx-toolkit` — a framework-agnostic (with react first class support) reactive state-management library: signals, a query cache, statecharts and forms.

- TypeScript-first, ESM-only; published to npm from `dist/`.
- Peer deps: `rxjs`, `react`. Runtime dep: `immer`.
- Schemas: any Standard Schema; `zod` and `xstate` are devDependencies for tests only, not shipped.
- Vitest with `jsdom`.

## Commands

```bash
pnpm vitest run src/signals/signals/State.test.ts   # single test file
pnpm run lint:fix                # ESLint over src/
pnpm run format                  # Prettier over src/
pnpm run check:all               # pnpm run (ts-check + test + lint + format:check)
pnpm run build                   # rimraf dist && tsc && tsc-alias --resolve-full-paths
pnpm run demos                   # demos vite server
```

## Map

- `src/index.ts`, `src/react.ts` — public entries: framework-agnostic root and `./react`.
- `src/signals/` — reactive primitives.
- `src/query/` — cache manager.
- `src/statechart/` — statecharts on signals.
- `src/form/` — forms on signals and query.
- `src/common/` — shared utils, devtools, global default options, common helpers.
- `src/__tests__/` — integrations tests and shared tests utils.
- `apps/demos/` — demos app package.
- `.tmp/` — temporary files and scratches. Gitignored.

## Code style

- Path alias: `@/*` → `src/*`.
- Each module has its own `index.ts` barrel.
- File naming: classes/types PascalCase (`Signal.ts`), factories/utilities camelCase (`createResource.ts`); type suffixes like `XDefinition`, `XInstance`.
- Base tests live next to code (`MyModule.test.ts`).
- Code and code comments in **English**.

## Workflow

- Documentation in `docs/` in **Russian**.
- Conventional Commits, with adaptations: `chore(..)` for AI-environment setup.
- `docs/CHANGELOG.md` follows Keep a Changelog; update it alongside code changes (links in end of file).
- When changing `src/`, consider updating the matching docs in `docs/` and demos in `apps/demos/`.
