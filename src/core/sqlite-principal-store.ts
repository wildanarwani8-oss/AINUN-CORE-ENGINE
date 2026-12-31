import { DatabaseSync } from "node:sqlite";
import type { Principal, PrincipalRole } from "./identity.ts";

export interface PrincipalStore {
  register(principal: Principal): Promise<void>;
  get(subject: string): Promise<Principal | undefined>;
  setStatus(subject: string, status: Principal["status"]): Promise<boolean>;
}

type PrincipalRow = {
  subject: string;
  kind: Principal["kind"];
  roles_json: string;
  module_scopes_json: string | null;
  status: Principal["status"];
  issuer: string;
};

const validText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const allowedRoles = new Set<PrincipalRole>([
  "founder", "ceo", "operator", "agent", "service", "faber-authority"
]);

function validPrincipal(principal: Principal): boolean {
  if (!principal || !validText(principal.subject) || !validText(principal.issuer) ||
      !["human", "agent", "service"].includes(principal.kind) ||
      !["active", "suspended", "revoked"].includes(principal.status) ||
      !Array.isArray(principal.roles) || principal.roles.length === 0 ||
      principal.roles.some(role => !allowedRoles.has(role)) ||
      new Set(principal.roles).size !== principal.roles.length ||
      (principal.moduleScopes !== undefined &&
        (!Array.isArray(principal.moduleScopes) ||
          principal.moduleScopes.some(scope => !validText(scope)) ||
          new Set(principal.moduleScopes).size !== principal.moduleScopes.length))) {
    return false;
  }
  if (principal.roles.includes("founder") && principal.kind !== "human") return false;
  if (principal.roles.includes("ceo") && principal.kind !== "agent") return false;
  if (principal.roles.includes("faber-authority") && principal.kind !== "service") return false;
  return true;
}

function fromRow(row: PrincipalRow): Principal {
  const roles = JSON.parse(row.roles_json) as PrincipalRole[];
  const moduleScopes = row.module_scopes_json === null
    ? undefined
    : JSON.parse(row.module_scopes_json) as string[];
  return {
    subject: row.subject,
    kind: row.kind,
    roles: [...roles],
    ...(moduleScopes === undefined ? {} : { moduleScopes: [...moduleScopes] }),
    status: row.status,
    issuer: row.issuer
  };
}

/**
 * Durable local directory for identities asserted by trusted server-side
 * provisioning. It does not authenticate callers, issue credentials, or
 * authorize actions. The caller owns the database file and its backups.
 */
export class SqlitePrincipalStore implements PrincipalStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(filePath: string) {
    if (!validText(filePath)) throw new Error("principal_store_invalid_path");
    this.db = new DatabaseSync(filePath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ainun_principals (
        subject TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        roles_json TEXT NOT NULL,
        module_scopes_json TEXT,
        status TEXT NOT NULL,
        issuer TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ainun_principal_status_idx
        ON ainun_principals(status);
    `);
  }

  async register(principal: Principal): Promise<void> {
    if (this.closed) throw new Error("principal_store_closed");
    if (!validPrincipal(principal)) throw new Error("principal_invalid");
    try {
      const now = Date.now();
      this.db.prepare(`
        INSERT INTO ainun_principals
          (subject, kind, roles_json, module_scopes_json, status, issuer, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        principal.subject,
        principal.kind,
        JSON.stringify(principal.roles),
        principal.moduleScopes === undefined ? null : JSON.stringify(principal.moduleScopes),
        principal.status,
        principal.issuer,
        now,
        now
      );
    } catch {
      throw new Error("principal_subject_collision");
    }
  }

  async get(subject: string): Promise<Principal | undefined> {
    if (this.closed) throw new Error("principal_store_closed");
    if (!validText(subject)) return undefined;
    const row = this.db.prepare(
      "SELECT * FROM ainun_principals WHERE subject = ?"
    ).get(subject) as unknown as PrincipalRow | undefined;
    return row ? fromRow(row) : undefined;
  }

  async setStatus(subject: string, status: Principal["status"]): Promise<boolean> {
    if (this.closed) throw new Error("principal_store_closed");
    if (!validText(subject) || !["active", "suspended", "revoked"].includes(status)) return false;
    const result = this.db.prepare(`
      UPDATE ainun_principals
      SET status = ?, updated_at = ?
      WHERE subject = ? AND status <> ?
    `).run(status, Date.now(), subject, status);
    return Number(result.changes) === 1;
  }

  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }
}
