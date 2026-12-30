import { DatabaseSync } from "node:sqlite";
import type { ToolAuditEvent, ToolAuditSink } from "./tool-gateway.ts";

type AuditRow = {
  event_id: string; event_type: ToolAuditEvent["eventType"];
  agent_id: string; tool_id: string; action: string; resource: string;
  occurred_at: number; reason: string | null;
};
const validText = (value: string): boolean =>
  typeof value === "string" && value.trim().length > 0;
function fromRow(row: AuditRow): ToolAuditEvent {
  return {
    eventId: row.event_id, eventType: row.event_type,
    agentId: row.agent_id, toolId: row.tool_id, action: row.action,
    resource: row.resource, occurredAt: row.occurred_at,
    ...(row.reason === null ? {} : { reason: row.reason })
  };
}

/** Durable tool audit log. Input payloads, outputs, and secrets are never stored. */
export class SqliteToolAuditSink implements ToolAuditSink {
  private readonly db: DatabaseSync;
  private closed = false;
  constructor(filePath: string) {
    if (!validText(filePath)) throw new Error("tool_audit_invalid_path");
    this.db = new DatabaseSync(filePath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ainun_tool_audit (
        event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL,
        agent_id TEXT NOT NULL, tool_id TEXT NOT NULL, action TEXT NOT NULL,
        resource TEXT NOT NULL, occurred_at INTEGER NOT NULL, reason TEXT
      );
      CREATE INDEX IF NOT EXISTS ainun_tool_audit_time_idx
        ON ainun_tool_audit(occurred_at);
      CREATE INDEX IF NOT EXISTS ainun_tool_audit_tool_idx
        ON ainun_tool_audit(tool_id, occurred_at);
    `);
  }
  async append(event: ToolAuditEvent): Promise<void> {
    if (!validText(event.eventId) || !validText(event.agentId) ||
      !validText(event.toolId) || !validText(event.action) ||
      !validText(event.resource) || !Number.isSafeInteger(event.occurredAt)) {
      throw new Error("tool_audit_event_invalid");
    }
    this.db.prepare(`
      INSERT INTO ainun_tool_audit
        (event_id, event_type, agent_id, tool_id, action, resource, occurred_at, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(event.eventId, event.eventType, event.agentId, event.toolId,
      event.action, event.resource, event.occurredAt, event.reason ?? null);
  }
  async listEvents(): Promise<readonly ToolAuditEvent[]> {
    const rows = this.db.prepare(
      "SELECT * FROM ainun_tool_audit ORDER BY rowid"
    ).all() as unknown as AuditRow[];
    return rows.map(fromRow);
  }
  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
}
