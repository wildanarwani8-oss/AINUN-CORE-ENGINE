import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteRunStore } from "../src/core/sqlite-run-store.ts";
import type { RunRecord } from "../src/core/orchestrator.ts";

function temporaryDatabase() {
  const directory = mkdtempSync(join(tmpdir(), "ainun-cp07-"));
  return {
    path: join(directory, "runs.sqlite"),
    cleanup: () => rmSync(directory, { recursive: true, force: true })
  };
}

function record(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: "run-cp07-001",
    taskId: "task-cp07-001",
    idempotencyKey: "idem-cp07-001",
    actorId: "ainun-core",
    action: "agent.assign",
    resource: "module:research",
    agentId: "plato",
    status: "accepted",
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides
  };
}

test("SQLite run store persists records across store restarts", async () => {
  const temp = temporaryDatabase();
  try {
    const first = new SqliteRunStore(temp.path, () => 2_000);
    await first.create(record());
    first.close();

    const reopened = new SqliteRunStore(temp.path, () => 3_000);
    const restored = await reopened.get("run-cp07-001");
    assert.equal(restored?.taskId, "task-cp07-001");
    assert.equal(restored?.status, "accepted");
    assert.equal((await reopened.findByIdempotencyKey("idem-cp07-001"))?.runId, "run-cp07-001");
    reopened.close();
  } finally {
    temp.cleanup();
  }
});

test("SQLite run store enforces unique run and idempotency identifiers", async () => {
  const temp = temporaryDatabase();
  try {
    const store = new SqliteRunStore(temp.path);
    await store.create(record());
    await assert.rejects(store.create(record({ runId: "run-cp07-002" })), /run_or_idempotency_conflict/);
    await assert.rejects(store.create(record({ idempotencyKey: "idem-cp07-002" })), /run_or_idempotency_conflict/);
    store.close();
  } finally {
    temp.cleanup();
  }
});

test("SQLite transitions are validated and survive reopening", async () => {
  const temp = temporaryDatabase();
  try {
    const store = new SqliteRunStore(temp.path, () => 2_000);
    await store.create(record());
    await assert.rejects(store.transition("run-cp07-001", "succeeded"), /invalid_run_transition/);
    await store.transition("run-cp07-001", "queued");
    await store.transition("run-cp07-001", "running");
    const completed = await store.transition("run-cp07-001", "succeeded", {
      result: { output: { answer: 42 }, metadata: { runtimeId: "test-runtime" } }
    });
    assert.equal(completed.status, "succeeded");
    assert.deepEqual(completed.result?.output, { answer: 42 });
    store.close();

    const reopened = new SqliteRunStore(temp.path);
    const restored = await reopened.get("run-cp07-001");
    assert.equal(restored?.status, "succeeded");
    assert.deepEqual(restored?.result?.output, { answer: 42 });
    reopened.close();
  } finally {
    temp.cleanup();
  }
});

test("SQLite store does not allow terminal runs to transition again", async () => {
  const temp = temporaryDatabase();
  try {
    const store = new SqliteRunStore(temp.path);
    await store.create(record({ status: "failed" }));
    await assert.rejects(store.transition("run-cp07-001", "queued"), /invalid_run_transition/);
    store.close();
  } finally {
    temp.cleanup();
  }
});

test("SQLite store returns defensive deserialized records", async () => {
  const temp = temporaryDatabase();
  try {
    const store = new SqliteRunStore(temp.path);
    await store.create(record());
    const first = await store.get("run-cp07-001");
    if (first) first.status = "failed";
    assert.equal((await store.get("run-cp07-001"))?.status, "accepted");
    store.close();
  } finally {
    temp.cleanup();
  }
});
