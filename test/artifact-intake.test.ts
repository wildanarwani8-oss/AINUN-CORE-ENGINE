import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ArtifactIntakeService } from "../src/core/artifact-intake.ts";
import { InMemoryArtifactIntakeStore, SqliteArtifactIntakeStore } from "../src/core/artifact-intake-store.ts";
import type { AdmittedArtifact } from "../src/core/artifact-admission.ts";
import type { VerifiedArtifactImport } from "../src/core/artifact-import.ts";

const imported: VerifiedArtifactImport = {
  artifact: {
    schemaVersion: 1, artifactType: "ainun.approved-deliverable", handoffId: "handoff-001",
    payloadDigest: "a".repeat(64), exportedAt: 100,
    payload: {
      schemaVersion: 1, collaborationId: "collab-001", reviewId: "review-001",
      approvedBy: "founder-001", approvedAt: 90,
      participants: [{ participantId: "writer", agentId: "plato", taskIds: ["script"] }],
      outputs: [{ stepId: "script", runId: "run-001", agentId: "plato", output: { script: "approved" } }]
    }
  },
  fileDigest: "b".repeat(64), byteLength: 512, trust: "integrity_verified_untrusted"
};
const admitted: AdmittedArtifact = {
  artifact: imported.artifact, admittedAt: 120, trust: "trusted_local_handoff_match"
};

test("intake performs integrity verification before trusted admission", async () => {
  const calls: string[] = [];
  const service = new ArtifactIntakeService(
    { importFile: async path => { calls.push(`import:${path}`); return imported; } },
    { admit: async value => { calls.push(`admit:${value.artifact.handoffId}`); return admitted; } },
    new InMemoryArtifactIntakeStore(), () => 130
  );
  const result = await service.admitFile("/safe/deliverable.json");
  assert.deepEqual(calls, ["import:/safe/deliverable.json", "admit:handoff-001"]);
  assert.equal(result.admitted.trust, "trusted_local_handoff_match");
  assert.equal(result.fileDigest, imported.fileDigest);
  assert.equal(result.byteLength, 512);
  assert.equal(result.replayed, false);
});

test("integrity failure is audited and trusted admission is not called", async () => {
  const store = new InMemoryArtifactIntakeStore();
  let admissionCalled = false;
  const service = new ArtifactIntakeService(
    { importFile: async () => { throw new Error("private import detail"); } },
    { admit: async () => { admissionCalled = true; return admitted; } },
    store, () => 140
  );
  await assert.rejects(service.admitFile("/untrusted/file.json"), /artifact_intake_integrity_verification_failed/);
  assert.equal(admissionCalled, false);
  const events = await store.listAuditEvents();
  assert.equal(events.length, 1);
  assert.equal(events[0].stage, "integrity_verification");
  assert.equal(events[0].reasonCode, "integrity_verification_failed");
});

test("trusted admission failure is audited without leaking adapter details", async () => {
  const store = new InMemoryArtifactIntakeStore();
  const service = new ArtifactIntakeService(
    { importFile: async () => imported },
    { admit: async () => { throw new Error("secret store detail"); } },
    store, () => 150
  );
  await assert.rejects(service.admitFile("/safe/deliverable.json"), /artifact_intake_trusted_admission_failed/);
  const events = await store.listAuditEvents();
  assert.equal(events[0].stage, "trusted_admission");
  assert.equal(events[0].fileDigest, imported.fileDigest);
  assert.equal(JSON.stringify(events).includes("secret store detail"), false);
});

test("same handoff and file digest are idempotent and recorded as replay", async () => {
  const store = new InMemoryArtifactIntakeStore();
  const service = new ArtifactIntakeService(
    { importFile: async () => imported },
    { admit: async () => admitted },
    store, () => 160
  );
  const first = await service.admitFile("/safe/one.json");
  const second = await service.admitFile("/safe/two.json");
  assert.equal(first.intakeId, second.intakeId);
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.equal(second.admitted.admittedAt, first.admitted.admittedAt);
  const events = await store.listAuditEvents("handoff-001");
  assert.deepEqual(events.map(event => event.eventType), [
    "artifact.intake.admitted", "artifact.intake.replayed"
  ]);
});

