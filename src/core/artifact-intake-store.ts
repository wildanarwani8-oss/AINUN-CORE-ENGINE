import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { AdmittedArtifact } from "./artifact-admission.ts";

export type ArtifactIntakeReceipt = {
  intakeId: string; handoffId: string; reviewId: string; collaborationId: string;
  fileDigest: string; byteLength: number; admittedAt: number;
};
export type ArtifactIntakeAuditEvent = {
  eventId: string;
  eventType: "artifact.intake.admitted" | "artifact.intake.replayed" | "artifact.intake.rejected";
  occurredAt: number;
  stage: "integrity_verification" | "trusted_admission" | "completed";
  reasonCode?: "integrity_verification_failed" | "trusted_admission_failed";
  handoffId?: string; reviewId?: string; collaborationId?: string;
  fileDigest?: string; byteLength?: number; intakeId?: string;
};
export type AuditChainVerification = {
  valid: boolean; eventCount: number; lastHash: string;
  failingEventId?: string; reason?: "sequence_mismatch" | "previous_hash_mismatch" | "event_hash_mismatch";
};
type ChainEntry = { event: ArtifactIntakeAuditEvent; sequence: number; previousHash: string; eventHash: string };
const GENESIS_HASH = "0".repeat(64);

function copyReceipt(value: ArtifactIntakeReceipt): ArtifactIntakeReceipt { return { ...value }; }
function copyEvent(value: ArtifactIntakeAuditEvent): ArtifactIntakeAuditEvent { return { ...value }; }
function canonicalEvent(event: ArtifactIntakeAuditEvent): string {
  return JSON.stringify({
    eventId: event.eventId, eventType: event.eventType, occurredAt: event.occurredAt,
    stage: event.stage, reasonCode: event.reasonCode ?? null,
    handoffId: event.handoffId ?? null, reviewId: event.reviewId ?? null,
    collaborationId: event.collaborationId ?? null, fileDigest: event.fileDigest ?? null,
    byteLength: event.byteLength ?? null, intakeId: event.intakeId ?? null
  });
}
function hashEvent(event: ArtifactIntakeAuditEvent, previousHash: string): string {
  return createHash("sha256").update(previousHash).update("\n").update(canonicalEvent(event)).digest("hex");
}
export interface ArtifactIntakeStore {
  recordAdmission(receipt: ArtifactIntakeReceipt): Promise<{ receipt: ArtifactIntakeReceipt; replayed: boolean }>;
  recordRejection(event: ArtifactIntakeAuditEvent): Promise<void>;
  getByHandoffId(handoffId: string): Promise<ArtifactIntakeReceipt | undefined>;
  listAuditEvents(handoffId?: string): Promise<readonly ArtifactIntakeAuditEvent[]>;
  verifyAuditChain(): Promise<AuditChainVerification>;
}

