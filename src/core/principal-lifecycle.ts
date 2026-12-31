import { randomUUID } from "node:crypto";
import type { Principal, PrincipalRole } from "./identity.ts";
import type { PrincipalStore } from "./sqlite-principal-store.ts";
import type {
  PrincipalLifecycleAuditEvent,
  PrincipalLifecycleAuditSink
} from "./sqlite-principal-lifecycle-audit.ts";

export type PrincipalLifecycleErrorCode =
  | "principal_lifecycle_unauthorized"
  | "principal_lifecycle_request_invalid"
  | "principal_founder_protected"
  | "principal_status_transition_invalid"
  | "principal_lifecycle_audit_unavailable"
  | "principal_lifecycle_operation_failed";

export class PrincipalLifecycleError extends Error {
  readonly code: PrincipalLifecycleErrorCode;
  constructor(code: PrincipalLifecycleErrorCode) {
    super(code);
    this.name = "PrincipalLifecycleError";
    this.code = code;
  }
}

export type PrincipalLifecycleOptions = {
  /** Immutable subject of the Founder provisioned by the trusted bootstrap. */
  founderSubject: string;
  now?: () => number;
  createEventId?: () => string;
};

const validText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const allowedRoles = new Set<PrincipalRole>([
  "founder", "ceo", "operator", "agent", "service", "faber-authority"
]);

function validPrincipalShape(principal: Principal): boolean {
  return !!principal && validText(principal.subject) && validText(principal.issuer) &&
    ["human", "agent", "service"].includes(principal.kind) &&
    ["active", "suspended", "revoked"].includes(principal.status) &&
    Array.isArray(principal.roles) && principal.roles.length > 0 &&
    principal.roles.every(role => allowedRoles.has(role));
}

/**
 * Founder-governed facade for principal provisioning and status changes.
 * The low-level PrincipalStore remains a persistence adapter; callers must
 * expose this service only behind a trusted authenticated server boundary.
 */
export class PrincipalLifecycleService {
  private readonly store: PrincipalStore;
  private readonly audit: PrincipalLifecycleAuditSink;
  private readonly founderSubject: string;
  private readonly now: () => number;
  private readonly createEventId: () => string;

  constructor(
    store: PrincipalStore,
    audit: PrincipalLifecycleAuditSink,
    options: PrincipalLifecycleOptions
  ) {
    if (!validText(options.founderSubject)) {
      throw new PrincipalLifecycleError("principal_lifecycle_request_invalid");
    }
    this.store = store;
    this.audit = audit;
    this.founderSubject = options.founderSubject;
    this.now = options.now ?? Date.now;
    this.createEventId = options.createEventId ?? randomUUID;
  }

  private isFounder(actor: Principal): boolean {
    return !!actor && actor.kind === "human" && actor.status === "active" &&
      actor.subject === this.founderSubject && actor.roles.includes("founder");
  }

  private async append(
    eventType: PrincipalLifecycleAuditEvent["eventType"],
    requestId: string,
    actorId: string,
    targetSubject: string,
    action: PrincipalLifecycleAuditEvent["action"],
    fields: Pick<PrincipalLifecycleAuditEvent, "previousStatus" | "nextStatus" | "reason"> = {}
  ): Promise<void> {
    try {
      await this.audit.append({
        eventId: this.createEventId(), eventType, requestId, actorId, targetSubject,
        action, occurredAt: this.now(), ...fields
      });
    } catch {
      throw new PrincipalLifecycleError("principal_lifecycle_audit_unavailable");
    }
  }

  private async deny(
    requestId: string,
    actorId: string,
    targetSubject: string,
    action: PrincipalLifecycleAuditEvent["action"],
    reason: string,
    code: PrincipalLifecycleErrorCode
  ): Promise<never> {
    await this.append("principal.operation_denied", requestId, actorId, targetSubject, action, { reason });
    throw new PrincipalLifecycleError(code);
  }

  async register(actor: Principal, principal: Principal, requestId: string): Promise<void> {
    if (!validText(requestId) || !validPrincipalShape(principal)) {
      throw new PrincipalLifecycleError("principal_lifecycle_request_invalid");
    }
    const actorId = validText(actor?.subject) ? actor.subject : "unknown";
    if (!this.isFounder(actor)) {
      return this.deny(requestId, actorId, principal.subject, "register", "founder_authority_required", "principal_lifecycle_unauthorized");
    }
    if (principal.subject === this.founderSubject || principal.roles.includes("founder")) {
      return this.deny(requestId, actorId, principal.subject, "register", "founder_identity_is_bootstrap_protected", "principal_founder_protected");
    }

    await this.append("principal.register_requested", requestId, actorId, principal.subject, "register", {
      nextStatus: principal.status
    });
    try {
      await this.store.register(principal);
    } catch {
      await this.append("principal.register_failed", requestId, actorId, principal.subject, "register", {
        nextStatus: principal.status, reason: "principal_store_rejected_registration"
      });
      throw new PrincipalLifecycleError("principal_lifecycle_operation_failed");
    }
    await this.append("principal.registered", requestId, actorId, principal.subject, "register", {
      nextStatus: principal.status
    });
  }

  async setStatus(
    actor: Principal,
    targetSubject: string,
    nextStatus: Principal["status"],
    requestId: string
  ): Promise<boolean> {
    if (!validText(requestId) || !validText(targetSubject) ||
        !["active", "suspended", "revoked"].includes(nextStatus)) {
      throw new PrincipalLifecycleError("principal_lifecycle_request_invalid");
    }
    const actorId = validText(actor?.subject) ? actor.subject : "unknown";
    if (!this.isFounder(actor)) {
      return this.deny(requestId, actorId, targetSubject, "status_change", "founder_authority_required", "principal_lifecycle_unauthorized");
    }
    if (targetSubject === this.founderSubject) {
      return this.deny(requestId, actorId, targetSubject, "status_change", "founder_identity_is_immutable", "principal_founder_protected");
    }

    const current = await this.store.get(targetSubject);
    if (!current) {
      return this.deny(requestId, actorId, targetSubject, "status_change", "principal_not_found", "principal_lifecycle_operation_failed");
    }
    if (current.roles.includes("founder")) {
      return this.deny(requestId, actorId, targetSubject, "status_change", "founder_role_is_immutable", "principal_founder_protected");
    }
    if (current.status === "revoked" ||
        (current.status === "active" && nextStatus === "active") ||
        (current.status === "suspended" && nextStatus === "suspended")) {
      return this.deny(requestId, actorId, targetSubject, "status_change", "status_transition_not_allowed", "principal_status_transition_invalid");
    }

    await this.append("principal.status_change_requested", requestId, actorId, targetSubject, "status_change", {
      previousStatus: current.status, nextStatus
    });
    let changed = false;
    try {
      changed = await this.store.setStatus(targetSubject, nextStatus);
    } catch {
      await this.append("principal.status_change_failed", requestId, actorId, targetSubject, "status_change", {
        previousStatus: current.status, nextStatus, reason: "principal_store_rejected_status_change"
      });
      throw new PrincipalLifecycleError("principal_lifecycle_operation_failed");
    }
    if (!changed) {
      await this.append("principal.status_change_failed", requestId, actorId, targetSubject, "status_change", {
        previousStatus: current.status, nextStatus, reason: "principal_status_not_changed"
      });
      return false;
    }
    await this.append("principal.status_changed", requestId, actorId, targetSubject, "status_change", {
      previousStatus: current.status, nextStatus
    });
    return true;
  }
}
