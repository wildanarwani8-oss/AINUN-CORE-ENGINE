import test from "node:test";
import assert from "node:assert/strict";
import {
  AuthenticatedTaskApi,
  AuthenticatedTaskApiError,
  type AuthenticatedTaskCommand,
  type AuthenticatedTaskRouter,
  type TaskAuthorizationResolver
} from "../src/core/authenticated-task-api.ts";
import type { Principal } from "../src/core/identity.ts";
import type { OrchestrationRequest, RunRecord } from "../src/core/orchestrator.ts";

const founder: Principal = {
  subject: "founder-001", kind: "human", roles: ["founder"],
  status: "active", issuer: "server-principal-directory"
};

const command: AuthenticatedTaskCommand = {
  credential: "opaque-mobile-credential",
  task: {
    taskId: "task-001", action: "task:create", resource: "academy:lesson-01",
    idempotencyKey: "idem-001", risk: "low"
  },
  capability: "lesson.generate",
  objective: "Prepare a lesson outline",
  input: { topic: "History" }
};

const authorization = {
  permission: "task:create",
  resource: {
    ownerType: "user" as const, ownerId: founder.subject,
    moduleId: "academy", sensitivity: "normal" as const
  }
};

const run: RunRecord = {
  runId: "run-001", taskId: "task-001", idempotencyKey: "idem-001",
  actorId: founder.subject, action: "task:create", resource: "academy:lesson-01",
  agentId: "socrates", status: "accepted", createdAt: 100, updatedAt: 100
};

function setup(options: {
  identity?: { authenticate: (credential: string) => Promise<Principal> };
  resolver?: TaskAuthorizationResolver;
  router?: AuthenticatedTaskRouter;
} = {}) {
  let captured: OrchestrationRequest | undefined;
  let routedCapability: string | undefined;
  const identities = options.identity ?? {
    async authenticate(credential: string) {
      assert.equal(credential, command.credential);
      return founder;
    }
  };
  const resolver = options.resolver ?? {
    resolve(principal: Principal) {
      assert.equal(principal.subject, founder.subject);
      return authorization;
    }
  };
  const router = options.router ?? {
    async execute(capability: string, request: OrchestrationRequest) {
      routedCapability = capability;
      captured = request;
      return run;
    }
  };
  return {
    api: new AuthenticatedTaskApi(identities, resolver, router),
    captured: () => captured,
    routedCapability: () => routedCapability
  };
}

test("authenticates first and builds the task actor from the trusted principal", async () => {
  const fixture = setup();
  const result = await fixture.api.submit({ requestId: "server-request-001" }, command);
  assert.equal(result.runId, "run-001");
  assert.equal(fixture.captured()?.task.actor.id, founder.subject);
  assert.equal(fixture.captured()?.task.actor.kind, "human");
  assert.equal(fixture.captured()?.principal.subject, founder.subject);
  assert.equal(fixture.routedCapability(), "lesson.generate");
});

test("ignores forged client actor, principal and authorization fields", async () => {
  const fixture = setup();
  const forged = {
    ...command,
    task: { ...command.task, actor: { id: "ainun-core", kind: "agent" } },
    principal: { subject: "attacker", kind: "human", roles: ["founder"] },
    authorization: { permission: "deployment:execute", resource: { sensitivity: "critical" } }
  } as unknown as AuthenticatedTaskCommand;

  await fixture.api.submit({ requestId: "server-request-002" }, forged);
  assert.equal(fixture.captured()?.task.actor.id, founder.subject);
  assert.equal(fixture.captured()?.principal.subject, founder.subject);
  assert.deepEqual(fixture.captured()?.authorization, authorization);
});

test("rejects malformed requests before authentication", async () => {
  let called = false;
  const fixture = setup({
    identity: { async authenticate() { called = true; return founder; } }
  });
  await assert.rejects(
    fixture.api.submit({ requestId: " " }, command),
    (error: unknown) => error instanceof AuthenticatedTaskApiError && error.code === "invalid_request"
  );
  assert.equal(called, false);
});

test("maps identity adapter failures to a safe authentication error", async () => {
  const fixture = setup({
    identity: { async authenticate() { throw new Error("secret verifier details"); } }
  });
  await assert.rejects(
    fixture.api.submit({ requestId: "server-request-003" }, command),
    (error: unknown) => error instanceof AuthenticatedTaskApiError && error.code === "authentication_failed"
  );
  assert.equal(fixture.captured(), undefined);
});

test("rejects an agent principal at the human mobile task boundary", async () => {
  const agent: Principal = { ...founder, kind: "agent", roles: ["agent"] };
  const fixture = setup({
    identity: { async authenticate() { return agent; } }
  });
  await assert.rejects(
    fixture.api.submit({ requestId: "server-request-agent" }, command),
    (error: unknown) => error instanceof AuthenticatedTaskApiError && error.code === "authentication_failed"
  );
  assert.equal(fixture.captured(), undefined);
});

test("rejects malformed task fields before identity lookup", async () => {
  let called = false;
  const fixture = setup({
    identity: { async authenticate() { called = true; return founder; } }
  });
  const malformed = {
    ...command,
    task: { ...command.task, risk: "unrecognized" }
  } as unknown as AuthenticatedTaskCommand;
  await assert.rejects(
    fixture.api.submit({ requestId: "server-request-malformed" }, malformed),
    (error: unknown) => error instanceof AuthenticatedTaskApiError && error.code === "invalid_request"
  );
  assert.equal(called, false);
});

test("resolves authorization on the server and fails closed when policy context is unavailable", async () => {
  const fixture = setup({
    resolver: { async resolve() { throw new Error("private policy details"); } }
  });
  await assert.rejects(
    fixture.api.submit({ requestId: "server-request-004" }, command),
    (error: unknown) => error instanceof AuthenticatedTaskApiError && error.code === "authorization_context_unavailable"
  );
  assert.equal(fixture.captured(), undefined);
});

test("does not leak router or runtime errors to the caller", async () => {
  const fixture = setup({
    router: { async execute() { throw new Error("private runtime details"); } }
  });
  await assert.rejects(
    fixture.api.submit({ requestId: "server-request-005" }, command),
    (error: unknown) => error instanceof AuthenticatedTaskApiError && error.code === "task_submission_failed"
  );
});

test("preserves explicit Living Agent routing and Founder approval binding", async () => {
  const fixture = setup();
  const request = {
    ...command,
    agentId: "socrates",
    approvalId: "approval-001"
  };
  await fixture.api.submit({ requestId: "server-request-006" }, request);
  assert.equal(fixture.captured()?.agentId, "socrates");
  assert.equal(fixture.captured()?.approvalId, "approval-001");
  assert.equal(fixture.captured()?.requestId, "server-request-006");
});
