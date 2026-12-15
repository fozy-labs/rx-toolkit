import { MAX_TIMEOUT_DELAY } from "@/common/utils";

export interface TRetainerOptions {
  /**
   * The delay in ms before {@link TRetainerOptions.onExpire}, or `false`
   * for "keep forever". Called once per melting cycle, inside the release
   * of the last hold; a throw is
   * caught, logged against {@link TRetainerOptions.key} and read as `0`.
   */
  retentionTime: () => number | false;
  /** Diagnostics label — the entry key — for the policy-threw log line. */
  key: string;
  /**
   * Holds went `0 → 1`. Called before a subscribing consumer is attached to
   * the source, so a state change made here is the first thing it sees.
   */
  onActive: () => void;
  /** Holds went `1 → 0`. Called after the releasing consumer is detached, before the policy runs. */
  onMelting: () => void;
  /** The retention timer fired: the entry has no holds and its retention ran out. */
  onExpire: () => void;
}

export class Retainer {
  private _holds = 0;
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _isDisposed = false;
  /** The `Date.now()` before which the timer does not evict (see {@link keepFor}). */
  private _keepUntil = 0;

  constructor(
    private readonly _opts: TRetainerOptions,
  ) {}

  /** Whether nobody holds the entry — it is in retention. */
  get isMelting(): boolean {
    return this._holds === 0;
  }

  /**
   * Keepalive without a data subscription. The returned release is
   * idempotent; after {@link dispose} both the hold and its release are no-ops.
   */
  hold(): () => void {
    if (this._isDisposed) return () => {};

    this._holds += 1;

    let isReleased = false;
    const release = (): void => {
      if (isReleased || this._isDisposed) return;
      isReleased = true;
      this._holds -= 1;
      if (this._holds === 0) {
        this._opts.onMelting();
        this._arm();
      }
    };

    if (this._holds === 1) {
      this._disarm();
      try {
        this._opts.onActive();
      } catch (error) {
        // The hold is not established: hand the count back so the
        // entry does not stay active with nobody holding it.
        release();
        throw error;
      }
    }

    return release;
  }

  /**
   * Do not evict within `ms` from now, whoever holds and lets go meanwhile:
   * a retention timer due earlier waits until then. Neither a hold nor a
   * timer of its own — the entry stays `melting` without holds, and one
   * never held still never expires. For a consumer that lets go before the
   * code it wakes holds, and cannot tell when that code comes, if ever — a
   * suspended render retried and committed by React, or discarded. A
   * shorter call does not cut a standing one short.
   */
  holdTime(ms: number): void {
    this._keepUntil = Math.max(this._keepUntil, Date.now() + ms);
  }

  /** Stop the timer for good; every later hold / release is a no-op. */
  dispose(): void {
    this._isDisposed = true;
    this._disarm();
  }

  // ==================== Private ====================

  /** Start one retention cycle: evaluate the policy and arm its timer. */
  private _arm(): void {
    let delay: number | null;
    try {
      delay = normalizeRetentionTime(this._opts.retentionTime());
    } catch (error) {
      // The policy runs inside a consumer's teardown; its throw must not
      // surface there as an UnsubscriptionError. A failed policy evicts.
      console.error(`[CacheEntry] retentionTime threw for entry "${this._opts.key}"`, error);
      delay = 0;
    }

    if (delay === null) return;

    this._schedule(delay);
  }

  /** Evict after `delay`, or once {@link keepFor} allows it if later. */
  private _schedule(delay: number): void {
    this._timer = setTimeout(() => {
      this._timer = null;
      const kept = this._keepUntil - Date.now();
      if (kept > 0) {
        this._schedule(kept);
        return;
      }
      this._opts.onExpire();
    }, delay);
  }

  private _disarm(): void {
    if (this._timer === null) return;
    clearTimeout(this._timer);
    this._timer = null;
  }
}

function normalizeRetentionTime(value: number | false): number | null {
  if (value === false) return null;
  if (typeof value !== "number" || Number.isNaN(value)) {
    console.warn(`[CacheEntry] retentionTime must be a number or false, got ${String(value)}: evicting at once.`);
    return 0;
  }
  if (value > MAX_TIMEOUT_DELAY) return null;
  if (value < 0) return 0;
  return value;
}
