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

export function isLocalGuestContext(value: unknown): value is LocalGuestContext {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<LocalGuestContext>;
  return candidate.kind === "guest" &&
    candidate.trustBoundary === "local-only" &&
    candidate.subject === "local-guest" &&
    candidate.remoteCredential === null;
}
