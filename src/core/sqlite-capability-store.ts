import { DatabaseSync } from "node:sqlite";
import type { CapabilityGrant } from "./capability.ts";

export type StoredCapabilityGrant = CapabilityGrant & { revokedAt?: number };
export interface CapabilityStore {
  put(grant: CapabilityGrant): Promise<void>;
  get(grantId: string): Promise<StoredCapabilityGrant | undefined>;
  listActive(now?: number): Promise<readonly CapabilityGrant[]>;
  revoke(grantId: string, revokedAt?: number): Promise<boolean>;
}
type GrantRow = {
  grant_id: string; agent_id: string; tool_id: string; action: string;
  resource: string; expires_at: number; revoked_at: number | null;
};
const validText = (value: string): boolean =>
  typeof value === "string" && value.trim().length > 0;
function fromRow(row: GrantRow): StoredCapabilityGrant {
  return {
    grantId: row.grant_id, agentId: row.agent_id, toolId: row.tool_id,
    action: row.action, resource: row.resource, expiresAt: row.expires_at,
    ...(row.revoked_at === null ? {} : { revokedAt: row.revoked_at })
  };
}

/** Durable local capability storage. It never issues or approves grants. */
export class SqliteCapabilityStore implements CapabilityStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(filePath: string) {
    if (!validText(filePath)) throw new Error("capability_store_invalid_path");
    this.db = new DatabaseSync(filePath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ainun_capability_grants (
        grant_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, tool_id TEXT NOT NULL,
        action TEXT NOT NULL, resource TEXT NOT NULL, expires_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS ainun_capability_scope_idx
        ON ainun_capability_grants(agent_id, tool_id, action, resource);
      CREATE INDEX IF NOT EXISTS ainun_capability_expiry_idx
        ON ainun_capability_grants(expires_at);
    `);
  }

  async put(grant: CapabilityGrant): Promise<void> {
    if (!validText(grant.grantId) || !validText(grant.agentId) ||
      !validText(grant.toolId) || !validText(grant.action) ||
      !validText(grant.resource) || !Number.isSafeInteger(grant.expiresAt)) {
      throw new Error("capability_grant_invalid");
    }
    try {
      this.db.prepare(`
        INSERT INTO ainun_capability_grants
          (grant_id, agent_id, tool_id, action, resource, expires_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL)
      `).run(grant.grantId, grant.agentId, grant.toolId, grant.action,
        grant.resource, grant.expiresAt);
    } catch { throw new Error("capability_grant_id_collision"); }
  }

  async get(grantId: string): Promise<StoredCapabilityGrant | undefined> {
    if (!validText(grantId)) return undefined;
    const row = this.db.prepare(
      "SELECT * FROM ainun_capability_grants WHERE grant_id = ?"
    ).get(grantId) as unknown as GrantRow | undefined;
    return row ? fromRow(row) : undefined;
  }

  async listActive(now = Date.now()): Promise<readonly CapabilityGrant[]> {
    if (!Number.isFinite(now)) throw new Error("capability_store_invalid_time");
    const rows = this.db.prepare(`
      SELECT * FROM ainun_capability_grants
      WHERE revoked_at IS NULL AND expires_at > ? ORDER BY rowid
    `).all(now) as unknown as GrantRow[];
    return rows.map((row) => ({
      grantId: row.grant_id, agentId: row.agent_id, toolId: row.tool_id,
      action: row.action, resource: row.resource, expiresAt: row.expires_at
    }));
  }

  async revoke(grantId: string, revokedAt = Date.now()): Promise<boolean> {
    if (!validText(grantId) || !Number.isSafeInteger(revokedAt)) return false;
    const result = this.db.prepare(`
      UPDATE ainun_capability_grants SET revoked_at = ?
      WHERE grant_id = ? AND revoked_at IS NULL
    `).run(revokedAt, grantId);
    return Number(result.changes) === 1;
  }

  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
}
