import assert from "node:assert/strict";
import test from "node:test";
import { AgentRuntimeRegistry } from "../src/core/runtime-registry.ts";
import type { AgentRuntime } from "../src/core/runtime.ts";

function runtime(agentId: string): AgentRuntime {
  return {
    agentId,
    async execute() {
      return { output: { ok: true }, metadata: { runtimeId: "test-only" } };
    }
  };
}

test("registers and resolves a known living-agent runtime", () => {
  const registry = new AgentRuntimeRegistry();
  const adapter = runtime("robert");
  registry.register(adapter);
  assert.equal(registry.resolve("robert"), adapter);
  assert.deepEqual(registry.listRegisteredAgentIds(), ["robert"]);
});

test("rejects Founder and CEO identities as agent runtimes", () => {
  const registry = new AgentRuntimeRegistry();
  assert.throws(() => registry.register(runtime("founder")), {
    message: "agent_runtime_identity_not_allowed"
  });
  assert.throws(() => registry.register(runtime("ainun-core")), {
    message: "agent_runtime_identity_not_allowed"
  });
});

test("rejects physical characters as agent runtimes", () => {
  const registry = new AgentRuntimeRegistry();
  assert.throws(() => registry.register(runtime("pak-guru-aidan")), {
    message: "agent_runtime_identity_not_allowed"
  });
  assert.throws(() => registry.register(runtime("kristoper-asnawi")), {
    message: "agent_runtime_identity_not_allowed"
  });
  assert.throws(() => registry.register(runtime("asep-sekelekton")), {
    message: "agent_runtime_identity_not_allowed"
  });
});

test("rejects unknown identities and duplicate runtime registration", () => {
  const registry = new AgentRuntimeRegistry();
  assert.throws(() => registry.register(runtime("unknown-agent")), {
    message: "agent_runtime_identity_not_allowed"
  });
  registry.register(runtime("plato"));
  assert.throws(() => registry.register(runtime("plato")), {
    message: "agent_runtime_already_registered"
  });
});

test("supports unregister and clean lookup after removal", () => {
  const registry = new AgentRuntimeRegistry();
  registry.register(runtime("angel"));
  assert.equal(registry.unregister("angel"), true);
  assert.equal(registry.resolve("angel"), undefined);
  assert.equal(registry.unregister("angel"), false);
});
