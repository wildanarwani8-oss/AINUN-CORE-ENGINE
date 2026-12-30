import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteOrchestrationAuditSink } from "../src/core/sqlite-orchestration-audit.ts";
import { Orchestrator } from "../src/core/orchestrator.ts";
import type { AgentRuntime } from "../src/core/runtime.ts";
import type { Principal } from "../src/core/identity.ts";
import type { TaskRequest } from "../src/core/contracts.ts";

const ceo: Principal = {
  subject: "ainun-core", kind: "agent", roles: ["ceo"],
  status: "active", issuer: "trusted-agent-registry"
};
const task: TaskRequest = {
  taskId: "cp09-task-001", actor: { id: "ainun-core", kind: "agent" },
  action: "agent.assign", resource: "module:research",
  idempotencyKey: "cp09-idem-001", risk: "low"
};
function request(permission = "agent:assign") {
  return {
    task, principal: ceo,
    authorization: { permission, resource: {
      ownerType: "platform" as const, ownerId: "ainun-platform",
      moduleId: "research", sensitivity: "normal" as const
    }},
    requestId: "cp09-request-001", objective: "Run a bounded test task", input: { source: "test" }
  };
}
function runtime(execute: AgentRuntime["execute"]): AgentRuntime { return { agentId: "plato", execute }; }
function tempDb() {
  const directory = mkdtempSync(join(tmpdir(), "ainun-cp09-"));
  return { directory, path: join(directory, "audit.sqlite") };
}

test("SQLite audit persists the complete successful run lifecycle across restart", async () => {
  const temp = tempDb();
  try {
    let sink = new SqliteOrchestrationAuditSink(temp.path);
    const orchestrator = new Orchestrator(runtime(async () => ({ output: { ok: true } })),
      undefined, undefined, () => 10_000, sink);
    const run = await orchestrator.execute(request());
    assert.equal(run.status, "succeeded");
    const events = await sink.listEvents(run.runId);
    assert.deepEqual(events.map((event) => event.eventType),
      ["run.accepted", "run.queued", "run.running", "run.succeeded"]);
    sink.close();
    sink = new SqliteOrchestrationAuditSink(temp.path);
    const restored = await sink.listEvents(run.runId);
    assert.equal(restored.length, 4);
    assert.equal(restored[3].runId, run.runId);
    sink.close();
  } finally { rmSync(temp.directory, { recursive: true, force: true }); }
});

test("authorization denial is durably audited without invoking runtime", async () => {
  const temp = tempDb();
  try {
    const sink = new SqliteOrchestrationAuditSink(temp.path);
    let calls = 0;
    const orchestrator = new Orchestrator(runtime(async () => {
      calls += 1; return { output: "must not run" };
    }), undefined, undefined, Date.now, sink);
    await assert.rejects(orchestrator.execute(request("repository:write")));
    const events = await sink.listEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0].eventType, "request.denied");
    assert.equal(events[0].reason, "authorization_founder_authority_required");
    assert.equal(calls, 0);
    sink.close();
  } finally { rmSync(temp.directory, { recursive: true, force: true }); }
});

test("runtime failure is audited with a redacted reason", async () => {
  const temp = tempDb();
  try {
    const sink = new SqliteOrchestrationAuditSink(temp.path);
    const orchestrator = new Orchestrator(runtime(async () => {
      throw new Error("secret provider response");
    }), undefined, undefined, Date.now, sink);
    const run = await orchestrator.execute({
      ...request(), task: { ...task, idempotencyKey: "cp09-failure-idem" }
    });
    const events = await sink.listEvents(run.runId);
    assert.equal(run.status, "failed");
    assert.equal(events.at(-1)?.eventType, "run.failed");
    assert.equal(events.at(-1)?.reason, "runtime_execution_failed");
    assert.equal(JSON.stringify(events).includes("secret provider response"), false);
    sink.close();
  } finally { rmSync(temp.directory, { recursive: true, force: true }); }
});
