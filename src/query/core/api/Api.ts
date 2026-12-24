import { MAX_TIMEOUT_DELAY } from "@/common/utils";
import { browserEnvironmentDriver } from "@/query/lib/browserEnvironmentDriver";
import { stableStringify } from "@/query/lib/stableStringify";
import { untracked } from "@/signals/base/untracked";

import { Command } from "../command/Command";
import { ProjectionRuntime } from "../projection-resource/ProjectionRuntime";
import Resource from "../resource/Resource";
import { EnvironmentMonitor } from "../revalidator";
import { Snapshotter } from "../snapshotter";

import { DEFAULT_COMMAND_RETENTION_TIME, DEFAULT_RESOURCE_RETENTION_TIME } from "./constants";
import { mergeHooks } from "./mergeHooks";
import { normalizeLinks } from "./normalizeLinks";

import type { TQueryCacheEntryInternals } from "../cache/QueryCacheEntry";
import type {
  IApi,
  ICommand,
  ICommandConfig,
  IEnvironmentDriver,
  IResource,
  IResourceConfig,
  TApiSnapshot,
  TCommandOptions,
  TCreateApiOptions,
  TInvalidateOnOptions,
  TMapError,
  TOnUnhandledError,
  TProjectionResourceOptions,
  TResourceOptions,
} from "@/query/types";

/**
 * Wrap the consumer's `onUnhandledError` so that it never throws: it is called
 * where an error has no caller, in the middle of cache transitions.
 */
function composeOnUnhandledError(userHandler: TOnUnhandledError | undefined): TOnUnhandledError | undefined {
  if (!userHandler) return undefined;

  return (error, ctx) => {
    try {
      untracked(() => userHandler(error, ctx));
    } catch (handlerFailure) {
      console.error("[rxt] onUnhandledError threw", handlerFailure, "while handling", error);
    }
  };
}

/**
 * Wrap the consumer's `mapError` into an always-safe normalizer.
 *
 * - No consumer mapper → identity (`TError` stays `unknown`, behavior unchanged).
 * - A throwing mapper must never break the state machine: the throw is reported and
 *   the original (raw) error is used instead, so a failure state is always reached.
 */
function composeMapError(
  userMapError: TMapError | undefined,
  onUnhandledError: TOnUnhandledError | undefined,
): TMapError {
  if (!userMapError) {
    return (error) => error;
  }

  return (error, ctx) => {
    try {
      return userMapError(error, ctx);
    } catch (mapErrorFailure) {
      if (onUnhandledError) {
        const { source, args, entryKey, key } = ctx;
        onUnhandledError(mapErrorFailure, { origin: "mapError", source, args, entryKey, key });
      } else {
        console.error(
          "[rxt] mapError threw while normalizing an error; falling back to the original error.",
          mapErrorFailure,
        );
      }
      return error;
    }
  };
}

function hasRevalidation<TArgs, TData>(options: TInvalidateOnOptions<TArgs, TData>): boolean {
  const canResolve = (value: unknown): boolean =>
    typeof value === "function" || value === true || (typeof value === "number" && Number.isFinite(value));
  const interval = options.interval;
  return (
    canResolve(options.focus)
    || canResolve(options.reconnect)
    || typeof interval === "function"
    || (typeof interval === "number" && Number.isFinite(interval) && interval > 0 && interval <= MAX_TIMEOUT_DELAY)
  );
}

export class Api implements IApi {
  private readonly resources: Resource<any, any>[] = [];
  private readonly commands: Command<any, any>[] = [];

  private readonly keyPrefix: string | null;
  private readonly plugins: NonNullable<TCreateApiOptions["plugins"]>;
  private readonly apiSerializeArgs: (args: any) => string;
  private readonly apiResourceRetentionTime: NonNullable<TCreateApiOptions["resourceRetentionTime"]>;
  private readonly apiCommandRetentionTime: NonNullable<TCreateApiOptions["commandRetentionTime"]>;
  private readonly snapshotter: Snapshotter;
  private readonly apiOnCacheEntryAdded: TCreateApiOptions["onCacheEntryAdded"];
  private readonly apiOnQueryStarted: TCreateApiOptions["onQueryStarted"];
  private readonly apiMapError: TMapError;
  private readonly apiOnUnhandledError: TOnUnhandledError | undefined;
  private readonly environment: EnvironmentMonitor;
  private readonly apiInvalidateOn: TCreateApiOptions["invalidateOn"];

