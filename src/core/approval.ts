import { randomUUID } from "node:crypto";
import type { ApprovalGrant, TaskRequest } from "./contracts.ts";
import type { Principal } from "./identity.ts";

/**
 * This verifier must be implemented by a trusted server-side identity adapter.
 * Never pass an unverified client-supplied Principal into this interface.
 */
export interface FounderSessionVerifier {
  verifyFounderSession(sessionCredential: string): Promise<Principal | null>;
}

/**
 * consume() must be atomic in persistent implementations. The in-memory adapter
 * below is suitable only for a single-process MVP and loses approvals on restart.
 */
export interface ApprovalStore {
  put(grant: ApprovalGrant): Promise<void>;
  consume(approvalId: string): Promise<ApprovalGrant | undefined>;
}

export class InMemoryApprovalStore implements ApprovalStore {
  private readonly grants = new Map<string, ApprovalGrant>();

  async put(grant: ApprovalGrant): Promise<void> {
    if (this.grants.has(grant.approvalId)) {
      throw new Error("approval_id_collision");
    }
    this.grants.set(grant.approvalId, Object.freeze({ ...grant }));
  }

  async consume(approvalId: string): Promise<ApprovalGrant | undefined> {
    const grant = this.grants.get(approvalId);
    this.grants.delete(approvalId);
    return grant;
  }
}

export type ApprovalAuditEvent = {
  eventId: string;
  eventType: "approval.issued" | "approval.consumed" | "approval.consume_denied";
  approvalId: string;
  actorId: string;
  taskId: string;
  action: string;
  resource: string;
  requestId: string;
  occurredAt: number;
  founderId?: string;
  reason?: "expired" | "binding_mismatch";
};

export interface ApprovalAuditSink {
  append(event: ApprovalAuditEvent): Promise<void>;
}

export class InMemoryApprovalAuditSink implements ApprovalAuditSink {
  private readonly events: ApprovalAuditEvent[] = [];

  async append(event: ApprovalAuditEvent): Promise<void> {
    this.events.push(Object.freeze({ ...event }));
  }

  snapshot(): readonly ApprovalAuditEvent[] {
    return this.events.map((event) => ({ ...event }));
  }
}

export type ApprovalIssueRequest = {
  task: TaskRequest;
  requestId: string;
  /** Requested lifetime. The service clamps it to 1 second–15 minutes. */
  ttlMs?: number;
};

const verifiedApprovals = new WeakSet<object>();

/** Runtime trust marker: only this module can mark a grant as verified. */
export function isVerifiedApproval(grant: ApprovalGrant): boolean {
  return verifiedApprovals.has(grant);
}

function markVerified(grant: ApprovalGrant): ApprovalGrant {
  const verified = Object.freeze({ ...grant });
  verifiedApprovals.add(verified);
  return verified;
}

function validText(value: string): boolean {
  return value.trim().length > 0;
}

function matchesTask(grant: ApprovalGrant, task: TaskRequest, requestId: string): boolean {
  return (
    grant.actorId === task.actor.id &&
    grant.taskId === task.taskId &&
    grant.action === task.action &&
    grant.resource === task.resource &&
    grant.requestId === requestId
  );
}

export class ApprovalService {
  private readonly verifier: FounderSessionVerifier;
  private readonly store: ApprovalStore;
  private readonly now: () => number;
  private readonly audit: ApprovalAuditSink;

  constructor(
    verifier: FounderSessionVerifier,
    store: ApprovalStore = new InMemoryApprovalStore(),
    now: () => number = Date.now,
    audit: ApprovalAuditSink = new InMemoryApprovalAuditSink()
  ) {
    this.verifier = verifier;
    this.store = store;
    this.now = now;
    this.audit = audit;
  }

  async issue(
    input: ApprovalIssueRequest,
    founderSessionCredential: string
  ): Promise<{ approvalId: string; expiresAt: number }> {
    const { task, requestId } = input;
    if (
      !validText(founderSessionCredential) ||
      !validText(requestId) ||
      !validText(task.taskId) ||
      !validText(task.actor.id) ||
      !validText(task.action) ||
      !validText(task.resource) ||
      !validText(task.idempotencyKey) ||
      task.risk === "low"
    ) {
      throw new Error("invalid_approval_request");
    }

    const founder = await this.verifier.verifyFounderSession(founderSessionCredential);
    if (
      !founder ||
      founder.kind !== "human" ||
      founder.status !== "active" ||
      !founder.roles.includes("founder") ||
      !validText(founder.subject) ||
      !validText(founder.issuer)
    ) {
      throw new Error("founder_verification_failed");
    }

    const requestedTtl = input.ttlMs ?? 5 * 60_000;
    if (!Number.isFinite(requestedTtl) || !Number.isFinite(this.now())) {
      throw new Error("invalid_approval_request");
    }
    const ttl = Math.min(Math.max(requestedTtl, 1_000), 15 * 60_000);
    const expiresAt = this.now() + ttl;
    const grant: ApprovalGrant = {
      approvalId: randomUUID(),
      status: "approved",
      actorId: task.actor.id,
      approvedBy: founder.subject,
      approverRole: "founder",
      taskId: task.taskId,
      action: task.action,
      resource: task.resource,
      requestId,
      expiresAt
    };

    await this.store.put(grant);
    await this.audit.append({
      eventId: randomUUID(),
      eventType: "approval.issued",
      approvalId: grant.approvalId,
      founderId: founder.subject,
      actorId: task.actor.id,
      taskId: task.taskId,
      action: task.action,
      resource: task.resource,
      requestId,
      occurredAt: this.now()
    });
    return { approvalId: grant.approvalId, expiresAt };
  }

  /**
   * Consumes an approval exactly once and only for the exact task binding.
   * A returned grant carries an unforgeable in-process verification marker.
   */
  async consume(
    approvalId: string,
    task: TaskRequest,
    requestId: string
  ): Promise<ApprovalGrant | undefined> {
    if (!validText(approvalId) || !validText(requestId)) return undefined;

    const grant = await this.store.consume(approvalId);
    if (!grant) return undefined;

    const expired = grant.expiresAt <= this.now();
    const bindingMatches = matchesTask(grant, task, requestId);
    if (expired || !bindingMatches) {
      await this.audit.append({
        eventId: randomUUID(),
        eventType: "approval.consume_denied",
        approvalId,
        actorId: task.actor.id,
        taskId: task.taskId,
        action: task.action,
        resource: task.resource,
        requestId,
        occurredAt: this.now(),
        reason: expired ? "expired" : "binding_mismatch"
      });
      return undefined;
    }

    await this.audit.append({
      eventId: randomUUID(),
      eventType: "approval.consumed",
      approvalId,
      founderId: grant.approvedBy,
      actorId: task.actor.id,
      taskId: task.taskId,
      action: task.action,
      resource: task.resource,
      requestId,
      occurredAt: this.now()
    });
    return markVerified(grant);
  }
}
