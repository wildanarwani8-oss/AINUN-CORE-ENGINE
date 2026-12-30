import test from "node:test";
import assert from "node:assert/strict";
import { ArtifactIntakeService } from "../src/core/artifact-intake.ts";
import type { AdmittedArtifact } from "../src/core/artifact-admission.ts";
import type { VerifiedArtifactImport } from "../src/core/artifact-import.ts";

const imported: VerifiedArtifactImport = {
  artifact: {
    schemaVersion: 1,
    artifactType: "ainun.approved-deliverable",
    handoffId: "handoff-001",
    payloadDigest: "a".repeat(64),
    exportedAt: 100,
    payload: {
      schemaVersion: 1,
      collaborationId: "collab-001",
      reviewId: "review-001",
      approvedBy: "founder-001",
      approvedAt: 90,
      participants: [{ participantId: "writer", agentId: "plato", taskIds: ["script"] }],
      outputs: [{ stepId: "script", runId: "run-001", agentId: "plato", output: { script: "approved" } }]
    }
  },
  fileDigest: "b".repeat(64),
  byteLength: 512,
  trust: "integrity_verified_untrusted"
};

const admitted: AdmittedArtifact = {
  artifact: imported.artifact,
  admittedAt: 120,
  trust: "trusted_local_handoff_match"
};

test("intake verifies file integrity before trusted admission and returns trace metadata", async () => {
  const calls: string[] = [];
  const service = new ArtifactIntakeService(
    { importFile: async path => { calls.push(`import:${path}`); return imported; } },
    { admit: async value => { calls.push(`admit:${value.artifact.handoffId}`); return admitted; } }
  );
  const result = await service.admitFile("/safe/deliverable.json");
  assert.deepEqual(calls, ["import:/safe/deliverable.json", "admit:handoff-001"]);
  assert.equal(result.admitted.trust, "trusted_local_handoff_match");
  assert.equal(result.fileDigest, imported.fileDigest);
  assert.equal(result.byteLength, 512);
});

test("does not call trusted admission when integrity verification fails", async () => {
  let admissionCalled = false;
  const service = new ArtifactIntakeService(
    { importFile: async () => { throw new Error("private import detail"); } },
    { admit: async () => { admissionCalled = true; return admitted; } }
  );
  await assert.rejects(service.admitFile("/untrusted/file.json"),
    /artifact_intake_integrity_verification_failed/);
  assert.equal(admissionCalled, false);
});

test("fails closed when canonical handoff or Founder review admission fails", async () => {
  const service = new ArtifactIntakeService(
    { importFile: async () => imported },
    { admit: async () => { throw new Error("private admission detail"); } }
  );
  await assert.rejects(service.admitFile("/safe/deliverable.json"),
    /artifact_intake_trusted_admission_failed/);
});

test("rejects an empty file path before calling either stage", async () => {
  let importCalled = false;
  const service = new ArtifactIntakeService(
    { importFile: async () => { importCalled = true; return imported; } },
    { admit: async () => admitted }
  );
  await assert.rejects(service.admitFile("  "), /artifact_intake_invalid_path/);
  assert.equal(importCalled, false);
});
