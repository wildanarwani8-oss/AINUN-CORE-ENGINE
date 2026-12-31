import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type PrincipalLifecycleEventType =
  | "principal.register_requested"
  | "principal.registered"
  | "principal.register_failed"
  | "principal.status_change_requested"
  | "principal.status_changed"
  | "principal.status_change_failed"
  | "principal.operation_denied";

export type PrincipalLifecycleAuditEvent = {
  eventId: string;
  eventType: PrincipalLifecycleEventType;
  requestId: string;
  actorId: string;
  targetSubject: string;
  action: "register" | "status_change";
  occurredAt: number;
  previousStatus?: "active" | "suspended" | "revoked";
  nextStatus?: "active" | "suspended" | "revoked";
  reason?: string;
};

export interface PrincipalLifecycleAuditSink {
  append(event: PrincipalLifecycleAuditEvent): Promise<void>;
  listEvents(targetSubject?: string): Promise<readonly PrincipalLifecycleAuditEvent[]>;
  verifyAuditChain(): Promise<PrincipalLifecycleAuditChainVerification>;
}

type StoredEvent = {
  event_id: string;
  event_type: PrincipalLifecycleEventType;
  request_id: string;
  actor_id: string;
  target_subject: string;
  action: PrincipalLifecycleAuditEvent["action"];
  occurred_at: number;
  previous_status: PrincipalLifecycleAuditEvent["previousStatus"] | null;
  next_status: PrincipalLifecycleAuditEvent["nextStatus"] | null;
  reason: string | null;
};
type StoredChainEvent = StoredEvent & {
  event_seq: number | null;
  previous_hash: string | null;
  event_hash: string | null;
};

export type PrincipalLifecycleAuditChainVerification = {
  valid: boolean;
  eventCount: number;
  lastHash: string;
  failingEventId?: string;
  reason?: "sequence_mismatch" | "previous_hash_mismatch" | "event_hash_mismatch";
};

const GENESIS_HASH = "0".repeat(64);
const validText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function fromRow(row: StoredEvent): PrincipalLifecycleAuditEvent {
  return {
    eventId: row.event_id,
    eventType: row.event_type,
    requestId: row.request_id,
    actorId: row.actor_id,
    targetSubject: row.target_subject,
    action: row.action,
    occurredAt: row.occurred_at,
    ...(row.previous_status === null ? {} : { previousStatus: row.previous_status }),
    ...(row.next_status === null ? {} : { nextStatus: row.next_status }),
    ...(row.reason === null ? {} : { reason: row.reason })
  };
}

function canonicalEvent(event: PrincipalLifecycleAuditEvent): string {
  return JSON.stringify({
    eventId: event.eventId,
    eventType: event.eventType,
    requestId: event.requestId,
    actorId: event.actorId,
    targetSubject: event.targetSubject,
    action: event.action,
    occurredAt: event.occurredAt,
    previousStatus: event.previousStatus ?? null,
    nextStatus: event.nextStatus ?? null,
    reason: event.reason ?? null
  });
}

function hashEvent(event: PrincipalLifecycleAuditEvent, previousHash: string): string {
  return createHash("sha256").update(previousHash).update("\n").update(canonicalEvent(event)).digest("hex");
}

