import type { Principal } from "./identity.ts";

/**
 * A local guest is intentionally not a Principal and carries no remote
 * credential, server role, module assignment, or authenticated session.
 */
export type LocalGuestContext = {
  kind: "guest";
  trustBoundary: "local-only";
  subject: "local-guest";
  remoteCredential: null;
};

export function createLocalGuestContext(): LocalGuestContext {
  return {
    kind: "guest",
    trustBoundary: "local-only",
    subject: "local-guest",
    remoteCredential: null
  };
}

/** A local guest can never satisfy the remote human-principal boundary. */
export function isRemoteHumanPrincipal(value: unknown): value is Principal {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<Principal>;
  return candidate.kind === "human" &&
    candidate.status === "active" &&
    typeof candidate.subject === "string" && candidate.subject.trim().length > 0 &&
    typeof candidate.issuer === "string" && candidate.issuer.trim().length > 0 &&
    Array.isArray(candidate.roles) && candidate.roles.length > 0;
}
