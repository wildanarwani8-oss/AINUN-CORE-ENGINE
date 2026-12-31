import test from "node:test";
import assert from "node:assert/strict";
import { StaticHumanPrincipalDirectory } from "../src/core/principal-directory.ts";
import { PolicyBackedTaskAuthorizationResolver } from "../src/core/task-authorization-resolver.ts";
import { composeAuthenticatedTaskApi } from "../src/core/composition.ts";
import type { Principal } from "../src/core/identity.ts";
import type { AuthenticatedTaskRouter } from "../src/core/authenticated-task-api.ts";
import type { OrchestrationRequest, RunRecord } from "../src/core/orchestrator.ts";

const founder: Principal = {
  subject: "founder-001", kind: "human", roles: ["founder"],
  status: "active", issuer: "principal-directory"
};
const operator: Principal = {
  subject: "operator-001", kind: "human", roles: ["operator"],
  status: "active", issuer: "principal-directory"
};
const resource = {
  ownerType: "platform" as const, ownerId: "lyceum-platform",
  moduleId: "academy", sensitivity: "normal" as const
};

test("static mobile directory accepts active human principals and returns defensive copies", async () => {
  const directory = new StaticHumanPrincipalDirectory([founder]);
  const first = await directory.findHumanPrincipal(founder.subject);
  assert.equal(first?.subject, founder.subject);
  assert.equal(first?.kind, "human");
  (first?.roles as string[]).push("ceo");
  const second = await directory.findHumanPrincipal(founder.subject);
  assert.deepEqual(second?.roles, ["founder"]);
});

test("static mobile directory rejects CEO, agent and physical-character identities", () => {
  const invalid: Principal[] = [
    { ...founder, kind: "agent", roles: ["ceo"] },
    { ...founder, roles: ["agent"] },
    { ...founder, roles: ["faber-authority"] }
  ];
  for (const entry of invalid) {
    assert.throws(() => new StaticHumanPrincipalDirectory([entry]),
      /invalid_mobile_human_principal_directory_entry/);
  }
});

test("static mobile directory rejects duplicate subjects and inactive principals", () => {
  assert.throws(() => new StaticHumanPrincipalDirectory([founder, founder]),
    /duplicate_mobile_human_principal/);
  assert.throws(() => new StaticHumanPrincipalDirectory([{ ...founder, status: "suspended" }]),
    /invalid_mobile_human_principal_directory_entry/);
});

test("policy resolver derives permission and sensitivity from exact server mappings", () => {
  const resolver = new PolicyBackedTaskAuthorizationResolver(
    { "lesson.prepare": "task:create" },
    [{ resource: "academy:lesson-01", context: resource }]
  );
  const result = resolver.resolve(founder, {
    taskId: "task-01", actor: { id: founder.subject, kind: "human" },
    action: "lesson.prepare", resource: "academy:lesson-01",
    idempotencyKey: "idem-01", risk: "low"
  });
  assert.deepEqual(result, { permission: "task:create", resource });
});

test("policy resolver fails closed for unknown action and unknown resource", () => {
  const resolver = new PolicyBackedTaskAuthorizationResolver(
    { "lesson.prepare": "task:create" },
    [{ resource: "academy:lesson-01", context: resource }]
  );
  const task = {
    taskId: "task-02", actor: { id: operator.subject, kind: "human" },
    action: "lesson.prepare", resource: "academy:lesson-01",
    idempotencyKey: "idem-02", risk: "low" as const
  };
  assert.throws(() => resolver.resolve(operator, { ...task, action: "unknown.action" }),
    /task_policy_not_configured/);
  assert.throws(() => resolver.resolve(operator, { ...task, resource: "unmapped:resource" }),
    /task_policy_not_configured/);
});

test("policy resolver enforces Founder-only critical resources", () => {
  const resolver = new PolicyBackedTaskAuthorizationResolver(
    { "lesson.prepare": "task:create" },
    [{ resource: "governance:critical", context: { ...resource, sensitivity: "critical" } }]
  );
  const task = {
    taskId: "task-03", actor: { id: operator.subject, kind: "human" },
    action: "lesson.prepare", resource: "governance:critical",
    idempotencyKey: "idem-03", risk: "low" as const
  };
  assert.throws(() => resolver.resolve(operator, task), /task_authorization_denied/);
  assert.equal(resolver.resolve(founder, { ...task, actor: { id: founder.subject, kind: "human" } }).permission, "task:create");
});

test("composition wires verified identity, server policy and the existing task router", async () => {
  let routed: OrchestrationRequest | undefined;
  const run: RunRecord = {
    runId: "run-cp39", taskId: "task-cp39", idempotencyKey: "idem-cp39",
    actorId: founder.subject, action: "lesson.prepare", resource: "academy:lesson-01",
    agentId: "socrates", status: "accepted", createdAt: 1, updatedAt: 1
  };
  const router: AuthenticatedTaskRouter = {
    async execute(_capability, request) { routed = request; return run; }
  };
  const api = composeAuthenticatedTaskApi({
    tokenVerifier: {
      async verify(token) {
        assert.equal(token, "verified-test-token");
        return {
          subject: founder.subject, issuer: "test-issuer", audience: "lyceum-mobile",
          issuedAt: 100, expiresAt: 1000, tokenId: "token-cp39"
        };
      }
    },
    humanPrincipals: [founder],
    mobileIdentity: { issuer: "test-issuer", audience: "lyceum-mobile", now: () => 200 },
    actionPermissions: { "lesson.prepare": "task:create" },
    resourcePolicies: [{ resource: "academy:lesson-01", context: resource }],
    router
  });

  const result = await api.submit(
    { requestId: "server-request-cp39" },
    {
      credential: "verified-test-token",
      task: {
        taskId: "task-cp39", action: "lesson.prepare", resource: "academy:lesson-01",
        idempotencyKey: "idem-cp39", risk: "low"
      },
      capability: "lesson.prepare",
      objective: "Prepare an academy lesson",
      input: { topic: "History" }
    }
  );
  assert.equal(result.runId, "run-cp39");
  assert.equal(routed?.principal.subject, founder.subject);
  assert.deepEqual(routed?.authorization, { permission: "task:create", resource });
  assert.equal(routed?.requestId, "server-request-cp39");
});

test("composition denies unmapped actions before the router is called", async () => {
  let routed = false;
  const api = composeAuthenticatedTaskApi({
    tokenVerifier: { async verify() {
      return {
        subject: operator.subject, issuer: "test-issuer", audience: "lyceum-mobile",
        issuedAt: 100, expiresAt: 1000, tokenId: "token-denied"
      };
    } },
    humanPrincipals: [operator],
    mobileIdentity: { issuer: "test-issuer", audience: "lyceum-mobile", now: () => 200 },
    actionPermissions: { "lesson.prepare": "task:create" },
    resourcePolicies: [{ resource: "academy:lesson-01", context: resource }],
    router: { async execute() { routed = true; throw new Error("must_not_route"); } }
  });
  await assert.rejects(api.submit(
    { requestId: "server-request-denied" },
    {
      credential: "test-token",
      task: {
        taskId: "task-denied", action: "governance.approve", resource: "academy:lesson-01",
        idempotencyKey: "idem-denied", risk: "low"
      },
      capability: "governance.approve", objective: "Attempt an unmapped action", input: {}
    }
  ), /authorization_context_unavailable/);
  assert.equal(routed, false);
});
