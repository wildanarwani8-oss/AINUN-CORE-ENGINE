import type { ArtifactAdmissionService, AdmittedArtifact } from "./artifact-admission.ts";
import type { ArtifactImportAdapter, VerifiedArtifactImport } from "./artifact-import.ts";

export type AdmittedArtifactIntake = {
  admitted: AdmittedArtifact;
  fileDigest: string;
  byteLength: number;
};

/**
 * Composes the untrusted file importer with the trusted local admission gate.
 * The file must pass integrity checks first, then match the canonical handoff
 * and current Founder review. This pipeline never executes imported content.
 */
export class ArtifactIntakeService {
  private readonly importer: Pick<ArtifactImportAdapter, "importFile">;
  private readonly admission: Pick<ArtifactAdmissionService, "admit">;

  constructor(
    importer: Pick<ArtifactImportAdapter, "importFile">,
    admission: Pick<ArtifactAdmissionService, "admit">
  ) {
    this.importer = importer;
    this.admission = admission;
  }

  async admitFile(filePath: string): Promise<AdmittedArtifactIntake> {
    if (typeof filePath !== "string" || filePath.trim().length === 0) {
      throw new Error("artifact_intake_invalid_path");
    }

    let imported: VerifiedArtifactImport;
    try {
      imported = await this.importer.importFile(filePath);
    } catch {
      throw new Error("artifact_intake_integrity_verification_failed");
    }

    let admitted: AdmittedArtifact;
    try {
      admitted = await this.admission.admit(imported);
    } catch {
      throw new Error("artifact_intake_trusted_admission_failed");
    }

    return {
      admitted,
      fileDigest: imported.fileDigest,
      byteLength: imported.byteLength
    };
  }
}
