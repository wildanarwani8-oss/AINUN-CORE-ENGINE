import { DatabaseSync } from "node:sqlite";
import type { OrchestrationAuditEvent, OrchestrationAuditSink } from "./orchestrator.ts";

type StoredEvent = {
  event_id: string; event_type: OrchestrationAuditEvent["eventType"]; request_id: string;
  task_id: string; actor_id: string; action: string; resource: string; agent_id: string;
  occurred_at: number; run_id: string | null; reason: string | null;
};
function fromRow(row: StoredEvent): OrchestrationAuditEvent {
  return {
    eventId: row.event_id, eventType: row.event_type, requestId: row.request_id,
    taskId: row.task_id, actorId: row.actor_id, action: row.action, resource: row.resource,
    agentId: row.agent_id, occurredAt: row.occurred_at,
    ...(row.run_id === null ? {} : { runId: row.run_id }),
    ...(row.reason === null ? {} : { reason: row.reason })
  };
}
/** Durable local audit sink for Orchestrator lifecycle and policy decisions. */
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
  }
  async append(event: OrchestrationAuditEvent): Promise<void> {
    this.db.prepare(`
      INSERT INTO ainun_orchestration_audit (
        event_id, event_type, request_id, task_id, actor_id, action,
        resource, agent_id, occurred_at, run_id, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(event.eventId, event.eventType, event.requestId, event.taskId, event.actorId,
      event.action, event.resource, event.agentId, event.occurredAt, event.runId ?? null, event.reason ?? null);
  }
  async listEvents(runId?: string): Promise<readonly OrchestrationAuditEvent[]> {
    const rows = (runId
      ? this.db.prepare("SELECT * FROM ainun_orchestration_audit WHERE run_id = ? ORDER BY occurred_at, event_id").all(runId)
      : this.db.prepare("SELECT * FROM ainun_orchestration_audit ORDER BY occurred_at, event_id").all()
    ) as unknown as StoredEvent[];
    return rows.map(fromRow);
  }
  close(): void { this.db.close(); }
}
