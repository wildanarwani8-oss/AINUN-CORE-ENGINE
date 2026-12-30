/**
 * Trusted identity contracts. Principals are created only by verified server-side adapters.
 * Never accept roles or scopes directly from a client request.
 */
export type PrincipalKind = "human" | "agent" | "service";
export type PrincipalRole =
  | "founder"
  | "ceo"
  | "operator"
  | "agent"
  | "service"
  | "faber-authority";

export type Principal = {
  subject: string;
  kind: PrincipalKind;
  roles: readonly PrincipalRole[];
  /** Explicit module assignments from trusted server-side policy. */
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