  constructor(options?: TCreateApiOptions) {
    this.keyPrefix = options?.keyPrefix ?? null;
    this.plugins = options?.plugins ?? [];
    this.apiSerializeArgs = options?.serializeArgs ?? stableStringify;
    this.apiResourceRetentionTime = options?.resourceRetentionTime ?? DEFAULT_RESOURCE_RETENTION_TIME;
    this.apiCommandRetentionTime = options?.commandRetentionTime ?? DEFAULT_COMMAND_RETENTION_TIME;
    this.snapshotter = new Snapshotter({
      initialSnapshot: options?.initialSnapshot ?? null,
      snapshotValidTime: options?.snapshotValidTime ?? false,
      keyPrefix: this.keyPrefix,
    });
    this.apiOnCacheEntryAdded = options?.onCacheEntryAdded;
    this.apiOnQueryStarted = options?.onQueryStarted;
    this.apiOnUnhandledError = composeOnUnhandledError(options?.onUnhandledError);
    this.apiMapError = composeMapError(options?.mapError, this.apiOnUnhandledError);
    this.apiInvalidateOn = options?.invalidateOn;
    const environmentDriver: IEnvironmentDriver | null
      = options?.environmentDriver === undefined ? browserEnvironmentDriver() : options.environmentDriver;
    this.environment = new EnvironmentMonitor(environmentDriver);

    // Install plugins
    for (const plugin of this.plugins) {
      plugin.install({ keyPrefix: this.keyPrefix ?? "" });
    }

    this.applyApiAugments();
  }

  /**
   * Add the members plugins contribute to the api itself, in plugin order.
   * A plugin never replaces a member: a name the api already has — its own
   * (methods and internal fields alike) or one an earlier plugin added —
   * throws, since a silent override would break every caller of the other.
   */
  private applyApiAugments(): void {
    const addedBy = new Map<string, string>();

    for (const plugin of this.plugins) {
      if (!plugin.augmentApi) continue;

      const additions = plugin.augmentApi(this);
      const names = Object.keys(additions);

      for (const name of names) {
        if (!(name in this)) continue;
        const owner = addedBy.get(name);
        throw new Error(
          `[rxt] Plugin "${plugin.name}" cannot add "${name}" to the api: ${
            owner ? `plugin "${owner}" already added it.` : "the api already has it."}`,
        );
      }

      for (const name of names) {
        (this as Record<string, unknown>)[name] = additions[name];
        addedBy.set(name, plugin.name);
      }
    }
  }

  createResource = <TArgs = void, TData = unknown>(opts: TResourceOptions<TArgs, TData>): IResource<TArgs, TData> =>
    this._createResource(opts);

  /**
   * {@link createResource} plus the internal wiring a resource built by the
   * library itself may need (the projection resource's in-place
   * revalidation) — kept out of the public {@link TResourceOptions}.
   */
  private _createResource<TArgs, TData>(
    opts: TResourceOptions<TArgs, TData>,
    entryInternals: TQueryCacheEntryInternals<TData> = {},
  ): IResource<TArgs, TData> {
    const invalidateOn
      = opts.invalidateOn === false
        ? null
        : {
          focus:
                          opts.invalidateOn?.focus !== undefined
                            ? opts.invalidateOn.focus
                            : (this.apiInvalidateOn?.focus as TInvalidateOnOptions<TArgs, TData>["focus"]),
          reconnect:
                          opts.invalidateOn?.reconnect !== undefined
                            ? opts.invalidateOn.reconnect
                            : (this.apiInvalidateOn?.reconnect as TInvalidateOnOptions<TArgs, TData>["reconnect"]),
          interval:
                          opts.invalidateOn?.interval !== undefined
                            ? opts.invalidateOn.interval
                            : (this.apiInvalidateOn?.interval as TInvalidateOnOptions<TArgs, TData>["interval"]),
        };
    const revalidation
      = invalidateOn && hasRevalidation(invalidateOn) ? { invalidateOn, environment: this.environment } : undefined;

    const effectiveRetentionTime
      = opts.retentionTime !== undefined ? opts.retentionTime : this.apiResourceRetentionTime;

    const effectiveSerializeArgs = opts.serializeArgs ?? (this.apiSerializeArgs as (args: TArgs) => string);

    const effectiveKey = this.keyPrefix != null && opts.key != null ? `${this.keyPrefix}/${opts.key}` : opts.key;

    // Merge lifecycle hooks: API-level + resource-level
    const mergedOnCacheEntryAdded = mergeHooks(this.apiOnCacheEntryAdded, opts.onCacheEntryAdded);
    const mergedOnQueryStarted = mergeHooks(this.apiOnQueryStarted, opts.onQueryStarted);

    // Snapshot hydration: build initialEntries if snapshot has matching resource data
    const initialEntries
      = opts.snapshotable === false
        ? undefined
        : this.snapshotter.hydrateResource(opts.key, opts.snapshotValidTime);

    const config: IResourceConfig<TArgs, TData> = {
      queryFn: opts.queryFn,
      key: effectiveKey,
      retentionTime: effectiveRetentionTime,
      serializeArgs: effectiveSerializeArgs,
      mapError: this.apiMapError,
      onUnhandledError: this.apiOnUnhandledError,
      onCacheEntryAdded: mergedOnCacheEntryAdded,
      onQueryStarted: mergedOnQueryStarted,
      placeholderData: opts.placeholderData,
      snapshot: initialEntries,
      snapshotable: opts.snapshotable,
      allowStreamPatches: opts.allowStreamPatches,
      invalidateInFlight: opts.invalidateInFlight,
      beforeDevtoolsPush: opts.beforeDevtoolsPush,
    };

    const resource = new Resource<TArgs, TData>(config, entryInternals, revalidation);

    // Track for resetAll / getSnapshot
    this.resources.push(resource);

    // Plugin augmentation
    let augmented: Record<string, unknown> = {};
    for (const plugin of this.plugins) {
      if (plugin.augmentResource) {
        const additions = plugin.augmentResource(resource, opts);
        augmented = { ...augmented, ...additions };
      }
    }

    // Spread augmented properties onto the resource object
    Object.assign(resource, augmented);

    return resource;
  }