/** Append-only local principal lifecycle audit with a tamper-evident SHA-256 chain. */
export class SqlitePrincipalLifecycleAuditSink implements PrincipalLifecycleAuditSink {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(filePath: string) {
    if (!validText(filePath)) throw new Error("principal_lifecycle_audit_invalid_path");
    this.db = new DatabaseSync(filePath);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000");
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS ainun_principal_lifecycle_audit (
          event_id TEXT PRIMARY KEY,
          event_type TEXT NOT NULL CHECK (event_type IN (
            'principal.register_requested','principal.registered','principal.register_failed',
            'principal.status_change_requested','principal.status_changed',
            'principal.status_change_failed','principal.operation_denied'
          )),
          request_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          target_subject TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('register','status_change')),
          occurred_at INTEGER NOT NULL,
          previous_status TEXT,
          next_status TEXT,
          reason TEXT,
          event_seq INTEGER NOT NULL UNIQUE,
          previous_hash TEXT NOT NULL,
          event_hash TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ainun_principal_lifecycle_target_idx
          ON ainun_principal_lifecycle_audit(target_subject,event_seq);
        CREATE TRIGGER IF NOT EXISTS ainun_principal_lifecycle_no_update
          BEFORE UPDATE ON ainun_principal_lifecycle_audit
          BEGIN SELECT RAISE(ABORT,'principal_lifecycle_audit_append_only'); END;
        CREATE TRIGGER IF NOT EXISTS ainun_principal_lifecycle_no_delete
          BEFORE DELETE ON ainun_principal_lifecycle_audit
          BEGIN SELECT RAISE(ABORT,'principal_lifecycle_audit_append_only'); END;
      `);
      const integrity = this.verifyAuditChainNow();
      if (!integrity.valid) throw new Error("principal_lifecycle_audit_integrity_failed");
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private verifyAuditChainNow(): PrincipalLifecycleAuditChainVerification {
    const rows = this.db.prepare(
      "SELECT * FROM ainun_principal_lifecycle_audit ORDER BY event_seq"
    ).all() as unknown as StoredChainEvent[];
    let previousHash = GENESIS_HASH;
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      const event = fromRow(row);
      if (row.event_seq !== index + 1) {
        return { valid: false, eventCount: index, lastHash: previousHash, failingEventId: event.eventId, reason: "sequence_mismatch" };
      }
      if (row.previous_hash !== previousHash) {
        return { valid: false, eventCount: index, lastHash: previousHash, failingEventId: event.eventId, reason: "previous_hash_mismatch" };
      }
      const expected = hashEvent(event, previousHash);
      if (row.event_hash !== expected) {
        return { valid: false, eventCount: index, lastHash: previousHash, failingEventId: event.eventId, reason: "event_hash_mismatch" };
      }
      previousHash = expected;
    }
    return { valid: true, eventCount: rows.length, lastHash: previousHash };
  }

  async verifyAuditChain(): Promise<PrincipalLifecycleAuditChainVerification> {
    if (this.closed) throw new Error("principal_lifecycle_audit_closed");
    return this.verifyAuditChainNow();
  }

  async append(event: PrincipalLifecycleAuditEvent): Promise<void> {
    if (this.closed) throw new Error("principal_lifecycle_audit_closed");
    if (!validText(event.eventId) || !validText(event.requestId) ||
        !validText(event.actorId) || !validText(event.targetSubject) ||
        !Number.isFinite(event.occurredAt) || event.occurredAt < 0) {
      throw new Error("principal_lifecycle_audit_event_invalid");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const integrity = this.verifyAuditChainNow();
      if (!integrity.valid) throw new Error("principal_lifecycle_audit_integrity_failed");
      const sequence = integrity.eventCount + 1;
      const previousHash = integrity.lastHash;
      const eventHash = hashEvent(event, previousHash);
      this.db.prepare(`
        INSERT INTO ainun_principal_lifecycle_audit
          (event_id,event_type,request_id,actor_id,target_subject,action,occurred_at,
           previous_status,next_status,reason,event_seq,previous_hash,event_hash)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        event.eventId,event.eventType,event.requestId,event.actorId,event.targetSubject,
        event.action,event.occurredAt,event.previousStatus ?? null,event.nextStatus ?? null,
        event.reason ?? null,sequence,previousHash,eventHash
      );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      if (error instanceof Error && error.message === "principal_lifecycle_audit_integrity_failed") throw error;
      throw new Error("principal_lifecycle_audit_write_failed");
    }
  }

  async listEvents(targetSubject?: string): Promise<readonly PrincipalLifecycleAuditEvent[]> {
    if (this.closed) throw new Error("principal_lifecycle_audit_closed");
    const rows = (validText(targetSubject)
      ? this.db.prepare("SELECT * FROM ainun_principal_lifecycle_audit WHERE target_subject=? ORDER BY event_seq").all(targetSubject)
      : this.db.prepare("SELECT * FROM ainun_principal_lifecycle_audit ORDER BY event_seq").all()
    ) as unknown as StoredEvent[];
    return rows.map(fromRow);
  }

  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
}
