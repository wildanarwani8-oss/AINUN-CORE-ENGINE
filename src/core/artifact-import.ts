import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import type { ApprovedDeliverablePayload } from "./deliverable.ts";
import type { ExportedArtifact } from "./artifact-export.ts";

export type VerifiedArtifactImport = {
  artifact: ExportedArtifact;
  fileDigest: string;
  byteLength: number;
  trust: "integrity_verified_untrusted";
};

const MAX_ARTIFACT_BYTES = 1_048_576;
const MAX_JSON_NODES = 20_000;
const MAX_JSON_DEPTH = 32;

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function validateJsonTree(value: unknown): boolean {
  let nodes = 0;
  const visit = (current: unknown, depth: number): boolean => {
    nodes += 1;
    if (nodes > MAX_JSON_NODES || depth > MAX_JSON_DEPTH) return false;
    if (current === null || typeof current === "string" || typeof current === "boolean") return true;
    if (typeof current === "number") return Number.isFinite(current);
    if (Array.isArray(current)) return current.every(item => visit(item, depth + 1));
    if (!isRecord(current)) return false;
    for (const key of Object.keys(current)) {
      if (key === "__proto__" || key === "prototype" || key === "constructor") return false;
      if (!visit(current[key], depth + 1)) return false;
    }
    return true;
  };
  return visit(value, 0);
}

function isApprovedPayload(value: unknown): value is ApprovedDeliverablePayload {
  if (!isRecord(value) ||
      !hasExactKeys(value, ["schemaVersion", "collaborationId", "reviewId", "approvedBy", "approvedAt", "participants", "outputs"])) {
    return false;
  }
  return value.schemaVersion === 1 &&
    typeof value.collaborationId === "string" && value.collaborationId.length > 0 &&
    typeof value.reviewId === "string" && value.reviewId.length > 0 &&
    typeof value.approvedBy === "string" && value.approvedBy.length > 0 &&
    typeof value.approvedAt === "number" && Number.isSafeInteger(value.approvedAt) && value.approvedAt >= 0 &&
    Array.isArray(value.participants) && Array.isArray(value.outputs) &&
    value.outputs.length > 0;
}

/**
 * Reads and validates a local CP-27 artifact without executing or trusting its contents.
 * A valid digest proves byte integrity only; it does not re-establish Founder authority.
 */
export class ArtifactImportAdapter {
  async importFile(filePath: string): Promise<VerifiedArtifactImport> {
    if (!filePath.trim()) throw new Error("invalid_artifact_import_path");
    let metadata;
    try {
      metadata = await lstat(filePath);
    } catch {
      throw new Error("artifact_import_file_unavailable");
    }
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new Error("artifact_import_requires_regular_file");
    }
    if (metadata.size < 1 || metadata.size > MAX_ARTIFACT_BYTES) {
      throw new Error("artifact_import_size_limit");
    }

    let bytes: Buffer;
    try {
      bytes = await readFile(filePath);
    } catch {
      throw new Error("artifact_import_file_unavailable");
    }
    if (bytes.byteLength > MAX_ARTIFACT_BYTES) throw new Error("artifact_import_size_limit");

    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString("utf8")) as unknown;
    } catch {
      throw new Error("artifact_import_invalid_json");
    }
    if (!isRecord(parsed) ||
        !hasExactKeys(parsed, ["schemaVersion", "artifactType", "handoffId", "payloadDigest", "exportedAt", "payload"])) {
      throw new Error("artifact_import_invalid_envelope");
    }
    if (parsed.schemaVersion !== 1 || parsed.artifactType !== "ainun.approved-deliverable" ||
        typeof parsed.handoffId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(parsed.handoffId) ||
        typeof parsed.payloadDigest !== "string" || !/^[a-f0-9]{64}$/.test(parsed.payloadDigest) ||
        typeof parsed.exportedAt !== "number" || !Number.isSafeInteger(parsed.exportedAt) || parsed.exportedAt < 0) {
      throw new Error("artifact_import_invalid_envelope");
    }
    if (!validateJsonTree(parsed.payload) || !isApprovedPayload(parsed.payload)) {
      throw new Error("artifact_import_invalid_payload");
    }
    if (sha256(JSON.stringify(parsed.payload)) !== parsed.payloadDigest) {
      throw new Error("artifact_import_payload_digest_mismatch");
    }

    return {
      artifact: parsed as unknown as ExportedArtifact,
      fileDigest: sha256(bytes),
      byteLength: bytes.byteLength,
      trust: "integrity_verified_untrusted"
    };
  }
}
