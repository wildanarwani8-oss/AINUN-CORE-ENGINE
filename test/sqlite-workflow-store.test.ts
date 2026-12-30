import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteWorkflowStore } from "../src/core/sqlite-workflow-store.ts";

function temporaryDatabase() {
  const directory = mkdtempSync(join(tmpdir(), "ainun-workflow-"));
  return { path: join(directory, "workflows.sqlite"), cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test("SQLite workflow store persists workflow metadata and steps across restart", () => {
  const temp = temporaryDatabase();
  let store = new SqliteWorkflowStore(temp.path, () => 100);
  const created = store.create("wf-persist", [
    { stepId: "research", agentId: "plato" },
    { stepId: "review", dependsOn: ["research"], agentId: "socrates" }
  ]);
  assert.equal(created.status, "running");
  assert.deepEqual(created.steps.map(step => step.status), ["pending", "pending"]);
  store.updateStep("wf-persist", "research", "running");
  store.updateStep("wf-persist", "research", "succeeded", "run-research");
  store.close();

  store = new SqliteWorkflowStore(temp.path, () => 200);
  const restored = store.get("wf-persist");
  assert.equal(restored?.steps[0].status, "succeeded");
  assert.equal(restored?.steps[0].runId, "run-research");
  assert.equal(restored?.steps[1].agentId, "socrates");
  assert.deepEqual(restored?.steps[1].dependsOn, ["research"]);
  store.close();
  temp.cleanup();
});

test("SQLite workflow store rejects duplicate workflow and step identifiers", () => {
  const temp = temporaryDatabase();
  const store = new SqliteWorkflowStore(temp.path);
  store.create("wf-unique", [{ stepId: "one", agentId: "plato" }]);
  assert.throws(() => store.create("wf-unique", [{ stepId: "two", agentId: "plato" }]));
  assert.throws(() => store.create("wf-duplicate-step", [
    { stepId: "same", agentId: "plato" }, { stepId: "same", agentId: "socrates" }
  ]), /workflow_store_invalid_workflow/);
  store.close();
  temp.cleanup();
});

test("workflow step transitions are validated and terminal steps cannot rerun", () => {
  const temp = temporaryDatabase();
  const store = new SqliteWorkflowStore(temp.path);
  store.create("wf-transition", [{ stepId: "one", agentId: "plato" }]);
  assert.throws(() => store.updateStep("wf-transition", "one", "succeeded"), /invalid_workflow_step_transition/);
  store.updateStep("wf-transition", "one", "running");
  store.updateStep("wf-transition", "one", "succeeded", "run-one");
  assert.throws(() => store.updateStep("wf-transition", "one", "running"), /invalid_workflow_step_transition/);
  store.finish("wf-transition", "succeeded");
  assert.equal(store.get("wf-transition")?.status, "succeeded");
  store.close();
  temp.cleanup();
});

test("restart recovery marks in-flight workflow and steps interrupted", () => {
  const temp = temporaryDatabase();
  const store = new SqliteWorkflowStore(temp.path);
  store.create("wf-recovery", [{ stepId: "one", agentId: "plato" }]);
  store.updateStep("wf-recovery", "one", "running", "run-one");
  assert.equal(store.recoverInterrupted(), 1);
  const restored = store.get("wf-recovery");
  assert.equal(restored?.status, "interrupted");
  assert.equal(restored?.steps[0].status, "interrupted");
  assert.equal(restored?.steps[0].runId, "run-one");
  store.close();
  temp.cleanup();
});
