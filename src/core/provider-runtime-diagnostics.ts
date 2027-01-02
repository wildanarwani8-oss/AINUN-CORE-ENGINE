import type { ProviderInvocationAuditEvent } from "./ai-provider-execution.ts";

export type ProviderRuntimeDiagnosticSnapshot = {
  providerId: string;
  attemptsStarted: number;
  attemptsSucceeded: number;
  attemptsFailed: number;
  attemptsBlocked: number;
  lastEventAt?: number;
  lastEventType?: ProviderInvocationAuditEvent["eventType"];
  lastReason?: ProviderInvocationAuditEvent["reason"];
  reasonCounts: Readonly<Record<string, number>>;
};

/**
 * Bounded, process-local operational counters.
 * Only provider/model identifiers, timestamps, event kinds and safe reason codes
 * are retained; request payloads, responses, credentials and exception messages
 * are intentionally outside this contract.
 */
export class ProviderRuntimeDiagnostics {
  private readonly entries = new Map<string, {
    attemptsStarted: number;
    attemptsSucceeded: number;
    attemptsFailed: number;
    attemptsBlocked: number;
    lastEventAt?: number;
    lastEventType?: ProviderInvocationAuditEvent["eventType"];
    lastReason?: ProviderInvocationAuditEvent["reason"];
    reasonCounts: Map<string, number>;
  }>();
  private readonly maxProviders: number;

  constructor(options: { maxProviders?: number } = {}) {
    this.maxProviders = options.maxProviders ?? 128;
    if (!Number.isSafeInteger(this.maxProviders) || this.maxProviders < 1 ||
        this.maxProviders > 10_000) {
      throw new Error("invalid_provider_diagnostics_config");
    }
  }

  /** Records an already-persisted safe audit event; never accepts raw provider data. */
  record(event: ProviderInvocationAuditEvent): boolean {
    if (!event || typeof event.providerId !== "string" || !event.providerId.trim() ||
        !Number.isFinite(event.occurredAt)) return false;

    let entry = this.entries.get(event.providerId);
    if (!entry) {
      if (this.entries.size >= this.maxProviders) return false;
      entry = {
        attemptsStarted: 0, attemptsSucceeded: 0, attemptsFailed: 0,
        attemptsBlocked: 0, reasonCounts: new Map()
      };
      this.entries.set(event.providerId, entry);
    }

    switch (event.eventType) {
      case "provider.invoke.started": entry.attemptsStarted += 1; break;
      case "provider.invoke.succeeded": entry.attemptsSucceeded += 1; break;
      case "provider.invoke.failed": entry.attemptsFailed += 1; break;
      case "provider.invoke.blocked": entry.attemptsBlocked += 1; break;
    }
    entry.lastEventAt = event.occurredAt;
    entry.lastEventType = event.eventType;
    if (event.reason) {
      entry.lastReason = event.reason;
      entry.reasonCounts.set(event.reason, (entry.reasonCounts.get(event.reason) ?? 0) + 1);
    }
    return true;
  }

  getSnapshot(providerId: string): ProviderRuntimeDiagnosticSnapshot {
    const entry = this.entries.get(providerId);
    if (!entry) return {
      providerId, attemptsStarted: 0, attemptsSucceeded: 0,
      attemptsFailed: 0, attemptsBlocked: 0, reasonCounts: {}
    };
    return {
      providerId,
      attemptsStarted: entry.attemptsStarted,
      attemptsSucceeded: entry.attemptsSucceeded,
      attemptsFailed: entry.attemptsFailed,
      attemptsBlocked: entry.attemptsBlocked,
      ...(entry.lastEventAt !== undefined ? { lastEventAt: entry.lastEventAt } : {}),
      ...(entry.lastEventType ? { lastEventType: entry.lastEventType } : {}),
      ...(entry.lastReason ? { lastReason: entry.lastReason } : {}),
      reasonCounts: Object.fromEntries(entry.reasonCounts)
    };
  }

  listSnapshots(): ProviderRuntimeDiagnosticSnapshot[] {
    return [...this.entries.keys()].sort().map(providerId => this.getSnapshot(providerId));
  }
}
