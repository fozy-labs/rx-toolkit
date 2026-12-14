export function assertUnreachable(value: never): never {
    throw new Error(`[rxt] Unreachable: unexpected value ${String(value)}`);
}
