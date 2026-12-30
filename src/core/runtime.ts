/**
 * Provider-neutral boundary for an approved agent execution adapter.
 * Implementations may wrap a local model or an explicitly approved provider.
 * This contract alone does not activate or connect an agent.
 */
export type AgentInvocation = {
  taskId: string;
  runId: string;
  requestId: string;
  agentId: string;
  objective: string;
  input: Readonly<Record<string, unknown>>;
};

export type AgentRuntimeResult = {
  output: unknown;
  metadata?: {
    runtimeId: string;
    modelId?: string;
    durationMs?: number;
  };
};

export interface AgentRuntime {
  readonly agentId: string;
  execute(invocation: AgentInvocation): Promise<AgentRuntimeResult>;
}
