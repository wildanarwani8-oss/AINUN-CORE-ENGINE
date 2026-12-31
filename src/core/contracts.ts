export type Actor = {
  id: string;
  kind: "human" | "agent" | "service";
};

export type RiskLevel = "low" | "elevated" | "critical";

export type TaskRequest = {
  taskId: string;
  actor: Actor;
  action: string;
  resource: string;
  idempotencyKey: string;
  risk: RiskLevel;
};

export type ApprovalGrant = {
  approvalId: string;
  status: "approved";
  actorId: string;
  /** The human Founder who issued the approval. */
  approvedBy: string;
  approverRole: "founder";
  taskId: string;
  action: string;
  resource: string;
  requestId: string;
  expiresAt: number;
};

export type PolicyDecision =
  | { allowed: true; reason: "policy_allow" | "valid_founder_approval" }
  | { allowed: false; reason: "invalid_request" | "policy_denied" | "approval_required" | "approval_mismatch" | "approval_expired" };

export type RunStatus =
  | "accepted"
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";
