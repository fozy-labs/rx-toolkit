import type { TCacheEntryAddedContext, TQueryStartedContext } from "./cache";
import type { ICommand, TCommandEntryIdleState, TCommandEntryState, TCommandOptions } from "./command";
import type { TRetentionTime } from "./common";
import type { IEnvironmentDriver, TInvalidateOnOptions } from "./invalidate-on";
import type {
    IPluginHKT,
    TCombinePluginCommandAugments,
    TCombinePluginProjectionResourceAugments,
    TCombinePluginResourceAugments,
} from "./plugin-hkt";
import type { TProjectionResourceOptions } from "./projection-resource";
import type { IResource, TResourceEntryIdleState, TResourceEntryState, TResourceOptions } from "./resource";
import type { TApiSnapshot } from "./snapshot";

// ==================== Error Mapping Types ====================

/**
 * Context passed to {@link TMapError} alongside the raw error.
 */
export type TErrorContext = {
    /** The arguments the failing operation ran with (typed `unknown` — one api-level mapper serves resources/commands with differing arg types). */
    args: unknown;
    /** Serialized cache-entry key of the failing operation. */
    entryKey: string;
    /** Resource/command key, when one is configured. */
    key?: string;
} & (
    | {
          source: "query";
          /**
           * Re-run this failed query, keeping its error visible while the retry is
           * pending. Holds the entry until a result is stored or the run is
           * aborted. After a result, eviction is deferred for 5 s so a
           * deferred Error Boundary reset can read it. Call from an event
           * handler, not during mapping or render.
           * Does nothing once this failure is no longer current, invalidated, or
           * its cache entry has been removed. For a projection that surfaces an
           * already-mapped error, this retries the original query.
           */
          retry: () => void;
      }
    | { source: "command" }
);

/**
 * Normalizes every raw error surfaced by a query/command into the api's error
 * type. Runs exactly once per failure, at the boundary where the rejection is
 * first observed, so everything downstream — clutch state, imperative-fetch
 * rejections, the Suspense throw, the command result envelope — sees the mapped
 * value. The mapper also receives internal lifecycle errors that feed the typed
 * mutation envelope: a `CacheEntryRemovedError` when a command entry is evicted
 * mid-flight (re-execute with the same key, `reset()`), so handle unknown
 * shapes with a fallback branch. Deliberately kept raw: aborted runs (flow
 * control, never mapped) and lifecycle-hook contexts (`$queryFulfilled` rejects
 * with the raw error). The inferred return type becomes the api's `TError`.
 */
export type TMapError<TError = unknown> = (error: unknown, ctx: TErrorContext) => TError;

// ==================== Plugin Types ====================

export interface IPluginContext {
    keyPrefix: string;
}

export interface IPlugin {
    readonly name: string;
    install(context: IPluginContext): void;
    augmentResource?<TArgs, TData, TError = unknown>(
        resource: IResource<TArgs, TData, TError>,
        options: TResourceOptions<TArgs, TData>,
    ): Record<string, unknown>;
    augmentCommand?<TArgs, TData, TError = unknown>(
        command: ICommand<TArgs, TData, TError>,
        options: TCommandOptions<TArgs, TData>,
    ): Record<string, unknown>;
    /**
     * Additional augmentation applied only to projection resources, on top of the
     * regular {@link augmentResource} pass (which projection resources go through
     * as ordinary resources). Runs after the projection runtime is attached.
     */
    augmentProjectionResource?<TArgs, TId, TItem, TResArgs, TResData, TError = unknown>(
        resource: IResource<TArgs, TItem[], TError>,
        options: TProjectionResourceOptions<TArgs, TId, TItem, TResArgs, TResData>,
    ): Record<string, unknown>;
    /**
     * Members added to the api itself (typed by the `apiType` HKT slot).
     * Called once in `createApi()`, after every plugin's `install`, in plugin
     * order; `api` already carries the members of earlier plugins. A name the
     * api already has — its own member or one an earlier plugin added —
     * throws: plugins never replace api members.
     */
    augmentApi?<TError = unknown>(api: IApi<readonly IPlugin[], TError>): Record<string, unknown>;

