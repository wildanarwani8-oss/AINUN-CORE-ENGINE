import test from "node:test";
import assert from "node:assert/strict";
import { authorize } from "../src/core/authorization.ts";
import type { AuthorizationRequest, Principal } from "../src/core/identity.ts";

const resource: AuthorizationRequest["resource"] = {
  ownerType: "platform",
  ownerId: "ainun-platform",
  moduleId: "governance",
  sensitivity: "normal"
};

const ceo: Principal = {
  subject: "ceo-001",
  kind: "human",
  roles: ["ceo"],
  status: "active",
  issuer: "trusted-session-adapter"
};

const agent: Principal = {
  subject: "agent-ainun",
  kind: "agent",
  roles: ["agent"],
  moduleScopes: ["agent-ainun"],
  status: "active",
  issuer: "trusted-service-adapter"
};

const faber: Principal = {
  subject: "faber-service",
  kind: "service",
  roles: ["faber-authority"],
  status: "active",
  issuer: "trusted-service-adapter"
};

test("CEO can read audit records", () => {
  assert.equal(authorize(ceo, { permission: "audit:read", resource }).allowed, true);
});

test("agent cannot grant itself repository write permission", () => {
  assert.deepEqual(authorize(agent, { permission: "repository:write", resource }), {
    allowed: false,
    reason: "permission_denied"
  });
});

test("inactive principal is denied even when role matches", () => {
  assert.deepEqual(
    authorize({ ...ceo, status: "suspended" }, { permission: "audit:read", resource }),
    { allowed: false, reason: "principal_inactive" }
  );
});

test("FABER authority can decide World State", () => {
  assert.equal(
    authorize(faber, { permission: "worldstate:decide", resource }).allowed,
    true
  );
});

test("AINUN agent cannot decide World State", () => {
  assert.deepEqual(
    authorize(agent, { permission: "worldstate:decide", resource }),
    { allowed: false, reason: "permission_denied" }
  );
});

test("agent cannot access another user's resource", () => {
  assert.deepEqual(
    authorize(agent, {
      permission: "task:read:assigned",
      resource: {
        ownerType: "user",
        ownerId: "someone-else",
        moduleId: "tasks",
        sensitivity: "normal"
      }
    }),
    { allowed: false, reason: "scope_mismatch" }
  );
});

test("critical resource requires CEO authority", () => {
  assert.deepEqual(
    authorize(agent, {
      permission: "memory:read:scoped",
      resource: { ...resource, sensitivity: "critical" }
    }),
    { allowed: false, reason: "sensitive_action_requires_ceo" }
  );
});

test("agent can access a module only when explicitly assigned", () => {\n  assert.equal(authorize(agent, {\n    permission: "task:read:assigned",\n    resource: { ownerType: "module", ownerId: "agent-ainun", moduleId: "agent-ainun", sensitivity: "normal" }\n  }).allowed, true);\n});\n\ntest("unknown permission is denied by default", () => {
  assert.deepEqual(authorize(ceo, { permission: "unknown:permission", resource }), {
    allowed: false,
    reason: "permission_denied"
  });
});
