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
        | "founder_authority_required";
    };

const rolePermissions: Record<PrincipalRole, readonly string[]> = {
  // Founder is the highest authority. AINUN's CEO role is intentionally narrower.
  founder: [
    "task:create", "task:read", "task:cancel", "run:read", "run:execute:approved",
    "audit:read", "audit:append", "repository:write", "deployment:execute",
    "provider:configure", "identity:manage", "governance:approve",
    "memory:read:scoped", "founder:manage", "agent:assign"
  ],
  ceo: [
    "task:create", "task:read", "task:cancel", "run:read",
    "agent:assign", "orchestration:manage", "audit:read",
    "memory:read:scoped"
  ],
  operator: ["task:create", "task:read", "task:cancel", "run:read", "audit:read"],
  agent: ["task:read:assigned", "run:update:assigned", "memory:read:scoped"],
  service: ["task:create:service", "run:execute:approved", "audit:append"],
  "faber-authority": ["worldstate:decide", "worldstate:read"]
};

const valid = (value: string): boolean => value.trim().length > 0;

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

  if (principal.roles.includes("founder") && principal.kind !== "human") {
    return { allowed: false, reason: "invalid_principal" };
  }
  if (principal.roles.includes("ceo") && principal.kind !== "agent") {
    return { allowed: false, reason: "invalid_principal" };
  }
  if (principal.roles.includes("faber-authority") && principal.kind !== "service") {
    return { allowed: false, reason: "invalid_principal" };
  }

  // World State decisions remain FABER's authority, not AINUN's CEO authority.
  if (
    request.permission === "worldstate:decide" &&
    !principal.roles.includes("faber-authority")
  ) {
    return { allowed: false, reason: "permission_denied" };
  }

  // Critical resources and privileged platform actions require the Founder.
  const founderOnly =
    request.resource.sensitivity === "critical" ||
    ["repository:write", "deployment:execute", "provider:configure",
      "identity:manage", "governance:approve", "founder:manage"].includes(request.permission);

  if (founderOnly && !principal.roles.includes("founder")) {
    return { allowed: false, reason: "founder_authority_required" };
  }

  const hasPermission = principal.roles.some((role) =>
    rolePermissions[role].includes(request.permission)
  );
  if (!hasPermission) {
    return { allowed: false, reason: "permission_denied" };
  }

  if (
    !principal.roles.includes("founder") &&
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
