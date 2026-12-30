import type { AgentRuntime } from "./runtime.ts";
import { findCharacterMasterEntry } from "../registry/character-master.ts";

/**
 * Explicit in-process registry for injected agent runtime adapters.
 * Registration never creates a model connection or changes the master identity catalogue.
 * Only identities classified as living-agent may receive an AI runtime adapter.
 */
export class AgentRuntimeRegistry {
  private readonly runtimes = new Map<string, AgentRuntime>();

  register(runtime: AgentRuntime): void {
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

    this.runtimes.set(agentId, runtime);
  }

  resolve(agentId: string): AgentRuntime | undefined {
    return this.runtimes.get(agentId);
  }

  listRegisteredAgentIds(): readonly string[] {
    return [...this.runtimes.keys()].sort();
  }

  unregister(agentId: string): boolean {
    return this.runtimes.delete(agentId);
  }
}
