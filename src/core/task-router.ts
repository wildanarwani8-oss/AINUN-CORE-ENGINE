import type { OrchestrationRequest, RunRecord } from "./orchestrator.ts";
import type { Orchestrator } from "./orchestrator.ts";
import type { AgentRuntimeRegistry } from "./runtime-registry.ts";

export class AgentRoutingError extends Error {
  readonly code: "agent_runtime_capability_unavailable" | "agent_runtime_capability_ambiguous" | "agent_runtime_capability_mismatch";
  constructor(code: AgentRoutingError["code"]) {
    super(code);
    this.name = "AgentRoutingError";
    this.code = code;
  }
}

/**
 * Routes a task only across explicitly registered runtimes whose trusted
 * configuration declares the requested capability. The selected request still
 * passes through Orchestrator, including identity, authorization, policy,
 * Founder approval, idempotency, audit, and tool capability checks.
 */
export class AgentTaskRouter {
  private readonly orchestrator: Orchestrator;
  private readonly registry: AgentRuntimeRegistry;

  constructor(orchestrator: Orchestrator, registry: AgentRuntimeRegistry) {
    this.orchestrator = orchestrator;
    this.registry = registry;
  }

  canResumeCapability(capability: string, agentId: string): boolean {
    return this.registry.resolve(agentId) !== undefined && this.registry.hasCapability(agentId, capability);
  }

  async execute(capability: string, request: OrchestrationRequest): Promise<RunRecord> {
    let runtime;
    try {
      runtime = request.agentId
        ? this.registry.resolve(request.agentId)
        : this.registry.resolveForCapability(capability);
    } catch (error) {
      if (error instanceof Error && error.message === "agent_runtime_capability_ambiguous") {
        throw new AgentRoutingError("agent_runtime_capability_ambiguous");
      }
      if (error instanceof Error && error.message === "agent_runtime_capability_unavailable") {
        throw new AgentRoutingError("agent_runtime_capability_unavailable");
      }
      if (error instanceof Error && error.message === "invalid_agent_runtime_capability") {
        throw new AgentRoutingError("agent_runtime_capability_unavailable");
      }
      throw error;
    }

    if (!runtime || !this.registry.hasCapability(runtime.agentId, capability)) {
      throw new AgentRoutingError(request.agentId
        ? "agent_runtime_capability_mismatch"
        : "agent_runtime_capability_unavailable");
    }

    return this.orchestrator.execute({ ...request, agentId: runtime.agentId });
  }
}


/**
 * Adapts the task router for workflow execution. Steps without a capability
 * retain the supplied default executor; capability-tagged steps are routed
 * through AgentTaskRouter and its normal Orchestrator safeguards.
 */
export class CapabilityRoutedWorkflowExecutor {
  private readonly fallback: import("./workflow.ts").WorkflowExecutor;
  private readonly router: AgentTaskRouter;

  constructor(fallback: import("./workflow.ts").WorkflowExecutor, router: AgentTaskRouter) {
    this.fallback = fallback;
    this.router = router;
  }

  execute(request: OrchestrationRequest): Promise<RunRecord> {
    return this.fallback.execute(request);
  }

  executeForCapability(capability: string, request: OrchestrationRequest): Promise<RunRecord> {
    return this.router.execute(capability, request);
  }

  canResumeCapability(capability: string, agentId: string): boolean {
    return this.router.canResumeCapability(capability, agentId);
  }
}
