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


test("orchestration audit chain detects tampering and refuses further appends", async () => {
  const temp = tempDb();
  try {
    const sink = new SqliteOrchestrationAuditSink(temp.path);
    await sink.append({
      eventId: "cp34-event-1", eventType: "run.accepted", requestId: "cp34-request",
      taskId: "cp34-task", actorId: "ainun-core", action: "agent.assign",
      resource: "module:research", agentId: "plato", occurredAt: 100
    });
    assert.equal((await sink.verifyAuditChain()).valid, true);
    sink.close();

    const raw = new (await import("node:sqlite")).DatabaseSync(temp.path);
    raw.prepare("UPDATE ainun_orchestration_audit SET action = ? WHERE event_id = ?").run("repository.delete", "cp34-event-1");
    raw.close();

    const corrupted = new SqliteOrchestrationAuditSink(temp.path);
    const verification = await corrupted.verifyAuditChain();
    assert.equal(verification.valid, false);
    assert.equal(verification.reason, "event_hash_mismatch");
    await assert.rejects(corrupted.append({
      eventId: "cp34-event-2", eventType: "run.failed", requestId: "cp34-request",
      taskId: "cp34-task", actorId: "ainun-core", action: "agent.assign",
      resource: "module:research", agentId: "plato", occurredAt: 101
    }), /orchestration_audit_integrity_failed/);
    assert.equal((await corrupted.listEvents()).length, 1);
    corrupted.close();
  } finally { rmSync(temp.directory, { recursive: true, force: true }); }
});

test("orchestration audit chain migration backfills legacy events deterministically", async () => {
  const temp = tempDb();
  try {
    const legacy = new (await import("node:sqlite")).DatabaseSync(temp.path);
    legacy.exec(`
      CREATE TABLE ainun_orchestration_audit (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL CHECK (event_type IN (
          'request.denied','run.accepted','run.queued','run.running','run.succeeded','run.failed'
        )),
        request_id TEXT NOT NULL, task_id TEXT NOT NULL, actor_id TEXT NOT NULL,
        action TEXT NOT NULL, resource TEXT NOT NULL, agent_id TEXT NOT NULL,
        occurred_at INTEGER NOT NULL, run_id TEXT, reason TEXT
      );
    `);
    const insert = legacy.prepare(`INSERT INTO ainun_orchestration_audit
      (event_id,event_type,request_id,task_id,actor_id,action,resource,agent_id,occurred_at,run_id,reason)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
    insert.run("legacy-b", "run.queued", "req", "task", "ainun-core", "agent.assign", "module:x", "plato", 200, "run", null);
    insert.run("legacy-a", "run.accepted", "req", "task", "ainun-core", "agent.assign", "module:x", "plato", 100, "run", null);
    legacy.close();

    const migrated = new SqliteOrchestrationAuditSink(temp.path);
    const events = await migrated.listEvents();
    assert.deepEqual(events.map(event => event.eventId), ["legacy-a", "legacy-b"]);
    const verification = await migrated.verifyAuditChain();
    assert.equal(verification.valid, true);
    assert.equal(verification.eventCount, 2);
    migrated.close();
  } finally { rmSync(temp.directory, { recursive: true, force: true }); }
});
