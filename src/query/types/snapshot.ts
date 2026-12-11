// ==================== Snapshot Types ====================

export interface TResourceSnapshotEntry {
    status: string;
    args: unknown;
    data: unknown;
    updatedAt: number;
    isStale?: boolean;
}

export interface TResourceSnapshot {
    entries: Record<string, TResourceSnapshotEntry>;
}

export interface TApiSnapshot {
    version: number;
    keyPrefix: string | null;
    timestamp: number;
    resources: Record<string, TResourceSnapshot>;
}
