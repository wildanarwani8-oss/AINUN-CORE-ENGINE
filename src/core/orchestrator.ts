import { randomUUID } from "node:crypto";
import type { ApprovalGrant, RunStatus, TaskRequest } from "./contracts.ts";
import type { AuthorizationRequest, Principal } from "./identity.ts";
import { authorize } from "./authorization.ts";
import { evaluateTaskPolicy } from "./policy.ts";
import type { AgentInvocation, AgentRuntime, AgentRuntimeResult } from "./runtime.ts";
import type { ToolExecutionGateway } from "./tool-gateway.ts";
import type { AgentRuntimeRegistry } from "./runtime-registry.ts";

export type RunFailure =
  | { code: "runtime_execution_failed"; message: "Agent runtime execution failed."; }
  | { code: "tool_execution_failed"; message: "Tool execution failed."; };
export type RunRecord = {
  runId: string; taskId: string; idempotencyKey: string; actorId: string;
  action: string; resource: string; agentId: string; status: RunStatus;
  createdAt: number; updatedAt: number; result?: AgentRuntimeResult; failure?: RunFailure;
};
export type RunTransitionPatch = { result?: AgentRuntimeResult; failure?: RunFailure; };
export interface RunStore {
  get(runId: string): Promise<RunRecord | undefined>;
  findByIdempotencyKey(key: string): Promise<RunRecord | undefined>;
  create(record: RunRecord): Promise<void>;
  transition(runId: string, next: RunStatus, patch?: RunTransitionPatch): Promise<RunRecord>;
}
const transitions: Record<RunStatus, readonly RunStatus[]> = {
  accepted: ["queued", "failed", "cancelled"], queued: ["running", "failed", "cancelled"],
  running: ["succeeded", "failed", "cancelled"], succeeded: [], failed: [], cancelled: []
};
const validText = (value: string): boolean => value.trim().length > 0;
function copyRun(record: RunRecord): RunRecord { return { ...record }; }

/** In-memory MVP store. It is process-local and is not durable across restarts. */
export class InMemoryRunStore implements RunStore {
  private readonly records = new Map<string, RunRecord>();
  private readonly idempotency = new Map<string, string>();
  async get(runId: string): Promise<RunRecord | undefined> {
    const record = this.records.get(runId); return record ? copyRun(record) : undefined;
  }
  async findByIdempotencyKey(key: string): Promise<RunRecord | undefined> {
    const runId = this.idempotency.get(key); return runId ? this.get(runId) : undefined;
  }
  async create(record: RunRecord): Promise<void> {
    if (this.records.has(record.runId) || this.idempotency.has(record.idempotencyKey)) throw new Error("run_or_idempotency_conflict");
    this.records.set(record.runId, copyRun(record)); this.idempotency.set(record.idempotencyKey, record.runId);
  }
  async transition(runId: string, next: RunStatus, patch: RunTransitionPatch = {}): Promise<RunRecord> {
    const current = this.records.get(runId);
    if (!current) throw new Error("run_not_found");
    if (!transitions[current.status].includes(next)) throw new Error("invalid_run_transition");
    const updated = { ...current, ...patch, status: next, updatedAt: Date.now() };
    this.records.set(runId, updated); return copyRun(updated);
  }
}
export interface ApprovalConsumer {
  consume(approvalId: string, task: TaskRequest, requestId: string): Promise<ApprovalGrant | undefined>;
}
export type OrchestrationAuditEvent = {
  eventId: string;
  eventType: "request.denied" | "run.accepted" | "run.queued" | "run.running" | "run.succeeded" | "run.failed";
  requestId: string; taskId: string; actorId: string; action: string; resource: string;
  agentId: string; occurredAt: number; runId?: string; reason?: string;
};
export interface OrchestrationAuditSink {
  append(event: OrchestrationAuditEvent): Promise<void>;
  listEvents(runId?: string): Promise<readonly OrchestrationAuditEvent[]>;
}
export type OrchestrationRequest = {
  task: TaskRequest; principal: Principal; authorization: AuthorizationRequest;
  /** Optional explicit living-agent selection; resolved only through the injected registry. */
  agentId?: string;
  requestId: string; objective: string; input: Readonly<Record<string, unknown>>;
  approvalId?: string;
  /** When present, execution is routed through the capability-gated tool gateway. */
  tool?: { toolId: string; input: Readonly<Record<string, unknown>> };
};
export class OrchestrationError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = "OrchestrationError"; this.code = code; }
}

/**
 * Provider-neutral orchestration. Tool requests are routed only after identity,
 * authorization, task policy, and Founder-approval checks have succeeded.
 */
