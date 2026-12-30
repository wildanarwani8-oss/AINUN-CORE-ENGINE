import test from "node:test";
import assert from "node:assert/strict";
import { evaluateCapability } from "../src/core/capability.ts";
import type { CapabilityGrant } from "../src/core/capability.ts";

const grant: CapabilityGrant = {
  grantId: "grant-001",
  agentId: "plato",
  toolId: "github.read",
  action: "repository.read",
  resource: "repo:LYCEUM-IX-V2",
  expiresAt: 10_000
};
const request = {
  agentId: "plato",
  toolId: "github.read",
  action: "repository.read",
  resource: "repo:LYCEUM-IX-V2"
};

test("capability gate allows an exact, unexpired scope", () => {
  assert.deepEqual(evaluateCapability([grant], request, 1_000), {
    allowed: true,
    reason: "capability_granted",
    grantId: "grant-001"
  });
});

test("capability gate denies a missing agent and tool grant", () => {
  assert.deepEqual(evaluateCapability([grant], { ...request, toolId: "shell.exec" }, 1_000), {
    allowed: false,
    reason: "capability_missing"
  });
});

test("capability gate denies action or resource scope mismatch", () => {
  assert.deepEqual(evaluateCapability([grant], { ...request, action: "repository.write" }, 1_000), {
    allowed: false,
    reason: "capability_mismatch"
  });
  assert.deepEqual(evaluateCapability([grant], { ...request, resource: "repo:other" }, 1_000), {
    allowed: false,
    reason: "capability_mismatch"
  });
});

test("capability gate denies expired grants", () => {
  assert.deepEqual(evaluateCapability([grant], request, 10_000), {
    allowed: false,
    reason: "capability_expired"
  });
});

test("capability gate rejects a grant issued to another agent", () => {
  assert.deepEqual(evaluateCapability([grant], { ...request, agentId: "socrates" }, 1_000), {
    allowed: false,
    reason: "capability_missing"
  });
});

test("capability gate rejects malformed requests", () => {
  assert.deepEqual(evaluateCapability([grant], { ...request, resource: " " }, 1_000), {
    allowed: false,
    reason: "invalid_capability_request"
  });
});
