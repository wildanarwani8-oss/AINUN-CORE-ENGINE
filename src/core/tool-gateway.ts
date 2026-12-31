import { evaluateCapability, type CapabilityGrant } from "./capability.ts";

export interface CapabilityGrantProvider {
  listActive(now?: number): Promise<readonly CapabilityGrant[]>;
}

export type ToolInvocation = {
  agentId: string;
  toolId: string;
  action: string;
  resource: string;
  input: Readonly<Record<string, unknown>>;
};

export type ToolDefinition = {
  id: string;
  execute(input: Readonly<Record<string, unknown>>): Promise<unknown>;
};

export type ToolExecutionResult =
  | { ok: true; toolId: string; output: unknown }
  | {
      ok: false;
      reason:
        | "invalid_request"
        | "tool_not_registered"
        | "capability_missing"
        | "capability_mismatch"
        | "capability_expired"
        | "capability_store_unavailable"
        | "tool_execution_failed";
    };

const validText = (value: string): boolean =>
  typeof value === "string" && value.trim().length > 0;

/**
 * Local tool gateway. A tool is callable only when an active, exact-match
 * capability exists for agent + tool + action + resource.
 *
 * A persistent provider is queried for every invocation so newly granted,
 * expired, and revoked capabilities take effect without rebuilding the gateway.
 * This gateway never issues grants or replaces identity, task policy, or
 * Founder approval checks. Grants must come from a trusted authority boundary.
 */
export class ToolExecutionGateway {
  private readonly grants?: readonly CapabilityGrant[];
  private readonly capabilityProvider?: CapabilityGrantProvider;
  private readonly tools = new Map<string, ToolDefinition>();
  private readonly now: () => number;

  constructor(
    grantsOrProvider: readonly CapabilityGrant[] | CapabilityGrantProvider,
    now: () => number = Date.now
  ) {
    if (Array.isArray(grantsOrProvider)) {
      this.grants = grantsOrProvider.map((grant) => Object.freeze({ ...grant }));
    } else {
      this.capabilityProvider = grantsOrProvider as CapabilityGrantProvider;
    }
    this.now = now;
  }

  register(tool: ToolDefinition): void {
    if (!validText(tool.id) || typeof tool.execute !== "function") {
      throw new Error("invalid_tool_definition");
    }
    if (this.tools.has(tool.id)) throw new Error("tool_already_registered");
    this.tools.set(tool.id, tool);
  }

  async execute(invocation: ToolInvocation): Promise<ToolExecutionResult> {
    const now = this.now();
    if (
      !validText(invocation.agentId) ||
      !validText(invocation.toolId) ||
      !validText(invocation.action) ||
      !validText(invocation.resource) ||
      !invocation.input ||
      typeof invocation.input !== "object" ||
      Array.isArray(invocation.input) ||
      !Number.isFinite(now)
    ) return { ok: false, reason: "invalid_request" };

    const tool = this.tools.get(invocation.toolId);
    if (!tool) return { ok: false, reason: "tool_not_registered" };

    let grants: readonly CapabilityGrant[];
    try {
      grants = this.capabilityProvider
        ? await this.capabilityProvider.listActive(now)
        : this.grants ?? [];
    } catch {
      // Fail closed: storage errors must never fall back to stale permissions.
      return { ok: false, reason: "capability_store_unavailable" };
    }

    const decision = evaluateCapability(grants, {
      agentId: invocation.agentId,
      toolId: invocation.toolId,
      action: invocation.action,
      resource: invocation.resource
    }, now);

    if (!decision.allowed) {
      return { ok: false, reason: decision.reason.replace(
        "invalid_capability_request", "invalid_request"
      ) as "invalid_request" | "capability_missing" | "capability_mismatch" | "capability_expired" };
    }

    try {
      const output = await tool.execute(Object.freeze({ ...invocation.input }));
      return { ok: true, toolId: tool.id, output };
    } catch {
      // Never expose provider, credential, filesystem, or implementation details.
      return { ok: false, reason: "tool_execution_failed" };
    }
  }
}
