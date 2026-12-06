# statechart

Statecharts on signals. Own runtime, no external deps. [Docs](../../docs/statechart/README.md).

Two layers: `unstable_createMachine()` → `MachineDefinition` — stateless config plus implementations table; `unstable_MachineSignal.state(definition)` — instance as a callable signal snapshot.

## Map

- `core/` — the interpreter.
- `export/` — `toMermaid()`, `toXStateSource()`.
- `__tests__/differential/` — differential tests against `xstate`.
