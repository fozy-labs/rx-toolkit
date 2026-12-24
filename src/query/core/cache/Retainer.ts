import { MAX_TIMEOUT_DELAY } from "@/common/utils";

import type { TRetainerOptions } from "./types";

export class Retainer {
  private _holds = 0;
  private _timer: ReturnType<typeof setTimeout> | null = null;
  private _isDisposed = false;
  private _keepUntil = 0;

  constructor(
    private readonly _opts: TRetainerOptions,
  ) {}

  get isMelting(): boolean {
    return this._holds === 0;
  }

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
        release();
        throw error;
      }
    }

    return release;
  }

  holdTime(ms: number): void {
    this._keepUntil = Math.max(this._keepUntil, Date.now() + ms);
  }

  dispose(): void {
    this._isDisposed = true;
    this._disarm();
  }

  // ==================== Private ====================

  private _arm(): void {
    let delay: number | null;
    try {
      delay = Retainer._normalizeRetentionTime(this._opts.retentionTime());
    } catch (error) {
      // The policy runs inside a consumer's teardown; its throw must not
      // surface there as an UnsubscriptionError. A failed policy evicts.
      const { onRetentionTimeError } = this._opts;
      if (onRetentionTimeError) onRetentionTimeError(error);
      else console.error(`[rxt] retentionTime threw for entry "${this._opts.key}"`, error);
      delay = 0;
    }

    if (delay === null) return;

    this._schedule(delay);
  }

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

  private static _normalizeRetentionTime(value: number | false): number | null {
    if (value === false) return null;
    if (typeof value !== "number" || Number.isNaN(value)) {
      console.warn(`[rxt] retentionTime must be a number or false, got ${String(value)}: evicting at once.`);
      return 0;
    }
    if (value > MAX_TIMEOUT_DELAY) return null;
    if (value < 0) return 0;
    return value;
  }
}
