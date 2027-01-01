export type ProviderCircuitState = "closed" | "open" | "half_open";

export type ProviderCircuitSnapshot = {
  providerId: string;
  state: ProviderCircuitState;
  consecutiveFailures: number;
  openedAt?: number;
  nextProbeAt?: number;
  probeInFlight: boolean;
};

/**
 * In-memory provider circuit breaker. State is scoped to this instance/process;
 * production composition must provide shared durable coordination if multiple
 * workers need a globally consistent circuit.
 */
export class ProviderCircuitBreaker {
  private readonly entries = new Map<string, {
    state: ProviderCircuitState;
    consecutiveFailures: number;
    openedAt?: number;
    probeInFlight: boolean;
  }>();
  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly now: () => number;

  constructor(options: { failureThreshold?: number; resetTimeoutMs?: number; now?: () => number } = {}) {
    this.failureThreshold = options.failureThreshold ?? 3;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 30_000;
    this.now = options.now ?? Date.now;
    if (!Number.isSafeInteger(this.failureThreshold) || this.failureThreshold < 1 ||
        !Number.isSafeInteger(this.resetTimeoutMs) || this.resetTimeoutMs < 1) {
      throw new Error("invalid_provider_circuit_breaker_config");
    }
  }

  /** Atomically reserves the single half-open probe, or rejects an open circuit. */
  tryAcquire(providerId: string): boolean {
    if (typeof providerId !== "string" || !providerId.trim()) return false;
    const entry = this.entries.get(providerId);
    if (!entry) return true;
    if (entry.state === "closed") return true;
    if (entry.state === "half_open") {
      if (entry.probeInFlight) return false;
      entry.probeInFlight = true;
      return true;
    }
    const now = this.now();
    if (now < (entry.openedAt ?? now) + this.resetTimeoutMs) return false;
    entry.state = "half_open";
    entry.probeInFlight = true;
    return true;
  }

  recordSuccess(providerId: string): void {
    this.entries.set(providerId, {
      state: "closed", consecutiveFailures: 0, probeInFlight: false
    });
  }

  recordFailure(providerId: string): void {
    const current = this.entries.get(providerId);
    const failures = (current?.consecutiveFailures ?? 0) + 1;
    if (current?.state === "half_open" || failures >= this.failureThreshold) {
      this.entries.set(providerId, {
        state: "open", consecutiveFailures: failures,
        openedAt: this.now(), probeInFlight: false
      });
      return;
    }
    this.entries.set(providerId, {
      state: "closed", consecutiveFailures: failures, probeInFlight: false
    });
  }

  /** Releases a half-open reservation when invocation was blocked before adapter work. */
  release(providerId: string): void {
    const entry = this.entries.get(providerId);
    if (entry?.state === "half_open") entry.probeInFlight = false;
  }

  getSnapshot(providerId: string): ProviderCircuitSnapshot {
    const entry = this.entries.get(providerId);
    if (!entry) return {
      providerId, state: "closed", consecutiveFailures: 0, probeInFlight: false
    };
    return {
      providerId, state: entry.state, consecutiveFailures: entry.consecutiveFailures,
      ...(entry.openedAt !== undefined ? {
        openedAt: entry.openedAt, nextProbeAt: entry.openedAt + this.resetTimeoutMs
      } : {}),
      probeInFlight: entry.probeInFlight
    };
  }
}
