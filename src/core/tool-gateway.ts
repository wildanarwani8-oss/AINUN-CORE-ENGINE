import { evaluateCapability, type CapabilityGrant } from "./capability.ts";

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
        | "tool_execution_failed";
    };

const validText = (value: string): boolean =>
  typeof value === "string" && value.trim().length > 0;

/**
 * Local tool gateway. A tool is callable only when an active, exact-match
 * capability exists for agent + tool + action + resource.
 *
 * This gateway does not issue grants, authenticate principals, or replace
 * task policy / Founder approval checks. Grants must come from a trusted
 * authority boundary outside this class.
 */
export class ToolExecutionGateway {
  private readonly grants: readonly CapabilityGrant[];
  private readonly tools = new Map<string, ToolDefinition>();
  private readonly now: () => number;

  constructor(grants: readonly CapabilityGrant[], now: () => number = Date.now) {
    this.grants = grants.map((grant) => Object.freeze({ ...grant }));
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
    if (
      !validText(invocation.agentId) ||
      !validText(invocation.toolId) ||
      !validText(invocation.action) ||
      !validText(invocation.resource) ||
      !invocation.input ||
      typeof invocation.input !== "object" ||
      Array.isArray(invocation.input) ||
      !Number.isFinite(this.now())
    ) return { ok: false, reason: "invalid_request" };

    const tool = this.tools.get(invocation.toolId);
    if (!tool) return { ok: false, reason: "tool_not_registered" };

    const decision = evaluateCapability(this.grants, {
      agentId: invocation.agentId,
      toolId: invocation.toolId,
      action: invocation.action,
      resource: invocation.resource
    }, this.now());

    if (!decision.allowed) {
      return { ok: false, reason: decision.reason.replace("invalid_capability_request", "invalid_request") as
        | "invalid_request" | "capability_missing" | "capability_mismatch" | "capability_expired" };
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
