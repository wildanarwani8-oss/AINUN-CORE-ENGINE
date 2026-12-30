import { randomUUID } from "node:crypto";
import { evaluateCapability, type CapabilityGrant } from "./capability.ts";

export interface CapabilityGrantProvider {
  listActive(now?: number): Promise<readonly CapabilityGrant[]>;
}
export type ToolInvocation = {
  agentId: string; toolId: string; action: string; resource: string;
  input: Readonly<Record<string, unknown>>;
};
export type ToolDefinition = {
  id: string;
  execute(input: Readonly<Record<string, unknown>>): Promise<unknown>;
};
export type ToolAuditEvent = {
  eventId: string;
  eventType: "tool.invocation.denied" | "tool.invocation.started" |
    "tool.invocation.succeeded" | "tool.invocation.failed";
  agentId: string;
  toolId: string;
  action: string;
  resource: string;
  occurredAt: number;
  reason?: string;
};
export interface ToolAuditSink {
  append(event: ToolAuditEvent): Promise<void>;
  listEvents(): Promise<readonly ToolAuditEvent[]>;
}
export type ToolExecutionResult =
  | { ok: true; toolId: string; output: unknown }
  | { ok: false; reason:
      | "invalid_request" | "tool_not_registered" | "capability_missing"
      | "capability_mismatch" | "capability_expired" | "capability_store_unavailable"
      | "tool_audit_unavailable" | "tool_execution_failed" };
const validText = (value: string): boolean =>
  typeof value === "string" && value.trim().length > 0;

/** Capability-gated local gateway with durable, metadata-only audit hooks. */
export class ToolExecutionGateway {
  private readonly grants?: readonly CapabilityGrant[];
  private readonly capabilityProvider?: CapabilityGrantProvider;
  private readonly audit?: ToolAuditSink;
  private readonly tools = new Map<string, ToolDefinition>();
  private readonly now: () => number;

  constructor(
    grantsOrProvider: readonly CapabilityGrant[] | CapabilityGrantProvider,
    now: () => number = Date.now,
    audit?: ToolAuditSink
  ) {
    if (Array.isArray(grantsOrProvider)) {
      this.grants = grantsOrProvider.map((grant) => Object.freeze({ ...grant }));
    } else {
      this.capabilityProvider = grantsOrProvider as CapabilityGrantProvider;
    }
    this.now = now;
    this.audit = audit;
  }

  register(tool: ToolDefinition): void {
    if (!validText(tool.id) || typeof tool.execute !== "function") {
      throw new Error("invalid_tool_definition");
    }
    if (this.tools.has(tool.id)) throw new Error("tool_already_registered");
    this.tools.set(tool.id, tool);
  }

  private async record(
    invocation: ToolInvocation,
    eventType: ToolAuditEvent["eventType"],
    reason?: string
  ): Promise<boolean> {
    if (!this.audit) return true;
    try {
      await this.audit.append({
        eventId: randomUUID(), eventType,
        agentId: invocation.agentId, toolId: invocation.toolId,
        action: invocation.action, resource: invocation.resource,
        occurredAt: this.now(), ...(reason ? { reason } : {})
      });
      return true;
    } catch {
      return false;
    }
  }

  async execute(invocation: ToolInvocation): Promise<ToolExecutionResult> {
    const now = this.now();
    if (
      !validText(invocation.agentId) || !validText(invocation.toolId) ||
      !validText(invocation.action) || !validText(invocation.resource) ||
      !invocation.input || typeof invocation.input !== "object" ||
      Array.isArray(invocation.input) || !Number.isFinite(now)
    ) return { ok: false, reason: "invalid_request" };

    const tool = this.tools.get(invocation.toolId);
    if (!tool) {
      const audited = await this.record(invocation, "tool.invocation.denied", "tool_not_registered");
      return { ok: false, reason: audited ? "tool_not_registered" : "tool_audit_unavailable" };
    }

    let grants: readonly CapabilityGrant[];
    try {
      grants = this.capabilityProvider
        ? await this.capabilityProvider.listActive(now)
        : this.grants ?? [];
    } catch {
      const audited = await this.record(invocation, "tool.invocation.denied", "capability_store_unavailable");
      return { ok: false, reason: audited ? "capability_store_unavailable" : "tool_audit_unavailable" };
    }

    const decision = evaluateCapability(grants, {
      agentId: invocation.agentId, toolId: invocation.toolId,
      action: invocation.action, resource: invocation.resource
    }, now);
    if (!decision.allowed) {
      const reason = decision.reason.replace(
        "invalid_capability_request", "invalid_request"
      ) as "invalid_request" | "capability_missing" | "capability_mismatch" | "capability_expired";
      const audited = await this.record(invocation, "tool.invocation.denied", reason);
      return { ok: false, reason: audited ? reason : "tool_audit_unavailable" };
    }

    // Persist the start event before executing. If audit storage is down, fail closed.
    if (!await this.record(invocation, "tool.invocation.started")) {
      return { ok: false, reason: "tool_audit_unavailable" };
    }

    try {
      const output = await tool.execute(Object.freeze({ ...invocation.input }));
      if (!await this.record(invocation, "tool.invocation.succeeded")) {
        return { ok: false, reason: "tool_audit_unavailable" };
      }
      return { ok: true, toolId: tool.id, output };
    } catch {
      const audited = await this.record(invocation, "tool.invocation.failed", "tool_execution_failed");
      return { ok: false, reason: audited ? "tool_execution_failed" : "tool_audit_unavailable" };
    }
  }
}
