import React from "react";

import { useIsomorphicLayoutEffect } from "@/common/react";
import { useSignalWithServerSnapshot } from "@/signals/react/useSignalWithServerSnapshot";

import { SKIP } from "../constants";
import { ResourceSwr } from "../core/resource";

import type { IResource, IResourceSwr, TArgsOrKeyed, TArgsOrVoidOrSkip, TResourceSwrState } from "@/query/types";

interface Committed<TArgs, TData, TError> {
  resource: IResource<TArgs, TData, TError>;
  swr: IResourceSwr<TArgs, TData, TError>;
}

/**
 * The SWR behind `useResource` / `useSuspenseResource`: one SWR per
 * `(resource, args key)`, created during render and started after commit.
 *
 * Render stays pure on purpose. Mutating a single long-lived SWR from render
 * (`swr.switch(args)`) is a side effect on a store shared by every render of
 * the component — including the concurrent ones React keeps in flight at the
 * same time. With an args change inside a transition, the transition render pushes
 * the new args into the store, the store notifies, React synchronously
 * re-renders the *committed* tree (still on the old args), which pushes the old
 * args back, and so on until the transition times out. A fresh SWR per args
 * gives every render lane its own object: nothing is shared, nothing loops.
 *
 * SWR across an args change is preserved by handing the stale data over from
 * the last committed SWR to its successor (`adoptPrevious`). The handoff
 * source is a ref written in the layout effect, so a discarded render never
 * leaks into the committed tree and a successor always continues from what is
 * actually on screen.
 *
 * The query starts in a layout effect, once the render is committed; a
 * suspending hook starts it itself (see `useSuspenseResource`).
 */
export function useResourceSwr<TArgs, TData, TError>(
  resource: IResource<TArgs, TData, TError>,
  args: TArgsOrVoidOrSkip<TArgs>,
): IResourceSwr<TArgs, TData, TError> {
  const key = args === SKIP ? SKIP : resource.serialize(args as TArgsOrKeyed<TArgs>);
  const committedRef = React.useRef<Committed<TArgs, TData, TError> | null>(null);

  // Keyed by the serialized args, not their identity: an inline `{ id }`
  // literal is a new object every render but the same SWR.
  const swr = React.useMemo(() => {
    const next = resource.createSwr();
    const committed = committedRef.current;

    if (committed !== null && committed.resource === resource) {
      next.adoptPrevious(committed.swr);
    }

    // `markPending` reports `status: "pending"` instead of `idle` while the
    // SWR waits for its start — over the adopted data when there is any
    // (`dataSource: "previous"`), with nothing to show otherwise.
    next.switch(args, { markPending: true });

    return next;
    // `args` is represented by `key`.
  }, [resource, key]);

  useIsomorphicLayoutEffect(() => {
    committedRef.current = { resource, swr };
    // Idempotent: a no-op for an SWR already started by a Suspense wait.
    swr.start();
  }, [resource, swr]);

  return swr;
}

/**
 * The live state of an SWR from {@link useResourceSwr}. A hook's render
 * reads the SWR before its subscription holds the entry, and sees the
 * revalidation that hold owes; the server never holds, so it renders the entry
 * as it is, and so does the hydration render (`_serverState$`) to match it.
 */
export function useResourceSwrState<TArgs, TData, TError>(
  swr: IResourceSwr<TArgs, TData, TError>,
): TResourceSwrState<TArgs, TData, TError> {
  const serverState$ = swr instanceof ResourceSwr ? swr._serverState$ : swr.state$;

  return useSignalWithServerSnapshot(swr.state$, serverState$);
}