export class InMemoryArtifactIntakeStore implements ArtifactIntakeStore {
  private readonly receipts = new Map<string, ArtifactIntakeReceipt>();
  private readonly digestIndex = new Map<string, string>();
  private readonly entries: ChainEntry[] = [];
  private append(event: ArtifactIntakeAuditEvent): void {
    const previousHash = this.entries.at(-1)?.eventHash ?? GENESIS_HASH;
    this.entries.push({ event: copyEvent(event), sequence: this.entries.length + 1,
      previousHash, eventHash: hashEvent(event, previousHash) });
  }
  async recordAdmission(receipt: ArtifactIntakeReceipt): Promise<{ receipt: ArtifactIntakeReceipt; replayed: boolean }> {
    const integrity = this.verifyAuditChainNow();
    if (!integrity.valid) throw new Error("artifact_intake_audit_integrity_failed");
    const byHandoff = this.receipts.get(receipt.handoffId);
    const digestHandoff = this.digestIndex.get(receipt.fileDigest);
    if (byHandoff || digestHandoff) {
      if (!byHandoff || digestHandoff !== receipt.handoffId || byHandoff.fileDigest !== receipt.fileDigest) {
        throw new Error("artifact_intake_idempotency_conflict");
      }
      this.append({ eventId: randomUUID(), eventType: "artifact.intake.replayed", occurredAt: receipt.admittedAt,
        stage: "completed", handoffId: receipt.handoffId, reviewId: receipt.reviewId,
        collaborationId: receipt.collaborationId, fileDigest: receipt.fileDigest,
        byteLength: receipt.byteLength, intakeId: byHandoff.intakeId });
      return { receipt: copyReceipt(byHandoff), replayed: true };
    }
    this.receipts.set(receipt.handoffId, copyReceipt(receipt));
    this.digestIndex.set(receipt.fileDigest, receipt.handoffId);
    this.append({ eventId: randomUUID(), eventType: "artifact.intake.admitted", occurredAt: receipt.admittedAt,
      stage: "completed", handoffId: receipt.handoffId, reviewId: receipt.reviewId,
      collaborationId: receipt.collaborationId, fileDigest: receipt.fileDigest,
      byteLength: receipt.byteLength, intakeId: receipt.intakeId });
    return { receipt: copyReceipt(receipt), replayed: false };
  }
  async recordRejection(event: ArtifactIntakeAuditEvent): Promise<void> {
    const integrity = this.verifyAuditChainNow();
    if (!integrity.valid) throw new Error("artifact_intake_audit_integrity_failed");
    this.append(event);
  }
  async getByHandoffId(handoffId: string): Promise<ArtifactIntakeReceipt | undefined> {
    const value = this.receipts.get(handoffId); return value ? copyReceipt(value) : undefined;
  }
  async listAuditEvents(handoffId?: string): Promise<readonly ArtifactIntakeAuditEvent[]> {
    return this.entries.filter(entry => !handoffId || entry.event.handoffId === handoffId).map(entry => copyEvent(entry.event));
  }
  private verifyAuditChainNow(): AuditChainVerification {
    let previousHash = GENESIS_HASH;
    for (let index = 0; index < this.entries.length; index++) {
      const entry = this.entries[index];
      if (entry.sequence !== index + 1) return { valid: false, eventCount: index, lastHash: previousHash, failingEventId: entry.event.eventId, reason: "sequence_mismatch" };
      if (entry.previousHash !== previousHash) return { valid: false, eventCount: index, lastHash: previousHash, failingEventId: entry.event.eventId, reason: "previous_hash_mismatch" };
      const expected = hashEvent(entry.event, previousHash);
      if (entry.eventHash !== expected) return { valid: false, eventCount: index, lastHash: previousHash, failingEventId: entry.event.eventId, reason: "event_hash_mismatch" };
      previousHash = entry.eventHash;
    }
    return { valid: true, eventCount: this.entries.length, lastHash: previousHash };
  }
  async verifyAuditChain(): Promise<AuditChainVerification> { return this.verifyAuditChainNow(); }
}

