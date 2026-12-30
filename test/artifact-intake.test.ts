import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
