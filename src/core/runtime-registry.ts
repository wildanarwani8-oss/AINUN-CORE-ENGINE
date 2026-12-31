import type { AgentRuntime } from "./runtime.ts";
import { findCharacterMasterEntry } from "../registry/character-master.ts";

/**
 * Explicit in-process registry for injected agent runtime adapters.
 * Capabilities are declared by the trusted runtime configurator; they are not
 * inferred from identity display names or free-form domain descriptions.
 */
export class AgentRuntimeRegistry {
  private readonly runtimes = new Map<string, AgentRuntime>();
  private readonly capabilities = new Map<string, ReadonlySet<string>>();

  register(runtime: AgentRuntime, capabilities: readonly string[] = []): void {
    const agentId = runtime.agentId;
    if (typeof agentId !== "string" || agentId.trim().length === 0) {
      throw new Error("invalid_agent_runtime_identity");
    }

    const identity = findCharacterMasterEntry(agentId);
    if (!identity || identity.kind !== "living-agent" || identity.runtimeStatus === "not_an_ai_agent") {
      throw new Error("agent_runtime_identity_not_allowed");
    }

    if (this.runtimes.has(agentId)) {
      throw new Error("agent_runtime_already_registered");
    }
    if (!Array.isArray(capabilities) || capabilities.some(capability =>
      typeof capability !== "string" || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(capability)
    ) || new Set(capabilities).size !== capabilities.length) {
      throw new Error("invalid_agent_runtime_capabilities");
    }

    this.runtimes.set(agentId, runtime);
    this.capabilities.set(agentId, new Set(capabilities));
  }

  resolve(agentId: string): AgentRuntime | undefined {
    return this.runtimes.get(agentId);
  }

  hasCapability(agentId: string, capability: string): boolean {
    return this.capabilities.get(agentId)?.has(capability) ?? false;
  }

  listCapabilities(agentId: string): readonly string[] {
    return [...(this.capabilities.get(agentId) ?? [])].sort();
  }

  resolveForCapability(capability: string): AgentRuntime {
    if (typeof capability !== "string" || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(capability)) {
      throw new Error("invalid_agent_runtime_capability");
    }
    const matches = [...this.runtimes.values()].filter(runtime => this.hasCapability(runtime.agentId, capability));
    if (matches.length === 0) throw new Error("agent_runtime_capability_unavailable");
    if (matches.length > 1) throw new Error("agent_runtime_capability_ambiguous");
    return matches[0];
  }

  listRegisteredAgentIds(): readonly string[] {
    return [...this.runtimes.keys()].sort();
  }

  unregister(agentId: string): boolean {
    this.capabilities.delete(agentId);
    return this.runtimes.delete(agentId);
  }
}
