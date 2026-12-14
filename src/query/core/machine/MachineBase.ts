import type {
    IPatchHandle,
    TPatchEntry,
    TPatchState,
    TQueryEntryErrorState,
    TQueryEntryInvalidateErrorState,
    TQueryEntryInvalidatingState,
    TQueryEntryPendingState,
    TQueryEntryState,
    TQueryEntrySuccessState,
} from "@/query/types";

import { QueryEntryStateError, QueryEntryTransitionError } from "../errors";
import { createPatches } from "../patcher";

import { isDataState, processAllPatches, processPatches, replayPatches } from "./machine-helpers";

/**
 * Base class for the Machine state machine.
 *
 * Provides all transition methods with runtime guards.
 * Subtypes extend this and override their valid transitions with narrower return types.
 * Invalid transitions inherited from MachineBase throw QueryEntryTransitionError/QueryEntryStateError.
 */
export class MachineBase<TArgs, TData> {
    readonly state: TQueryEntryState<TArgs, TData>;

    /**
     * The transition that produced this machine hit a consistency violation
     * (see `consistencyViolation`): the owner must re-query. Unlike the
     * `isConsistencyViolation` flag, which stays in the state until a server
     * answer lands, this marks only the transition itself — a machine
     * rebuilt from the stored state never carries it.
     */
    readonly violated: boolean;

    protected constructor(state: TQueryEntryState<TArgs, TData>, violated = false) {
        this.state = state;
        this.violated = violated;
    }

    markStale() {
        return new MachineBase<TArgs, TData>({
            ...this.state,
            payload: {
                ...this.state.payload,
                isStale: true,
            },
        });
    }

    commit(actionName?: string) {
        return this;
    }
}
