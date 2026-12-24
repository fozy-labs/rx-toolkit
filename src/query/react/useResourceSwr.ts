import * as React from "react";

import { useIsomorphicLayoutEffect } from "@/common/react";
import { useSignalWithServerSnapshot } from "@/signals/react/useSignalWithServerSnapshot";

import { SKIP } from "../constants";

import type { IResource, IResourceSwr, TArgsOrKeyed, TArgsOrVoidOrSkip, TResourceSwrState } from "@/query/types";

export function useResourceSwr<TArgs, TData, TError>(
  resource: IResource<TArgs, TData, TError>,
  args: TArgsOrVoidOrSkip<TArgs>,
): IResourceSwr<TArgs, TData, TError> {
  const key = args === SKIP
    ? SKIP
    : resource.serialize(args as TArgsOrKeyed<TArgs>);

  const [swr] = React.useState(() => resource.createSwr());

  useIsomorphicLayoutEffect(() => {
    swr.switch(args);
  }, [key, swr]);

  return swr;
}

export function useResourceSwrState<TArgs, TData, TError>(
  swr: IResourceSwr<TArgs, TData, TError>,
): TResourceSwrState<TArgs, TData, TError> {
  return useSignalWithServerSnapshot(swr.state$);
}
