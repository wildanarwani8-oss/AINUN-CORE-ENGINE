export type CapabilityGrant = {
  grantId: string;
  agentId: string;
  toolId: string;
  action: string;
  resource: string;
  expiresAt: number;
};

export type CapabilityRequest = {
  agentId: string;
  toolId: string;
  action: string;
  resource: string;
};

export type CapabilityDecision =
  | { allowed: true; reason: "capability_granted"; grantId: string }
  | {
      allowed: false;
      reason:
        | "invalid_capability_request"
        | "capability_missing"
        | "capability_mismatch"
        | "capability_expired";
    };

const validText = (value: string): boolean => value.trim().length > 0;

/**
 * Exact-match, time-bounded tool capability check.
 * A role or module assignment alone is not a tool capability grant.
 */
export function evaluateCapability(
  grants: readonly CapabilityGrant[],
  request: CapabilityRequest,
  now = Date.now()
): CapabilityDecision {
  if (
    !validText(request.agentId) ||
    !validText(request.toolId) ||
    !validText(request.action) ||
    !validText(request.resource) ||
    !Number.isFinite(now)
  ) {
    return { allowed: false, reason: "invalid_capability_request" };
  }

  const toolGrants = grants.filter(
    (grant) => grant.agentId === request.agentId && grant.toolId === request.toolId
  );
  if (toolGrants.length === 0) {
    return { allowed: false, reason: "capability_missing" };
  }

  const exactGrants = toolGrants.filter(
    (grant) => grant.action === request.action && grant.resource === request.resource
  );
  if (exactGrants.length === 0) {
    return { allowed: false, reason: "capability_mismatch" };
  }

  const activeGrant = exactGrants.find(
    (grant) => validText(grant.grantId) && grant.expiresAt > now
  );
  if (!activeGrant) {
    return { allowed: false, reason: "capability_expired" };
  }

  return {
    allowed: true,
    reason: "capability_granted",
    grantId: activeGrant.grantId
  };
}
