import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { ArtifactExportAdapter } from "../src/core/artifact-export.ts";
import { ArtifactImportAdapter } from "../src/core/artifact-import.ts";
import { DeliverableHandoffService, InMemoryDeliverableHandoffStore } from "../src/core/deliverable.ts";
import { FounderReviewService, InMemoryFounderReviewStore } from "../src/core/review.ts";
import type { AgentCollaborationResult } from "../src/core/collaboration.ts";
import type { Principal } from "../src/core/identity.ts";

const founder: Principal = {
  subject: "founder-001", kind: "human", roles: ["founder"],
  status: "active", issuer: "trusted-session-adapter"
};

function collaboration(): AgentCollaborationResult {
  return {
    collaborationId: "collab-import-001",
    participants: [{ participantId: "writer", agentId: "plato", taskIds: ["script"] }],
    workflow: {
      workflowId: "collab-import-001", status: "succeeded",
      steps: [{
        stepId: "script", status: "succeeded",
        run: {
          runId: "run-script", taskId: "script", idempotencyKey: "idem-script",
          actorId: "ainun-core", action: "agent.assign", resource: "module:video",
          agentId: "plato", status: "succeeded", createdAt: 1, updatedAt: 2,
          result: { output: { script: "approved content" } }
        }
      }],
      aggregate: {
        successfulStepCount: 1,
        outputs: [{ stepId: "script", runId: "run-script", agentId: "plato", output: { script: "approved content" } }]
      }
    }
  };
}

async function exportedFile(directory: string): Promise<string> {
  const reviewStore = new InMemoryFounderReviewStore();
  const reviews = new FounderReviewService({
    verifyFounderSession: async credential => credential === "founder-session" ? founder : null
  }, reviewStore, () => 10_000);
  const result = collaboration();
  const submitted = await reviews.submit(result);
  await reviews.decide(submitted.reviewId, "approved", "founder-session");
  const handoffs = new DeliverableHandoffService(reviews, new InMemoryDeliverableHandoffStore(), () => 20_000);
  const record = await handoffs.handoff(submitted.reviewId, result, "ainun-core");
  const receipt = await new ArtifactExportAdapter(handoffs, () => 30_000).export(record.handoffId, directory);
  return receipt.filePath;
}

test("imports a valid exported artifact and marks it integrity-verified but untrusted", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ainun-import-"));
  try {
    const filePath = await exportedFile(directory);
    const result = await new ArtifactImportAdapter().importFile(filePath);
    const bytes = readFileSync(filePath);
    assert.equal(result.trust, "integrity_verified_untrusted");
    assert.equal(result.fileDigest, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(result.byteLength, bytes.byteLength);
    assert.equal(result.artifact.payload.outputs[0].output.script, "approved content");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects modified payload and malformed envelope", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ainun-import-"));
  try {
    const filePath = await exportedFile(directory);
    const original = JSON.parse(readFileSync(filePath, "utf8"));
    original.payload.outputs[0].output.script = "tampered";
    writeFileSync(filePath, JSON.stringify(original));
    await assert.rejects(new ArtifactImportAdapter().importFile(filePath), /artifact_import_payload_digest_mismatch/);
    writeFileSync(filePath, JSON.stringify({ schemaVersion: 1, artifactType: "unknown" }));
    await assert.rejects(new ArtifactImportAdapter().importFile(filePath), /artifact_import_invalid_envelope/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects invalid JSON, oversized files, and symbolic links", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ainun-import-"));
  try {
    const invalid = join(directory, "invalid.json");
    writeFileSync(invalid, "{not-json");
    await assert.rejects(new ArtifactImportAdapter().importFile(invalid), /artifact_import_invalid_json/);
    const oversized = join(directory, "oversized.json");
    writeFileSync(oversized, "x".repeat(1_048_577));
    await assert.rejects(new ArtifactImportAdapter().importFile(oversized), /artifact_import_size_limit/);
    const linkPath = join(directory, "linked.json");
    symlinkSync(invalid, linkPath);
    await assert.rejects(new ArtifactImportAdapter().importFile(linkPath), /artifact_import_requires_regular_file/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects unsafe nested JSON properties and invalid payload structure", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ainun-import-"));
  try {
    const filePath = await exportedFile(directory);
    const original = JSON.parse(readFileSync(filePath, "utf8"));
    original.payload.outputs[0].output.constructor = { polluted: true };
    original.payloadDigest = createHash("sha256").update(JSON.stringify(original.payload)).digest("hex");
    writeFileSync(filePath, JSON.stringify(original));
    await assert.rejects(new ArtifactImportAdapter().importFile(filePath), /artifact_import_invalid_payload/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
