/**
 * Identity contracts for the trusted authentication boundary.
 *
 * A Principal must only be constructed from a successfully verified session or
 * service credential by a future identity adapter. Never build it from request
 * body fields, query parameters, or client-provided role claims.
 */
export type PrincipalKind = "human" | "agent" | "service";
export type PrincipalRole =
  | "ceo"
  | "operator"
  | "agent"
  | "service"
  | "faber-authority";

export type Principal = {
  subject: string;
  kind: PrincipalKind;
  roles: readonly PrincipalRole[];
  /** Module identifiers explicitly assigned by trusted server-side policy. */
  moduleScopes?: readonly string[];
  status: "active" | "suspended" | "revoked";
  issuer: string;
};

export type ResourceContext = {
  ownerType: "user" | "module" | "platform" | "system";
  ownerId: string;
  moduleId: string;
  sensitivity: "normal" | "sensitive" | "critical";
};

export type AuthorizationRequest = {
  permission: string;
  resource: ResourceContext;
};
