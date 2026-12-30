import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ApprovedDeliverablePayload, DeliverableHandoffService } from "./deliverable.ts";

export type ExportedArtifact = {
  schemaVersion: 1;
  artifactType: "ainun.approved-deliverable";
  handoffId: string;
  payloadDigest: string;
  exportedAt: number;
  payload: ApprovedDeliverablePayload;
};

export type ArtifactExportReceipt = {
  handoffId: string;
  filePath: string;
  payloadDigest: string;
  artifactDigest: string;
  byteLength: number;
  exportedAt: number;
  reused: boolean;
};

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Exports a verified CP-26 handoff as one local JSON artifact.
 * The destination is caller-selected; filenames are derived only from validated handoff IDs.
 */
export class ArtifactExportAdapter {
  private readonly handoffs: Pick<DeliverableHandoffService, "read">;
  private readonly now: () => number;

  constructor(
    handoffs: Pick<DeliverableHandoffService, "read">,
    now: () => number = Date.now
  ) {
    this.handoffs = handoffs;
    this.now = now;
  }

  async export(handoffId: string, outputDirectory: string): Promise<ArtifactExportReceipt> {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(handoffId) || !outputDirectory.trim()) {
      throw new Error("invalid_artifact_export_request");
    }
    const exportedAt = this.now();
    if (!Number.isSafeInteger(exportedAt) || exportedAt < 0) {
      throw new Error("invalid_artifact_export_time");
    }

    const payload = await this.handoffs.read(handoffId);
    const payloadJson = JSON.stringify(payload);
    const payloadDigest = sha256(payloadJson);
    const artifact: ExportedArtifact = {
      schemaVersion: 1,
      artifactType: "ainun.approved-deliverable",
      handoffId,
      payloadDigest,
      exportedAt,
      payload
    };
    const bytes = Buffer.from(JSON.stringify(artifact, null, 2) + "\n", "utf8");
    const artifactDigest = sha256(bytes);

    await mkdir(resolve(outputDirectory), { recursive: true, mode: 0o700 });
    const directory = await realpath(outputDirectory);
    const filePath = join(directory, `${handoffId}.ainun.json`);
    const temporaryPath = join(directory, `.${handoffId}.${randomUUID()}.tmp`);

    try {
      await writeFile(temporaryPath, bytes, { flag: "wx", mode: 0o600 });
      try {
        await link(temporaryPath, filePath);
        return {
          handoffId, filePath, payloadDigest, artifactDigest,
          byteLength: bytes.byteLength, exportedAt, reused: false
        };
      } catch (error) {
        const existing = await readFile(filePath).catch(() => undefined);
        if (!existing || sha256(existing) !== artifactDigest) {
          throw new Error("artifact_export_conflict");
        }
        return {
          handoffId, filePath, payloadDigest, artifactDigest,
          byteLength: existing.byteLength, exportedAt, reused: true
        };
      }
    } finally {
      await unlink(temporaryPath).catch(() => undefined);
    }
  }
}
