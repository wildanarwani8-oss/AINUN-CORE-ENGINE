import type { ApprovalGrant, PolicyDecision, TaskRequest } from "./contracts.ts";

const validText = (value: string): boolean => value.trim().length > 0;

/**
 * Fail-closed authorization boundary.
 * Elevated and critical actions require a CEO approval bound to this exact request.
 * This is an in-memory contract evaluator, not an identity provider or persistent approval store.
 */
export function evaluateTaskPolicy(
  request: TaskRequest,
  approval?: ApprovalGrant,
  now = Date.now()
): PolicyDecision {
  if (
    !validText(request.taskId) ||
    !validText(request.actor.id) ||
    !validText(request.action) ||
    !validText(request.resource) ||
    !validText(request.idempotencyKey)
  ) {
    return { allowed: false, reason: "invalid_request" };
  }

  if (request.risk === "low") {
    return { allowed: true, reason: "policy_allow" };
  }

  if (!approval) {
    return { allowed: false, reason: "approval_required" };
  }

  if (
    approval.status !== "approved" ||
    approval.actorId !== request.actor.id ||
    approval.taskId !== request.taskId ||
    approval.action !== request.action ||
    approval.resource !== request.resource ||
    !validText(approval.requestId)
  ) {
    return { allowed: false, reason: "approval_mismatch" };
  }

  if (approval.expiresAt <= now) {
    return { allowed: false, reason: "approval_expired" };
  }

  return { allowed: true, reason: "valid_ceo_approval" };
}
