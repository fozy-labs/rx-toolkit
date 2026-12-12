import type { TSuspenseResourcesInput, TSuspenseResourcesState } from "@/query/types";

import { isFailedWithNothingToShow, useResourcesStore } from "./useResourcesStore";
import { waitForSuspense } from "./waitForSuspense";

/**
 * Suspense-enabled variant of `useResources`. Every slot starts together after
 * the suspending render, so there is no waterfall — unlike several
 * `useSuspenseResource` calls, where the first one to suspend hides the rest
 * until it settles. In this order:
 *
 * 1. every slot has something to show → the aggregate is returned, `data` is
 *    non-null;
 * 2. a slot failed with nothing to show → its error (the first in slot order)
 *    is thrown to the nearest Error Boundary. A reset alone rethrows the
 *    cached failure while retained. Retry or invalidate the failed resource
 *    from the reset handler to re-query that slot;
 * 3. otherwise a promise is thrown → `<Suspense fallback>` until step 1 or 2
 *    applies.
 *
 * `SKIP` is not accepted — a component that may suspend must have args for
 * every slot. For conditional slots use `useResources`.
 *
 * @param resources - A record or an array of bound resources.
 */
export function useSuspenseResources<const T extends TSuspenseResourcesInput>(
    resources: T,
): TSuspenseResourcesState<T> {
    const { store, states, state } = useResourcesStore(resources, "useSuspenseResources", false);

    // 1. Something to show in every slot → render it.
    if (state.hasData) {
        return state as TSuspenseResourcesState<T>;
    }

    // 2. The first failure with nothing to show → Error Boundary.
    const failure = states.find(isFailedWithNothingToShow);
    if (failure) throw failure.error;

    // 3. Suspend until every slot has data or one fails.
    throw waitForSuspense(store);
}