test("same handoff with different file bytes fails closed", async () => {
  const store = new InMemoryArtifactIntakeStore();
  const service = new ArtifactIntakeService(
    { importFile: async () => imported },
    { admit: async () => admitted },
    store, () => 170
  );
  await service.admitFile("/safe/one.json");
  const changed = { ...imported, fileDigest: "c".repeat(64) };
  const conflicting = new ArtifactIntakeService(
    { importFile: async () => changed },
    { admit: async () => admitted },
    store, () => 180
  );
  await assert.rejects(conflicting.admitFile("/safe/changed.json"), /artifact_intake_idempotency_conflict/);
});

test("SQLite intake ledger persists receipts and audit events across restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ainun-intake-"));
  const path = join(directory, "intake.sqlite");
  try {
    const store = new SqliteArtifactIntakeStore(path);
    const service = new ArtifactIntakeService(
      { importFile: async () => imported },
      { admit: async () => admitted },
      store, () => 190
    );
    const first = await service.admitFile("/safe/deliverable.json");
    store.close();

    const reopened = new SqliteArtifactIntakeStore(path);
    const replayService = new ArtifactIntakeService(
      { importFile: async () => imported },
      { admit: async () => admitted },
      reopened, () => 200
    );
    const replay = await replayService.admitFile("/safe/deliverable.json");
    assert.equal(replay.intakeId, first.intakeId);
    assert.equal(replay.replayed, true);
    assert.equal((await reopened.listAuditEvents("handoff-001")).length, 2);
    reopened.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("empty paths are rejected before touching import or audit adapters", async () => {
  let importCalled = false;
  const service = new ArtifactIntakeService(
    { importFile: async () => { importCalled = true; return imported; } },
    { admit: async () => admitted }
  );
  await assert.rejects(service.admitFile("  "), /artifact_intake_invalid_path/);
  assert.equal(importCalled, false);
});


test("in-memory intake audit chain verifies after admissions and replay", async () => {
  const store = new InMemoryArtifactIntakeStore();
  const service = new ArtifactIntakeService(
    { importFile: async () => imported }, { admit: async () => admitted }, store, () => 210
  );
  await service.admitFile("/safe/one.json");
  await service.admitFile("/safe/two.json");
  const result = await store.verifyAuditChain();
  assert.equal(result.valid, true);
  assert.equal(result.eventCount, 2);
  assert.equal(result.lastHash.length, 64);
});

test("SQLite audit chain detects event modification and deletion", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ainun-chain-tamper-"));
  const path = join(directory, "intake.sqlite");
  try {
    const store = new SqliteArtifactIntakeStore(path);
    await store.recordRejection({ eventId: "event-a", eventType: "artifact.intake.rejected",
      occurredAt: 10, stage: "integrity_verification", reasonCode: "integrity_verification_failed" });
    await store.recordRejection({ eventId: "event-b", eventType: "artifact.intake.rejected",
      occurredAt: 10, stage: "trusted_admission", reasonCode: "trusted_admission_failed" });
    assert.equal((await store.verifyAuditChain()).valid, true);
    store.close();

    const tamper = new DatabaseSync(path);
    tamper.prepare("UPDATE ainun_artifact_intake_audit SET occurred_at=11 WHERE event_id='event-a'").run();
    tamper.close();
    const reopened = new SqliteArtifactIntakeStore(path);
    const modified = await reopened.verifyAuditChain();
    assert.equal(modified.valid, false);
    assert.equal(modified.reason, "event_hash_mismatch");
    reopened.close();

    const remove = new DatabaseSync(path);
    remove.prepare("DELETE FROM ainun_artifact_intake_audit WHERE event_id='event-a'").run();
    remove.close();
    const afterDelete = new SqliteArtifactIntakeStore(path);
    const deleted = await afterDelete.verifyAuditChain();
    assert.equal(deleted.valid, false);
    assert.equal(deleted.reason, "sequence_mismatch");
    afterDelete.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("CP-31 SQLite audit schema migrates existing events into a deterministic chain", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ainun-chain-migrate-"));
  const path = join(directory, "legacy.sqlite");
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE ainun_artifact_intake_receipts (
        intake_id TEXT PRIMARY KEY, handoff_id TEXT NOT NULL UNIQUE, review_id TEXT NOT NULL,
        collaboration_id TEXT NOT NULL, file_digest TEXT NOT NULL UNIQUE,
        byte_length INTEGER NOT NULL, admitted_at INTEGER NOT NULL
      );
      CREATE TABLE ainun_artifact_intake_audit (
        event_id TEXT PRIMARY KEY, event_type TEXT NOT NULL, occurred_at INTEGER NOT NULL,
        stage TEXT NOT NULL, reason_code TEXT, handoff_id TEXT, review_id TEXT,
        collaboration_id TEXT, file_digest TEXT, byte_length INTEGER, intake_id TEXT
      );
      INSERT INTO ainun_artifact_intake_audit
        (event_id,event_type,occurred_at,stage,reason_code)
        VALUES ('legacy-b','artifact.intake.rejected',50,'integrity_verification','integrity_verification_failed');
      INSERT INTO ainun_artifact_intake_audit
        (event_id,event_type,occurred_at,stage,reason_code)
        VALUES ('legacy-a','artifact.intake.rejected',50,'trusted_admission','trusted_admission_failed');
    `);
    legacy.close();
    const migrated = new SqliteArtifactIntakeStore(path);
    const events = await migrated.listAuditEvents();
    assert.deepEqual(events.map(event => event.eventId), ["legacy-a", "legacy-b"]);
    const result = await migrated.verifyAuditChain();
    assert.equal(result.valid, true);
    assert.equal(result.eventCount, 2);
    migrated.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("CP-33 in-memory ledger refuses writes after audit-chain corruption", async () => {
  const store = new InMemoryArtifactIntakeStore();
  await store.recordRejection({ eventId: "memory-event", eventType: "artifact.intake.rejected",
    occurredAt: 10, stage: "integrity_verification", reasonCode: "integrity_verification_failed" });
  const internals = store as unknown as { entries: Array<{ event: { occurredAt: number } }> };
  internals.entries[0].event.occurredAt = 11;
  await assert.rejects(store.recordRejection({ eventId: "blocked-event", eventType: "artifact.intake.rejected",
    occurredAt: 20, stage: "trusted_admission", reasonCode: "trusted_admission_failed" }),
    /artifact_intake_audit_integrity_failed/);
  assert.equal((await store.listAuditEvents()).length, 1);
});

test("CP-33 intake gate stops import and admission when SQLite audit chain is corrupt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ainun-cp33-gate-"));
  const path = join(directory, "intake.sqlite");
  try {
    const initial = new SqliteArtifactIntakeStore(path);
    await initial.recordRejection({ eventId: "gate-event", eventType: "artifact.intake.rejected",
      occurredAt: 10, stage: "integrity_verification", reasonCode: "integrity_verification_failed" });
    initial.close();

    const tamper = new DatabaseSync(path);
    tamper.prepare("UPDATE ainun_artifact_intake_audit SET occurred_at=11 WHERE event_id='gate-event'").run();
    tamper.close();

    const store = new SqliteArtifactIntakeStore(path);
    let importCalled = false, admissionCalled = false;
    const service = new ArtifactIntakeService(
      { importFile: async () => { importCalled = true; return imported; } },
      { admit: async () => { admissionCalled = true; return admitted; } },
      store, () => 30
    );
    await assert.rejects(service.admitFile("/safe/deliverable.json"), /artifact_intake_audit_integrity_failed/);
    assert.equal(importCalled, false);
    assert.equal(admissionCalled, false);
    assert.equal((await store.listAuditEvents()).length, 1);
    await assert.rejects(store.recordAdmission({ intakeId: "blocked-intake", handoffId: "blocked-handoff",
      reviewId: "blocked-review", collaborationId: "blocked-collaboration", fileDigest: "d".repeat(64),
      byteLength: 512, admittedAt: 35 }), /artifact_intake_audit_integrity_failed/);
    assert.equal(await store.getByHandoffId("blocked-handoff"), undefined);
    await assert.rejects(store.recordRejection({ eventId: "blocked-event", eventType: "artifact.intake.rejected",
      occurredAt: 40, stage: "trusted_admission", reasonCode: "trusted_admission_failed" }),
      /artifact_intake_audit_integrity_failed/);
    assert.equal((await store.listAuditEvents()).length, 1);
    store.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
