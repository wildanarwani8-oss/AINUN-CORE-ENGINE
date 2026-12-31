import type { Principal } from "./identity.ts";

/**
 * Claims returned only after a trusted adapter has cryptographically verified
 * the mobile bearer credential (signature, algorithm and key selection).
 * Roles and module scopes are deliberately absent: they come from the server.
 */
export type VerifiedMobileTokenClaims = {
  subject: string;
  issuer: string;
  audience: string | readonly string[];
  issuedAt: number;
  expiresAt: number;
  notBefore?: number;
  tokenId: string;
};

export interface MobileTokenVerifier {
  /** Must verify signature and token algorithm before returning claims. */
  verify(token: string): Promise<VerifiedMobileTokenClaims | null>;
}

export interface MobilePrincipalDirectory {
  /** Resolve roles, status and module scopes from trusted server-side records. */
  findHumanPrincipal(subject: string): Promise<Principal | undefined>;
}

export type MobileIdentityErrorCode =
  | "mobile_credential_missing"
  | "mobile_credential_invalid"
  | "mobile_credential_expired"
  | "mobile_credential_not_yet_valid"
  | "mobile_credential_issuer_invalid"
  | "mobile_credential_audience_invalid"
  | "mobile_principal_not_found"
  | "mobile_principal_inactive"
  | "mobile_principal_invalid";

export class MobileIdentityError extends Error {
  readonly code: MobileIdentityErrorCode;

  constructor(code: MobileIdentityErrorCode) {
    super(code);
    this.name = "MobileIdentityError";
    this.code = code;
  }
}

export type MobileIdentityOptions = {
  issuer: string;
  audience: string;
  now?: () => number;
  clockSkewMs?: number;
};

const validText = (value: string): boolean => value.trim().length > 0;
const validTimestamp = (value: number): boolean => Number.isFinite(value) && value >= 0;

/**
 * Native-mobile identity boundary.
 *
 * This service does not issue tokens or implement a provider. A production
 * adapter must verify the credential cryptographically; this service then
 * resolves authorization attributes from the trusted server-side directory.
 */
export class MobileIdentityService {
  private readonly verifier: MobileTokenVerifier;
  private readonly directory: MobilePrincipalDirectory;
  private readonly issuer: string;
  private readonly audience: string;
  private readonly now: () => number;
  private readonly clockSkewMs: number;

  constructor(
    verifier: MobileTokenVerifier,
    directory: MobilePrincipalDirectory,
    options: MobileIdentityOptions
  ) {
    if (!validText(options.issuer) || !validText(options.audience)) {
      throw new Error("invalid_mobile_identity_configuration");
    }
    const skew = options.clockSkewMs ?? 30_000;
    if (!Number.isFinite(skew) || skew < 0 || skew > 5 * 60_000) {
      throw new Error("invalid_mobile_identity_configuration");
    }
    this.verifier = verifier;
    this.directory = directory;
    this.issuer = options.issuer;
    this.audience = options.audience;
    this.now = options.now ?? Date.now;
    this.clockSkewMs = skew;
  }

  async authenticate(credential: string): Promise<Principal> {
    if (!validText(credential)) {
      throw new MobileIdentityError("mobile_credential_missing");
    }

    let claims: VerifiedMobileTokenClaims | null;
    try {
      claims = await this.verifier.verify(credential);
    } catch {
      throw new MobileIdentityError("mobile_credential_invalid");
    }
    if (!claims) throw new MobileIdentityError("mobile_credential_invalid");

    if (
      !validText(claims.subject) ||
      !validText(claims.issuer) ||
      !validText(claims.tokenId) ||
      !validTimestamp(claims.issuedAt) ||
      !validTimestamp(claims.expiresAt) ||
      (claims.notBefore !== undefined && !validTimestamp(claims.notBefore)) ||
      (typeof claims.audience === "string"
        ? !validText(claims.audience)
        : claims.audience.length === 0 || claims.audience.some((item) => !validText(item)))
    ) {
      throw new MobileIdentityError("mobile_credential_invalid");
    }

    const now = this.now();
    if (!validTimestamp(now)) throw new MobileIdentityError("mobile_credential_invalid");
    if (claims.issuer !== this.issuer) {
      throw new MobileIdentityError("mobile_credential_issuer_invalid");
    }
    const audiences = typeof claims.audience === "string" ? [claims.audience] : [...claims.audience];
    if (!audiences.includes(this.audience)) {
      throw new MobileIdentityError("mobile_credential_audience_invalid");
    }
    if (claims.issuedAt > now + this.clockSkewMs) {
      throw new MobileIdentityError("mobile_credential_invalid");
    }
    if (claims.notBefore !== undefined && claims.notBefore > now + this.clockSkewMs) {
      throw new MobileIdentityError("mobile_credential_not_yet_valid");
    }
    if (claims.expiresAt <= now - this.clockSkewMs) {
      throw new MobileIdentityError("mobile_credential_expired");
    }

    const principal = await this.directory.findHumanPrincipal(claims.subject);
    if (!principal) throw new MobileIdentityError("mobile_principal_not_found");
    if (principal.status !== "active") {
      throw new MobileIdentityError("mobile_principal_inactive");
    }
    if (
      principal.kind !== "human" ||
      principal.subject !== claims.subject ||
      !validText(principal.issuer) ||
      principal.roles.length === 0
    ) {
      throw new MobileIdentityError("mobile_principal_invalid");
    }

    // Return only server-resolved identity attributes, never token-supplied roles.
    return {
      subject: principal.subject,
      kind: "human",
      roles: [...principal.roles],
      ...(principal.moduleScopes ? { moduleScopes: [...principal.moduleScopes] } : {}),
      status: principal.status,
      issuer: principal.issuer
    };
  }
}