export class Orchestrator {
  private readonly runtime: AgentRuntime;
  private readonly approvals?: ApprovalConsumer;
  private readonly store: RunStore;
  private readonly now: () => number;
  private readonly audit?: OrchestrationAuditSink;
  private readonly toolGateway?: ToolExecutionGateway;
  private readonly runtimeRegistry?: AgentRuntimeRegistry;
  constructor(runtime: AgentRuntime, approvals?: ApprovalConsumer, store: RunStore = new InMemoryRunStore(),
    now: () => number = Date.now, audit?: OrchestrationAuditSink, toolGateway?: ToolExecutionGateway,
    runtimeRegistry?: AgentRuntimeRegistry) {
    this.runtime = runtime; this.approvals = approvals; this.store = store;
    this.now = now; this.audit = audit; this.toolGateway = toolGateway; this.runtimeRegistry = runtimeRegistry;
  }
  private async recordEvent(request: OrchestrationRequest, eventType: OrchestrationAuditEvent["eventType"],
    agentId: string, details: { runId?: string; reason?: string } = {}): Promise<void> {
    if (!this.audit) return;
    await this.audit.append({
      eventId: randomUUID(), eventType, requestId: request.requestId, taskId: request.task.taskId,
      actorId: request.task.actor.id, action: request.task.action, resource: request.task.resource,
      agentId, occurredAt: this.now(), ...details
    });
  }
  async execute(request: OrchestrationRequest): Promise<RunRecord> {
    const { task, principal, authorization, requestId, objective, input } = request;
    const selectedAgentId = request.agentId ?? this.runtime.agentId;
    const runtime = this.runtimeRegistry
      ? this.runtimeRegistry.resolve(selectedAgentId)
      : (request.agentId && request.agentId !== this.runtime.agentId ? undefined : this.runtime);
    if (!runtime || runtime.agentId !== selectedAgentId) {
      throw new OrchestrationError("agent_runtime_not_registered");
    }
    if (!validText(requestId) || !validText(objective) || !validText(selectedAgentId) ||
      !validText(task.taskId) || !validText(task.idempotencyKey) ||
      principal.subject !== task.actor.id || principal.kind !== task.actor.kind) {
      throw new OrchestrationError("invalid_or_unverified_actor");
    }
    if (request.tool && (!validText(request.tool.toolId) || !request.tool.input ||
      typeof request.tool.input !== "object" || Array.isArray(request.tool.input))) {
      throw new OrchestrationError("invalid_tool_request");
    }
    if (request.tool && !this.toolGateway) throw new OrchestrationError("tool_gateway_unavailable");

    const existing = await this.store.findByIdempotencyKey(task.idempotencyKey);
    if (existing) {
      if (existing.taskId !== task.taskId || existing.actorId !== task.actor.id ||
        existing.action !== task.action || existing.resource !== task.resource || existing.agentId !== selectedAgentId) {
        throw new OrchestrationError("idempotency_conflict");
      }
      return existing;
    }
    const authorizationDecision = authorize(principal, authorization);
    if (!authorizationDecision.allowed) {
      await this.recordEvent(request, "request.denied", selectedAgentId, { reason: `authorization_${authorizationDecision.reason}` });
      throw new OrchestrationError(`authorization_${authorizationDecision.reason}`);
    }
    let approval: ApprovalGrant | undefined;
    if (request.approvalId && this.approvals) approval = await this.approvals.consume(request.approvalId, task, requestId);
    const policyDecision = evaluateTaskPolicy(task, approval, { requestId, now: this.now() });
    if (!policyDecision.allowed) {
      await this.recordEvent(request, "request.denied", selectedAgentId, { reason: `policy_${policyDecision.reason}` });
      throw new OrchestrationError(`policy_${policyDecision.reason}`);
    }
    const createdAt = this.now();
    const run: RunRecord = {
      runId: randomUUID(), taskId: task.taskId, idempotencyKey: task.idempotencyKey,
      actorId: task.actor.id, action: task.action, resource: task.resource, agentId: selectedAgentId,
      status: "accepted", createdAt, updatedAt: createdAt
    };
    try { await this.store.create(run); } catch {
      const raced = await this.store.findByIdempotencyKey(task.idempotencyKey);
      if (raced && raced.taskId === task.taskId && raced.actorId === task.actor.id &&
        raced.action === task.action && raced.resource === task.resource && raced.agentId === selectedAgentId) return raced;
      throw new OrchestrationError("idempotency_conflict");
    }
    await this.recordEvent(request, "run.accepted", selectedAgentId, { runId: run.runId });
    await this.store.transition(run.runId, "queued");
    await this.recordEvent(request, "run.queued", selectedAgentId, { runId: run.runId });
    await this.store.transition(run.runId, "running");
    await this.recordEvent(request, "run.running", selectedAgentId, { runId: run.runId });

    if (request.tool) {
      try {
        const toolResult = await this.toolGateway!.execute({
          agentId: selectedAgentId, toolId: request.tool.toolId,
          action: task.action, resource: task.resource, input: request.tool.input
        });
        if (!toolResult.ok) {
          const failed = await this.store.transition(run.runId, "failed", {
            failure: { code: "tool_execution_failed", message: "Tool execution failed." }
          });
          await this.recordEvent(request, "run.failed", selectedAgentId, { runId: run.runId, reason: "tool_execution_failed" });
          return failed;
        }
        const completed = await this.store.transition(run.runId, "succeeded", {
          result: { output: toolResult.output, metadata: { runtimeId: "capability-gated-tool-gateway" } }
        });
        await this.recordEvent(request, "run.succeeded", selectedAgentId, { runId: run.runId });
        return completed;
      } catch {
        // A gateway adapter failure must not leave a durable run stuck in "running".
        // Keep internal exception details out of the public run record and audit log.
        const failed = await this.store.transition(run.runId, "failed", {
          failure: { code: "tool_execution_failed", message: "Tool execution failed." }
        });
        await this.recordEvent(request, "run.failed", selectedAgentId, { runId: run.runId, reason: "tool_execution_failed" });
        return failed;
      }
    }

    const invocation: AgentInvocation = {
      taskId: task.taskId, runId: run.runId, requestId, agentId: selectedAgentId, objective, input
    };
    let result: AgentRuntimeResult;
    try {
      result = await runtime.execute(invocation);
    } catch {
      const failed = await this.store.transition(run.runId, "failed", {
        failure: { code: "runtime_execution_failed", message: "Agent runtime execution failed." }
      });
      await this.recordEvent(request, "run.failed", selectedAgentId, { runId: run.runId, reason: "runtime_execution_failed" });
      return failed;
    }
    const completed = await this.store.transition(run.runId, "succeeded", { result });
    await this.recordEvent(request, "run.succeeded", selectedAgentId, { runId: run.runId });
    return completed;
  }
}
