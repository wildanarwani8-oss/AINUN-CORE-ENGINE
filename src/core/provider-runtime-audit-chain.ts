import { createHash, timingSafeEqual } from "node:crypto";

export type ProviderAuditChainEvent = {
  eventType: "provider.invoke.started" | "provider.invoke.succeeded" |
    "provider.invoke.failed" | "provider.invoke.blocked";
  requestId: string;
  taskId: string;
  providerId: string;
  modelId: string;
  capability: string;
  attempt: number;
  occurredAt: number;
  reason?: string;
};

export type ProviderAuditChainRecord = {
  sequence: number;
  previousHash: string | null;
  event: Readonly<ProviderAuditChainEvent>;
  hash: string;
};

const ZERO_HASH = "0".repeat(64);
function validEvent(event: ProviderAuditChainEvent): boolean {
  return !!event && ["provider.invoke.started", "provider.invoke.succeeded",
    "provider.invoke.failed", "provider.invoke.blocked"].includes(event.eventType) &&
    [event.requestId, event.taskId, event.providerId, event.modelId, event.capability]
      .every(value => typeof value === "string" && value.trim().length > 0 && value.length <= 128) &&
    Number.isSafeInteger(event.attempt) && event.attempt > 0 &&
    Number.isFinite(event.occurredAt) &&
    (event.reason === undefined || (typeof event.reason === "string" && event.reason.length <= 64));
}
function digest(sequence: number, previousHash: string | null,
  event: Readonly<ProviderAuditChainEvent>): string {
  return createHash("sha256").update(JSON.stringify({
    sequence, previousHash, event: {
      eventType: event.eventType, requestId: event.requestId, taskId: event.taskId,
      providerId: event.providerId, modelId: event.modelId, capability: event.capability,
      attempt: event.attempt, occurredAt: event.occurredAt, reason: event.reason ?? null
    }
  }), "utf8").digest("hex");
}

/**
 * Process-local append-only hash-chain utility for provider audit events.
 * Inject or export records to a durable, access-controlled store for persistence.
 * This utility alone is not durable storage or source authentication.
 */
export class ProviderInvocationAuditChain {
  private readonly records: ProviderAuditChainRecord[] = [];
  private pending: Promise<void> = Promise.resolve();
  private readonly maxRecords: number;

  constructor(options: { maxRecords?: number } = {}) {
    this.maxRecords = options.maxRecords ?? 100_000;
    if (!Number.isSafeInteger(this.maxRecords) || this.maxRecords < 1 ||
        this.maxRecords > 1_000_000) throw new Error("invalid_provider_audit_chain_config");
  }

  async append(event: ProviderAuditChainEvent): Promise<ProviderAuditChainRecord> {
    if (!validEvent(event)) throw new Error("invalid_provider_audit_chain_event");
    let result!: ProviderAuditChainRecord;
    const operation = this.pending.then(() => {
      if (this.records.length >= this.maxRecords) throw new Error("provider_audit_chain_capacity");
      const sequence = this.records.length + 1;
      const previousHash = this.records.at(-1)?.hash ?? null;
      const safeEvent = Object.freeze({ ...event });
      result = Object.freeze({ sequence, previousHash, event: safeEvent,
        hash: digest(sequence, previousHash, safeEvent) });
      this.records.push(result);
    });
    this.pending = operation.catch(() => undefined);
    await operation;
    return result;
  }

  snapshot(): readonly ProviderAuditChainRecord[] {
    return this.records.map(record => Object.freeze({
      sequence: record.sequence, previousHash: record.previousHash,
      event: Object.freeze({ ...record.event }), hash: record.hash
    }));
  }

  verify(records: readonly ProviderAuditChainRecord[] = this.records): boolean {
    if (!Array.isArray(records) || records.length > this.maxRecords) return false;
    let previousHash: string | null = null;
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      if (!record || record.sequence !== index + 1 || record.previousHash !== previousHash ||
          !validEvent(record.event) || typeof record.hash !== "string" ||
          !/^[a-f0-9]{64}$/.test(record.hash)) return false;
      const expected = Buffer.from(digest(record.sequence, previousHash, record.event), "hex");
      const supplied = Buffer.from(record.hash, "hex");
      if (!timingSafeEqual(expected, supplied)) return false;
      previousHash = record.hash;
    }
    return true;
  }

  get length(): number { return this.records.length; }
  get headHash(): string | null { return this.records.at(-1)?.hash ?? null; }
}
