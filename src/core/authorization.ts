import type {
  AuthorizationRequest,
  Principal,
  PrincipalRole
} from "./identity.ts";

export type AuthorizationDecision =
  | { allowed: true; reason: "role_permission_granted" | "owner_scope_granted" }
  | {
      allowed: false;
      reason:
        | "invalid_principal"
        | "principal_inactive"
        | "permission_denied"
        | "scope_mismatch"
        | "sensitive_action_requires_ceo";
    };

const rolePermissions: Record<PrincipalRole, readonly string[]> = {
  ceo: [
    "task:create", "task:read", "task:cancel", "run:read", "run:execute:approved",
    "audit:read", "audit:append", "repository:write", "deployment:execute",
    "provider:configure", "identity:manage", "governance:approve", "memory:read:scoped"
  ],
  operator: [
    "task:create",
    "task:read",
    "task:cancel",
    "run:read",
    "audit:read"
  ],
  agent: ["task:read:assigned", "run:update:assigned", "memory:read:scoped"],
  service: ["task:create:service", "run:execute:approved", "audit:append"],
  "faber-authority": ["worldstate:decide", "worldstate:read"]
};

const valid = (value: string): boolean => value.trim().length > 0;

/**
 * Server-side RBAC + resource-scope check.
 * Principal claims are trusted only when supplied by a future verified auth adapter.
 * No request payload is allowed to assign roles or construct a trusted Principal.
 */
export function authorize(
  principal: Principal,
  request: AuthorizationRequest
): AuthorizationDecision {
  if (
    !valid(principal.subject) ||
    !valid(principal.issuer) ||
    !valid(request.permission) ||
    !valid(request.resource.ownerId) ||
    !valid(request.resource.moduleId) ||
    principal.roles.length === 0
  ) {
    return { allowed: false, reason: "invalid_principal" };
  }

  if (principal.status !== "active") {
    return { allowed: false, reason: "principal_inactive" };
  }

  if (principal.roles.includes("ceo") && principal.kind !== "human") {
    return { allowed: false, reason: "invalid_principal" };
  }

  if (principal.roles.includes("faber-authority") && principal.kind !== "service") {
    return { allowed: false, reason: "invalid_principal" };
  }

  // World State decisions belong to FABER, not the AINUN orchestration engine.
  if (
    request.permission === "worldstate:decide" &&
    !principal.roles.includes("faber-authority")
  ) {
    return { allowed: false, reason: "permission_denied" };
  }

  // Critical permissions are never delegated to agents or generic services.
  if (
    request.resource.sensitivity === "critical" &&
    request.permission !== "worldstate:decide" &&
    !principal.roles.includes("ceo")
  ) {
    return { allowed: false, reason: "sensitive_action_requires_ceo" };
  }

  const hasPermission = principal.roles.some((role) => {
    const permissions = rolePermissions[role];
    return permissions.includes(request.permission);
  });

  if (!hasPermission) {
    return { allowed: false, reason: "permission_denied" };
  }

  // User-owned resources are private to their owner unless the principal is CEO.
  if (
    !principal.roles.includes("ceo") &&
    request.resource.ownerType === "user" &&
    request.resource.ownerId !== principal.subject
  ) {
    return { allowed: false, reason: "scope_mismatch" };
  }

  if (
    principal.roles.includes("agent") &&
    request.resource.ownerType === "module" &&
    !(principal.moduleScopes ?? []).includes(request.resource.moduleId)
  ) {
    return { allowed: false, reason: "scope_mismatch" };
  }

  return {
    allowed: true,
    reason:
      request.resource.ownerType === "user" || request.resource.ownerType === "module"
        ? "owner_scope_granted"
        : "role_permission_granted"
  };
}
