import test from "node:test";
import assert from "node:assert/strict";
import { ToolExecutionGateway } from "../src/core/tool-gateway.ts";
import type { CapabilityGrant } from "../src/core/capability.ts";

const activeGrant: CapabilityGrant = {
  grantId: "grant-001",
  agentId: "ainun-core",
  toolId: "notes.read",
  action: "read",
  resource: "workspace:project",
  expiresAt: 5_000
};

function gateway(grants: readonly CapabilityGrant[] = [activeGrant]) {
  const instance = new ToolExecutionGateway(grants, () => 1_000);
  return instance;
}

test("executes a registered tool with an exact active capability", async () => {
  const instance = gateway();
  let calls = 0;
  instance.register({
    id: "notes.read",
    execute: async (input) => {
      calls += 1;
      return { title: input.title };
    }
  });

  const result = await instance.execute({
    agentId: "ainun-core",
    toolId: "notes.read",
    action: "read",
    resource: "workspace:project",
    input: { title: "Architecture" }
  });

  assert.deepEqual(result, {
    ok: true,
    toolId: "notes.read",
    output: { title: "Architecture" }
  });
  assert.equal(calls, 1);
});

test("does not execute when capability is missing", async () => {
  const instance = gateway([]);
  let calls = 0;
  instance.register({ id: "notes.read", execute: async () => { calls += 1; } });

  const result = await instance.execute({
    agentId: "ainun-core", toolId: "notes.read", action: "read",
    resource: "workspace:project", input: {}
  });

  assert.deepEqual(result, { ok: false, reason: "capability_missing" });
  assert.equal(calls, 0);
});

test("rejects action and resource mismatches", async () => {
  const instance = gateway();
  let calls = 0;
  instance.register({ id: "notes.read", execute: async () => { calls += 1; } });

  const result = await instance.execute({
    agentId: "ainun-core", toolId: "notes.read", action: "write",
    resource: "workspace:project", input: {}
  });

  assert.deepEqual(result, { ok: false, reason: "capability_mismatch" });
  assert.equal(calls, 0);
});

test("rejects expired capabilities", async () => {
  const instance = gateway([{ ...activeGrant, expiresAt: 1_000 }]);
  instance.register({ id: "notes.read", execute: async () => "should not run" });

  const result = await instance.execute({
    agentId: "ainun-core", toolId: "notes.read", action: "read",
    resource: "workspace:project", input: {}
  });

  assert.deepEqual(result, { ok: false, reason: "capability_expired" });
});

test("does not expose tool implementation errors", async () => {
  const instance = gateway();
  instance.register({
    id: "notes.read",
    execute: async () => { throw new Error("private token and filesystem path"); }
  });

  const result = await instance.execute({
    agentId: "ainun-core", toolId: "notes.read", action: "read",
    resource: "workspace:project", input: {}
  });

  assert.deepEqual(result, { ok: false, reason: "tool_execution_failed" });
  assert.equal(JSON.stringify(result).includes("private token"), false);
});

test("rejects duplicate tool registration and unknown tools", async () => {
  const instance = gateway();
  instance.register({ id: "notes.read", execute: async () => null });
  assert.throws(
    () => instance.register({ id: "notes.read", execute: async () => null }),
    /tool_already_registered/
  );

  const result = await instance.execute({
    agentId: "ainun-core", toolId: "unknown", action: "read",
    resource: "workspace:project", input: {}
  });
  assert.deepEqual(result, { ok: false, reason: "tool_not_registered" });
});

test("rejects malformed invocation before tool execution", async () => {
  const instance = gateway();
  let calls = 0;
  instance.register({ id: "notes.read", execute: async () => { calls += 1; } });

  const result = await instance.execute({
    agentId: " ", toolId: "notes.read", action: "read",
    resource: "workspace:project", input: {}
  });
  assert.deepEqual(result, { ok: false, reason: "invalid_request" });
  assert.equal(calls, 0);
});