    /**
     * Phantom type member. Plugins that provide typed augmentations should
     * `declare readonly _hkt: MyPluginHKT` where `MyPluginHKT extends IPluginHKT`.
     * Never set at runtime — purely a compile-time protocol.
     */
    readonly _hkt?: IPluginHKT;
}

// ==================== Lifecycle Hook Options ====================

/**
 * Value accepted by the `onQueryStarted` / `onCacheEntryAdded` options: a
 * single hook, or an array of hooks.
 *
 * Every hook in the array starts concurrently — the array order does not
 * sequence them — and each one's failure is suppressed independently, so a
 * throwing hook never stops the others. Sequencing is expressed inside a single
 * hook with `await`. `undefined` and `false` entries are skipped, so a
 * conditional hook can be written inline: `[log, isDev && metrics]`.
 */
export type TLifecycleHookOption<THook> = THook | Array<THook | undefined | false>;

// ==================== Options Types ====================

export interface TCreateApiOptions<TPlugins extends readonly IPlugin[] = readonly IPlugin[], TError = unknown> {
    keyPrefix?: string | null;
    plugins?: TPlugins;
    serializeArgs?: (args: unknown) => string;
    /**
     * Default retention of every resource entry. A resource's own
     * {@link TResourceOptions.retentionTime} replaces this entirely — a
     * function here is then never called. See {@link TRetentionTime}.
     */
    resourceRetentionTime?: TRetentionTime<
        unknown,
        Exclude<TResourceEntryState<unknown, unknown, unknown>, TResourceEntryIdleState>
    >;
    /**
     * Default retention of every command entry. A command's own
     * {@link TCommandOptions.retentionTime} replaces this entirely — a
     * function here is then never called. See {@link TRetentionTime}.
     */
    commandRetentionTime?: TRetentionTime<
        unknown,
        Exclude<TCommandEntryState<unknown, unknown, unknown>, TCommandEntryIdleState>
    >;
    initialSnapshot?: TApiSnapshot | null;
    snapshotValidTime?: number | false;
    /**
     * Default automatic revalidation policy for resources. Resource-level
     * `invalidateOn` values replace matching keys and inherit the rest.
     */
    invalidateOn?: TInvalidateOnOptions<unknown, unknown>;
    /**
     * Source of visibility, focus and connectivity changes. The browser driver
     * is used by default; `null` disables environment events while leaving
     * interval revalidation available.
     */
    environmentDriver?: IEnvironmentDriver | null;
    /**
     * Normalizes raw query/command errors into a typed error. When provided, the
     * `error` on every resource/command state (and the mutation result envelope)
     * is typed as its return value instead of `unknown`. See {@link TMapError}.
     */
    mapError?: TMapError<TError>;
    onCacheEntryAdded?: TLifecycleHookOption<(args: unknown, ctx: TCacheEntryAddedContext<unknown, unknown>) => void>;
    onQueryStarted?: TLifecycleHookOption<
        (args: unknown, ctx: TQueryStartedContext<unknown, unknown>) => void | Promise<void>
    >;
}

// ==================== API Interface ====================

export interface IApi<TPlugins extends readonly IPlugin[] = readonly IPlugin[], TError = unknown> {
    createResource<TArgs = void, TData = unknown>(
        options: TResourceOptions<TArgs, TData>,
    ): IResource<TArgs, TData, TError> & TCombinePluginResourceAugments<TPlugins, TArgs, TData, TError>;
    unstable_createProjectionResource<TResArgs, TResData, TId, TItem, TArgs = TId[]>(
        options: TProjectionResourceOptions<TArgs, TId, TItem, TResArgs, TResData>,
    ): IResource<TArgs, TItem[], TError> &
        TCombinePluginResourceAugments<TPlugins, TArgs, TItem[], TError> &
        TCombinePluginProjectionResourceAugments<TPlugins, TArgs, TItem[], TError>;
    createCommand<TArgs = void, TData = unknown>(
        options: TCommandOptions<TArgs, TData>,
    ): ICommand<TArgs, TData, TError> & TCombinePluginCommandAugments<TPlugins, TArgs, TData, TError>;
    getSnapshot(): TApiSnapshot;
    resetAll(): void;
}
