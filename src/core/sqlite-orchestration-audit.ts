import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { OrchestrationAuditEvent, OrchestrationAuditSink } from "./orchestrator.ts";

type StoredEvent = {
  event_id: string; event_type: OrchestrationAuditEvent["eventType"]; request_id: string;
  task_id: string; actor_id: string; action: string; resource: string; agent_id: string;
  occurred_at: number; run_id: string | null; reason: string | null;
};
type StoredChainEvent = StoredEvent & {
  event_seq: number | null; previous_hash: string | null; event_hash: string | null;
};
export type OrchestrationAuditChainVerification = {
  valid: boolean; eventCount: number; lastHash: string;
  failingEventId?: string;
  reason?: "sequence_mismatch" | "previous_hash_mismatch" | "event_hash_mismatch";
};
const GENESIS_HASH = "0".repeat(64);

function fromRow(row: StoredEvent): OrchestrationAuditEvent {
  return {
    eventId: row.event_id, eventType: row.event_type, requestId: row.request_id,
    taskId: row.task_id, actorId: row.actor_id, action: row.action, resource: row.resource,
    agentId: row.agent_id, occurredAt: row.occurred_at,
    ...(row.run_id === null ? {} : { runId: row.run_id }),
    ...(row.reason === null ? {} : { reason: row.reason })
  };
}
function canonicalEvent(event: OrchestrationAuditEvent): string {
  return JSON.stringify({
    eventId: event.eventId, eventType: event.eventType, requestId: event.requestId,
    taskId: event.taskId, actorId: event.actorId, action: event.action,
    resource: event.resource, agentId: event.agentId, occurredAt: event.occurredAt,
    runId: event.runId ?? null, reason: event.reason ?? null
  });
}
function hashEvent(event: OrchestrationAuditEvent, previousHash: string): string {
  return createHash("sha256").update(previousHash).update("\n").update(canonicalEvent(event)).digest("hex");
}

/** Durable local audit sink with a tamper-evident SHA-256 event chain. */
export class SqliteOrchestrationAuditSink implements OrchestrationAuditSink {
  private readonly db: DatabaseSync;
  constructor(filePath: string) {
    if (!filePath.trim()) throw new Error("orchestration_audit_invalid_path");
    this.db = new DatabaseSync(filePath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ainun_orchestration_audit (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL CHECK (event_type IN (
          'request.denied','run.accepted','run.queued','run.running','run.succeeded','run.failed'
        )),
        request_id TEXT NOT NULL, task_id TEXT NOT NULL, actor_id TEXT NOT NULL,
        action TEXT NOT NULL, resource TEXT NOT NULL, agent_id TEXT NOT NULL,
        occurred_at INTEGER NOT NULL, run_id TEXT, reason TEXT
      );
      CREATE INDEX IF NOT EXISTS ainun_orchestration_audit_run_id_idx ON ainun_orchestration_audit(run_id);
      CREATE INDEX IF NOT EXISTS ainun_orchestration_audit_request_id_idx ON ainun_orchestration_audit(request_id);
    `);
    this.migrateAuditChain();
  }
  private columns(): Set<string> {
    return new Set((this.db.prepare("PRAGMA table_info(ainun_orchestration_audit)").all() as { name: string }[]).map(row => row.name));
  }
  private migrateAuditChain(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let columns = this.columns();
      if (!columns.has("event_seq")) this.db.exec("ALTER TABLE ainun_orchestration_audit ADD COLUMN event_seq INTEGER");
      columns = this.columns();
      if (!columns.has("previous_hash")) this.db.exec("ALTER TABLE ainun_orchestration_audit ADD COLUMN previous_hash TEXT");
      columns = this.columns();
      if (!columns.has("event_hash")) this.db.exec("ALTER TABLE ainun_orchestration_audit ADD COLUMN event_hash TEXT");
      const rows = this.db.prepare("SELECT * FROM ainun_orchestration_audit ORDER BY occurred_at,event_id").all() as unknown as StoredChainEvent[];
      const pending = rows.filter(row => row.event_seq === null || row.previous_hash === null || row.event_hash === null);
      if (pending.length && pending.length !== rows.length) throw new Error("orchestration_audit_chain_migration_inconsistent");
      if (pending.length) {
        let previousHash = GENESIS_HASH;
        const update = this.db.prepare("UPDATE ainun_orchestration_audit SET event_seq=?,previous_hash=?,event_hash=? WHERE event_id=?");
        rows.forEach((row, index) => {
          const event = fromRow(row);
          const eventHash = hashEvent(event, previousHash);
          update.run(index + 1, previousHash, eventHash, event.eventId);
          previousHash = eventHash;
        });
      }
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS ainun_orchestration_audit_seq_idx ON ainun_orchestration_audit(event_seq)");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      if (error instanceof Error && error.message === "orchestration_audit_chain_migration_inconsistent") throw error;
      throw new Error("orchestration_audit_chain_migration_failed");
    }
  }
  private verifyAuditChainNow(): OrchestrationAuditChainVerification {
    const rows = this.db.prepare("SELECT * FROM ainun_orchestration_audit ORDER BY event_seq").all() as unknown as StoredChainEvent[];
    let previousHash = GENESIS_HASH;
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      const event = fromRow(row);
      if (row.event_seq !== index + 1) return { valid: false, eventCount: index, lastHash: previousHash, failingEventId: event.eventId, reason: "sequence_mismatch" };
      if (row.previous_hash !== previousHash) return { valid: false, eventCount: index, lastHash: previousHash, failingEventId: event.eventId, reason: "previous_hash_mismatch" };
      const expected = hashEvent(event, previousHash);
      if (row.event_hash !== expected) return { valid: false, eventCount: index, lastHash: previousHash, failingEventId: event.eventId, reason: "event_hash_mismatch" };
      previousHash = expected;
    }
    return { valid: true, eventCount: rows.length, lastHash: previousHash };
  }
  async verifyAuditChain(): Promise<OrchestrationAuditChainVerification> {
    return this.verifyAuditChainNow();
  }
  async append(event: OrchestrationAuditEvent): Promise<void> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const integrity = this.verifyAuditChainNow();
      if (!integrity.valid) throw new Error("orchestration_audit_integrity_failed");
      const sequence = integrity.eventCount + 1;
      const previousHash = integrity.lastHash;
      const eventHash = hashEvent(event, previousHash);
      this.db.prepare(`
        INSERT INTO ainun_orchestration_audit (
          event_id,event_type,request_id,task_id,actor_id,action,resource,agent_id,
          occurred_at,run_id,reason,event_seq,previous_hash,event_hash
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(event.eventId,event.eventType,event.requestId,event.taskId,event.actorId,event.action,
        event.resource,event.agentId,event.occurredAt,event.runId ?? null,event.reason ?? null,
        sequence,previousHash,eventHash);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      if (error instanceof Error && error.message === "orchestration_audit_integrity_failed") throw error;
      throw new Error("orchestration_audit_write_failed");
    }
  }
  async listEvents(runId?: string): Promise<readonly OrchestrationAuditEvent[]> {
    const rows = (runId
      ? this.db.prepare("SELECT * FROM ainun_orchestration_audit WHERE run_id = ? ORDER BY event_seq").all(runId)
      : this.db.prepare("SELECT * FROM ainun_orchestration_audit ORDER BY event_seq").all()
    ) as unknown as StoredEvent[];
    return rows.map(fromRow);
  }
  close(): void { this.db.close(); }
}
