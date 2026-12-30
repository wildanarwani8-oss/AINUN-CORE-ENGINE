import type { Principal } from "./identity.ts";

/**
 * Implement this interface only at a server-side session boundary.
 * The credential must come from the server framework's authenticated session,
 * not from a request body, query string, or client-provided Principal.
 */
export interface ServerSessionVerifier {
  verifySession(sessionCredential: string): Promise<Principal | null>;
}

/**
 * Opaque capability minted by TrustedIdentityAdapter. Its subject is held in
 * a module-private WeakMap, so a structurally similar client object is rejected.
 */
export type VerifiedIdentityContext = Readonly<object>;

const verifiedSubjects = new WeakMap<object, string>();

function validPrincipal(principal: Principal | null): principal is Principal {
  return Boolean(
    principal &&
    typeof principal.subject === "string" && principal.subject.trim().length > 0 &&
    typeof principal.issuer === "string" && principal.issuer.trim().length > 0 &&
    principal.status === "active" &&
    (principal.kind === "human" || principal.kind === "agent" || principal.kind === "service") &&
    Array.isArray(principal.roles)
  );
}

/**
 * Provider-neutral adapter contract. This does not implement authentication:
 * a real server-side verifier must validate session signature, issuer, expiry,
 * revocation, and audience before returning a Principal.
 */
export class TrustedIdentityAdapter {
  private readonly verifier: ServerSessionVerifier;

  constructor(verifier: ServerSessionVerifier) {
    this.verifier = verifier;
  }

  async authenticate(sessionCredential: string): Promise<VerifiedIdentityContext | null> {
    if (typeof sessionCredential !== "string" || sessionCredential.trim().length === 0) {
      return null;
    }

    let principal: Principal | null;
    try {
      principal = await this.verifier.verifySession(sessionCredential);
    } catch {
      return null;
    }
    if (!validPrincipal(principal)) return null;

    const context = Object.freeze({});
    verifiedSubjects.set(context, principal.subject);
    return context;
  }
}

/** Returns a subject only for a context minted by this module in this process. */
export function getVerifiedSubject(context: VerifiedIdentityContext): string | null {
  if (!context || typeof context !== "object") return null;
  return verifiedSubjects.get(context) ?? null;
}

/** Runtime check for contexts minted by TrustedIdentityAdapter. */
export function isVerifiedIdentityContext(context: unknown): context is VerifiedIdentityContext {
  return typeof context === "object" && context !== null && verifiedSubjects.has(context);
}
