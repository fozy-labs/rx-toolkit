interface TSuspenseTarget {
    whenSettled(): Promise<void>;
    start(): void;
}

const pending = new WeakMap<TSuspenseTarget, Promise<void>>();

/**
 * Keep the thrown promise stable for this loading phase. Both the start and
 * the wait must happen outside render: subscribing holds the entry, and the
 * first hold may synchronously revalidate it. Subscribe before starting so
 * newly created entries are held from creation.
 */
export function waitForSuspense(target: TSuspenseTarget): Promise<void> {
    const cached = pending.get(target);
    if (cached) return cached;

    const promise = Promise.resolve()
        .then(() => {
            const settled = target.whenSettled();
            target.start();
            return settled;
        })
        .finally(() => pending.delete(target));
    pending.set(target, promise);
    return promise;
}
