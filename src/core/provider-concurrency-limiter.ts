export type ProviderConcurrencySnapshot = {
  providerId: string;
  inFlight: number;
  limit: number;
};

/**
 * Process-local provider admission control. A lease remains occupied until the
 * adapter promise settles, even after the gateway deadline, because AbortSignal
 * cancellation is cooperative and the underlying work may still be running.
 */
export class ProviderConcurrencyLimiter {
  private readonly inFlight = new Map<string, number>();
  private readonly maxConcurrent: number;

  constructor(options: { maxConcurrent?: number } = {}) {
    this.maxConcurrent = options.maxConcurrent ?? 4;
    if (!Number.isSafeInteger(this.maxConcurrent) || this.maxConcurrent < 1 ||
        this.maxConcurrent > 10_000) {
      throw new Error("invalid_provider_concurrency_limit");
    }
  }

  tryAcquire(providerId: string): (() => void) | undefined {
    if (typeof providerId !== "string" || !providerId.trim()) return undefined;
    const current = this.inFlight.get(providerId) ?? 0;
    if (current >= this.maxConcurrent) return undefined;
    this.inFlight.set(providerId, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const active = this.inFlight.get(providerId) ?? 0;
      if (active <= 1) this.inFlight.delete(providerId);
      else this.inFlight.set(providerId, active - 1);
    };
  }

  getSnapshot(providerId: string): ProviderConcurrencySnapshot {
    return {
      providerId,
      inFlight: this.inFlight.get(providerId) ?? 0,
      limit: this.maxConcurrent
    };
  }
}
