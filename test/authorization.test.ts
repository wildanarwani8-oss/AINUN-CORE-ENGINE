import test from "node:test";
import assert from "node:assert/strict";
import { authorize } from "../src/core/authorization.ts";
import type { AuthorizationRequest, Principal } from "../src/core/identity.ts";

const resource: AuthorizationRequest["resource"] = {
  ownerType: "platform", ownerId: "ainun-platform",
  moduleId: "governance", sensitivity: "normal"
};
const founder: Principal = {
  subject: "founder-001", kind: "human", roles: ["founder"],
  status: "active", issuer: "trusted-session-adapter"
};
const ainunCEO: Principal = {
  subject: "ainun-core", kind: "agent", roles: ["ceo"],
  status: "active", issuer: "trusted-agent-registry"
};
const agent: Principal = {
  subject: "agent-001", kind: "agent", roles: ["agent"],
  moduleScopes: ["agent-001"], status: "active", issuer: "trusted-agent-registry"
};
const faber: Principal = {
  subject: "faber-service", kind: "service", roles: ["faber-authority"],
  status: "active", issuer: "trusted-service-adapter"
};

test("Founder has privileged repository authority", () => {
  assert.equal(authorize(founder, { permission: "repository:write", resource }).allowed, true);
});
test("AINUN CEO can coordinate agents", () => {
  assert.equal(authorize(ainunCEO, { permission: "agent:assign", resource }).allowed, true);
});
test("AINUN CEO cannot use Founder-only repository authority", () => {
  assert.deepEqual(authorize(ainunCEO, { permission: "repository:write", resource }), {
    allowed: false, reason: "founder_authority_required"
  });
});
test("AINUN CEO cannot approve governance as Founder", () => {
  assert.deepEqual(authorize(ainunCEO, { permission: "governance:approve", resource }), {
    allowed: false, reason: "founder_authority_required"
  });
});
test("CEO role cannot be assigned to a human identity", () => {
  assert.deepEqual(authorize({ ...founder, roles: ["ceo"] }, { permission: "agent:assign", resource }), {
    allowed: false, reason: "invalid_principal"
  });
});
test("inactive principal is denied", () => {
  assert.deepEqual(authorize({ ...founder, status: "suspended" }, { permission: "audit:read", resource }), {
    allowed: false, reason: "principal_inactive"
  });
});
test("FABER retains World State decision authority", () => {
  assert.equal(authorize(faber, { permission: "worldstate:decide", resource }).allowed, true);
});
test("AINUN CEO cannot decide World State", () => {
  assert.deepEqual(authorize(ainunCEO, { permission: "worldstate:decide", resource }), {
    allowed: false, reason: "permission_denied"
  });
});
test("agent cannot access another user's resource", () => {
  assert.deepEqual(authorize(agent, { permission: "task:read:assigned", resource: {
    ownerType: "user", ownerId: "someone-else", moduleId: "tasks", sensitivity: "normal"
  }}), { allowed: false, reason: "scope_mismatch" });
});
test("critical resource requires Founder authority", () => {
  assert.deepEqual(authorize(ainunCEO, { permission: "memory:read:scoped", resource: {
    ...resource, sensitivity: "critical"
  }}), { allowed: false, reason: "founder_authority_required" });
});
test("agent can access only an explicitly assigned module", () => {
  assert.equal(authorize(agent, { permission: "task:read:assigned", resource: {
    ownerType: "module", ownerId: "agent-001", moduleId: "agent-001", sensitivity: "normal"
  }}).allowed, true);
});
test("unknown permission is denied by default", () => {
  assert.deepEqual(authorize(founder, { permission: "unknown:permission", resource }), {
    allowed: false, reason: "permission_denied"
  });
});