  /**
   * Create a projection resource: a wrapper over an existing resource that fetches
   * collections of items by ids with per-item cache granularity — only the
   * ids missing from the shared item cache reach the wrapped resource.
   */
  unstable_createProjectionResource = <TResArgs, TResData, TId, TItem, TArgs = TId[]>(
    opts: TProjectionResourceOptions<TArgs, TId, TItem, TResArgs, TResData>,
  ): IResource<TArgs, TItem[]> => {
    const runtime = new ProjectionRuntime<TArgs, TId, TItem, TResArgs, TResData>(opts);

    // An ordinary resource caching one entry per id-set, so SWRs, hooks,
    // SWR and plugin augmentation work unchanged; the runtime deduplicates
    // the network traffic underneath. Snapshots are disabled: the id-set
    // entries are derived projections, and the wrapped resource owns the
    // data that goes into SSR snapshots. The generic stream-patch warning
    // is suppressed: projection runs are always open streams (live
    // item-cache projections), and the runtime raises its own, more
    // precise set-local patch warning instead. An id-set
    // entry never restarts its run to revalidate: the live run re-fetches
    // its ids through the wrapped resource under the in-flight policy
    // (`revalidateInRun`), and re-emits once the fresh items land. Automatic
    // revalidation is disabled here because id-set entries are open streams,
    // so their interval clocks could never arm. Refetching the wrapped
    // resource also does not reach live projections, as with manual invalidate.
    const resource = this._createResource<TArgs, TItem[]>(
      {
        queryFn: runtime.queryFn,
        key: opts.key,
        retentionTime: opts.retentionTime,
        serializeArgs: opts.serializeArgs,
        // Runtime bookkeeping first: its synchronous item refcounting must
        // be in place before any consumer hook observes the entry.
        onCacheEntryAdded: mergeHooks(runtime.onCacheEntryAdded, opts.onCacheEntryAdded),
        onQueryStarted: opts.onQueryStarted,
        invalidateInFlight: opts.invalidateInFlight,
        snapshotable: false,
        allowStreamPatches: true,
        invalidateOn: false,
      },
      { revalidateInRun: runtime.revalidateInRun },
    );

    runtime.attach(resource);

    // Projection-specific plugin augmentation (on top of the regular resource
    // pass that already ran inside createResource). After attach, so an
    // augmentation can safely exercise the resource.
    let augmented: Record<string, unknown> = {};
    for (const plugin of this.plugins) {
      if (plugin.augmentProjectionResource) {
        const additions = plugin.augmentProjectionResource(resource, opts);
        augmented = { ...augmented, ...additions };
      }
    }
    Object.assign(resource, augmented);

    return resource;
  };

  createCommand = <TArgs = void, TData = unknown>(opts: TCommandOptions<TArgs, TData>): ICommand<TArgs, TData> => {
    const effectiveRetentionTime
      = opts.retentionTime !== undefined ? opts.retentionTime : this.apiCommandRetentionTime;

    const effectiveKey = this.keyPrefix != null && opts.key != null ? `${this.keyPrefix}/${opts.key}` : opts.key;

    // Merge lifecycle hooks: API-level + command-level
    const mergedOnCacheEntryAdded = mergeHooks(this.apiOnCacheEntryAdded, opts.onCacheEntryAdded);
    const mergedOnQueryStarted = mergeHooks(this.apiOnQueryStarted, opts.onQueryStarted);

    const config: ICommandConfig<TArgs, TData> = {
      queryFn: opts.queryFn,
      generateRequestId: opts.generateRequestId,
      key: effectiveKey,
      mapError: this.apiMapError,
      onUnhandledError: this.apiOnUnhandledError,
      links: normalizeLinks(opts.links),
      retentionTime: effectiveRetentionTime,
      onCacheEntryAdded: mergedOnCacheEntryAdded,
      onQueryStarted: mergedOnQueryStarted,
    };

    const command = new Command<TArgs, TData>(config);

    // Track for resetAll
    this.commands.push(command);

    // Plugin augmentation
    let augmented: Record<string, unknown> = {};
    for (const plugin of this.plugins) {
      if (plugin.augmentCommand) {
        const additions = plugin.augmentCommand(command, opts);
        augmented = { ...augmented, ...additions };
      }
    }

    Object.assign(command, augmented);

    return command;
  };

  getSnapshot = (): TApiSnapshot => {
    return this.snapshotter.getSnapshot(this.resources);
  };

  resetAll = (): void => {
    for (const resource of this.resources) {
      resource.reset();
    }
    for (const command of this.commands) {
      command.reset();
    }
    this.snapshotter.clear();
  };
}