/** Durable append-only intake ledger with a tamper-evident SHA-256 audit chain. */
export class SqliteArtifactIntakeStore implements ArtifactIntakeStore {
  private readonly db: DatabaseSync;
  constructor(filePath: string) {
    if (!filePath.trim()) throw new Error("artifact_intake_store_invalid_path");
    this.db = new DatabaseSync(filePath);
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ainun_artifact_intake_receipts (
        intake_id TEXT PRIMARY KEY, handoff_id TEXT NOT NULL UNIQUE, review_id TEXT NOT NULL,
        collaboration_id TEXT NOT NULL, file_digest TEXT NOT NULL UNIQUE,
        byte_length INTEGER NOT NULL CHECK (byte_length > 0), admitted_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ainun_artifact_intake_audit (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL CHECK (event_type IN ('artifact.intake.admitted','artifact.intake.replayed','artifact.intake.rejected')),
        occurred_at INTEGER NOT NULL,
        stage TEXT NOT NULL CHECK (stage IN ('integrity_verification','trusted_admission','completed')),
        reason_code TEXT, handoff_id TEXT, review_id TEXT, collaboration_id TEXT,
        file_digest TEXT, byte_length INTEGER, intake_id TEXT
      );
      CREATE INDEX IF NOT EXISTS ainun_artifact_intake_audit_handoff_idx ON ainun_artifact_intake_audit(handoff_id);
    `);
    this.migrateAuditChain();
  }
  private columns(): Set<string> {
    return new Set((this.db.prepare("PRAGMA table_info(ainun_artifact_intake_audit)").all() as { name: string }[]).map(row => row.name));
  }
  private migrateAuditChain(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let columns = this.columns();
      if (!columns.has("event_seq")) this.db.exec("ALTER TABLE ainun_artifact_intake_audit ADD COLUMN event_seq INTEGER");
      columns = this.columns();
      if (!columns.has("previous_hash")) this.db.exec("ALTER TABLE ainun_artifact_intake_audit ADD COLUMN previous_hash TEXT");
      columns = this.columns();
      if (!columns.has("event_hash")) this.db.exec("ALTER TABLE ainun_artifact_intake_audit ADD COLUMN event_hash TEXT");
      const rows = this.db.prepare("SELECT * FROM ainun_artifact_intake_audit ORDER BY occurred_at,event_id").all() as Record<string, unknown>[];
      const pending = rows.filter(row => row.event_seq === null);
      if (pending.length && pending.length !== rows.length) throw new Error("artifact_intake_chain_migration_inconsistent");
      if (pending.length) {
        let previousHash = GENESIS_HASH;
        const update = this.db.prepare("UPDATE ainun_artifact_intake_audit SET event_seq=?,previous_hash=?,event_hash=? WHERE event_id=?");
        rows.forEach((row, index) => {
          const event = this.mapEvent(row);
          const eventHash = hashEvent(event, previousHash);
          update.run(index + 1, previousHash, eventHash, event.eventId);
          previousHash = eventHash;
        });
      }
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS ainun_artifact_intake_audit_seq_idx ON ainun_artifact_intake_audit(event_seq)");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      if (error instanceof Error && error.message === "artifact_intake_chain_migration_inconsistent") throw error;
      throw new Error("artifact_intake_chain_migration_failed");
    }
  }
  private mapReceipt(row: Record<string, unknown> | undefined): ArtifactIntakeReceipt | undefined {
    if (!row) return undefined;
    return { intakeId: String(row.intake_id), handoffId: String(row.handoff_id),
      reviewId: String(row.review_id), collaborationId: String(row.collaboration_id),
      fileDigest: String(row.file_digest), byteLength: Number(row.byte_length), admittedAt: Number(row.admitted_at) };
  }
  private findByHandoff(handoffId: string): ArtifactIntakeReceipt | undefined {
    return this.mapReceipt(this.db.prepare("SELECT * FROM ainun_artifact_intake_receipts WHERE handoff_id = ?").get(handoffId) as Record<string, unknown> | undefined);
  }
  private findByDigest(fileDigest: string): ArtifactIntakeReceipt | undefined {
    return this.mapReceipt(this.db.prepare("SELECT * FROM ainun_artifact_intake_receipts WHERE file_digest = ?").get(fileDigest) as Record<string, unknown> | undefined);
  }
  private mapEvent(row: Record<string, unknown>): ArtifactIntakeAuditEvent {
    return { eventId: String(row.event_id), eventType: row.event_type as ArtifactIntakeAuditEvent["eventType"],
      occurredAt: Number(row.occurred_at), stage: row.stage as ArtifactIntakeAuditEvent["stage"],
      ...(row.reason_code == null ? {} : { reasonCode: String(row.reason_code) as ArtifactIntakeAuditEvent["reasonCode"] }),
      ...(row.handoff_id == null ? {} : { handoffId: String(row.handoff_id) }),
      ...(row.review_id == null ? {} : { reviewId: String(row.review_id) }),
      ...(row.collaboration_id == null ? {} : { collaborationId: String(row.collaboration_id) }),
      ...(row.file_digest == null ? {} : { fileDigest: String(row.file_digest) }),
      ...(row.byte_length == null ? {} : { byteLength: Number(row.byte_length) }),
      ...(row.intake_id == null ? {} : { intakeId: String(row.intake_id) }) };
  }
  private insertEvent(event: ArtifactIntakeAuditEvent): void {
    const tail = this.db.prepare("SELECT event_seq,event_hash FROM ainun_artifact_intake_audit ORDER BY event_seq DESC LIMIT 1").get() as { event_seq: number; event_hash: string } | undefined;
    const sequence = (tail?.event_seq ?? 0) + 1;
    const previousHash = tail?.event_hash ?? GENESIS_HASH;
    const eventHash = hashEvent(event, previousHash);
    this.db.prepare(`INSERT INTO ainun_artifact_intake_audit
      (event_id,event_type,occurred_at,stage,reason_code,handoff_id,review_id,collaboration_id,file_digest,byte_length,intake_id,event_seq,previous_hash,event_hash)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(event.eventId,event.eventType,event.occurredAt,event.stage,event.reasonCode ?? null,
        event.handoffId ?? null,event.reviewId ?? null,event.collaborationId ?? null,event.fileDigest ?? null,
        event.byteLength ?? null,event.intakeId ?? null,sequence,previousHash,eventHash);
  }
  async recordAdmission(receipt: ArtifactIntakeReceipt): Promise<{ receipt: ArtifactIntakeReceipt; replayed: boolean }> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const integrity = this.verifyAuditChainNow();
      if (!integrity.valid) throw new Error("artifact_intake_audit_integrity_failed");
      const byHandoff = this.findByHandoff(receipt.handoffId), byDigest = this.findByDigest(receipt.fileDigest);
      if (byHandoff || byDigest) {
        if (!byHandoff || !byDigest || byHandoff.intakeId !== byDigest.intakeId || byHandoff.fileDigest !== receipt.fileDigest || byDigest.handoffId !== receipt.handoffId) throw new Error("artifact_intake_idempotency_conflict");
        this.insertEvent({ eventId: randomUUID(), eventType: "artifact.intake.replayed", occurredAt: receipt.admittedAt, stage: "completed",
          handoffId: byHandoff.handoffId, reviewId: byHandoff.reviewId, collaborationId: byHandoff.collaborationId,
          fileDigest: byHandoff.fileDigest, byteLength: byHandoff.byteLength, intakeId: byHandoff.intakeId });
        this.db.exec("COMMIT"); return { receipt: copyReceipt(byHandoff), replayed: true };
      }
      this.db.prepare(`INSERT INTO ainun_artifact_intake_receipts (intake_id,handoff_id,review_id,collaboration_id,file_digest,byte_length,admitted_at) VALUES (?,?,?,?,?,?,?)`)
        .run(receipt.intakeId,receipt.handoffId,receipt.reviewId,receipt.collaborationId,receipt.fileDigest,receipt.byteLength,receipt.admittedAt);
      this.insertEvent({ eventId: randomUUID(), eventType: "artifact.intake.admitted", occurredAt: receipt.admittedAt, stage: "completed",
        handoffId: receipt.handoffId, reviewId: receipt.reviewId, collaborationId: receipt.collaborationId,
        fileDigest: receipt.fileDigest, byteLength: receipt.byteLength, intakeId: receipt.intakeId });
      this.db.exec("COMMIT"); return { receipt: copyReceipt(receipt), replayed: false };
    } catch (error) {
      this.db.exec("ROLLBACK");
      if (error instanceof Error && (error.message === "artifact_intake_idempotency_conflict" || error.message === "artifact_intake_audit_integrity_failed")) throw error;
      throw new Error("artifact_intake_ledger_write_failed");
    }
  }
  async recordRejection(event: ArtifactIntakeAuditEvent): Promise<void> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const integrity = await this.verifyAuditChain();
      if (!integrity.valid) throw new Error("artifact_intake_audit_integrity_failed");
      this.insertEvent(event);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      if (error instanceof Error && error.message === "artifact_intake_audit_integrity_failed") throw error;
      throw new Error("artifact_intake_ledger_write_failed");
    }
  }
  async getByHandoffId(handoffId: string): Promise<ArtifactIntakeReceipt | undefined> { return this.findByHandoff(handoffId); }
  async listAuditEvents(handoffId?: string): Promise<readonly ArtifactIntakeAuditEvent[]> {
    const rows = (handoffId
      ? this.db.prepare("SELECT * FROM ainun_artifact_intake_audit WHERE handoff_id=? ORDER BY event_seq").all(handoffId)
      : this.db.prepare("SELECT * FROM ainun_artifact_intake_audit ORDER BY event_seq").all()) as Record<string, unknown>[];
    return rows.map(row => this.mapEvent(row));
  }
  private verifyAuditChainNow(): AuditChainVerification {
    const rows = this.db.prepare("SELECT * FROM ainun_artifact_intake_audit ORDER BY event_seq").all() as Record<string, unknown>[];
    let previousHash = GENESIS_HASH;
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index], event = this.mapEvent(row);
      if (Number(row.event_seq) !== index + 1) return { valid: false, eventCount: index, lastHash: previousHash, failingEventId: event.eventId, reason: "sequence_mismatch" };
      if (row.previous_hash !== previousHash) return { valid: false, eventCount: index, lastHash: previousHash, failingEventId: event.eventId, reason: "previous_hash_mismatch" };
      const expected = hashEvent(event, previousHash);
      if (row.event_hash !== expected) return { valid: false, eventCount: index, lastHash: previousHash, failingEventId: event.eventId, reason: "event_hash_mismatch" };
      previousHash = String(row.event_hash);
    }
    return { valid: true, eventCount: rows.length, lastHash: previousHash };
  }
  async verifyAuditChain(): Promise<AuditChainVerification> { return this.verifyAuditChainNow(); }
  close(): void { this.db.close(); }
}
