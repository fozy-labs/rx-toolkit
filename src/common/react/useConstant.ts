import { useState } from "react";

interface Box<T> {
  readonly deps: readonly unknown[];
  result: { v: T } | null;
}

const NO_DEPS: readonly unknown[] = [];

function isSameDeps(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((dep, i) => Object.is(dep, b[i]));
}

export function useConstant<T>(fn: () => T, deps: readonly unknown[] = NO_DEPS): T {
  const [current, setBox] = useState<Box<T>>(() => ({ deps, result: null }));

  let box = current;
  if (!isSameDeps(box.deps, deps)) {
    box = { deps, result: null };
    setBox(box);
  }

  // Not in the state initializer: StrictMode calls that twice.
  box.result ??= { v: fn() };
  return box.result.v;
}
