import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteToolAuditSink } from "../src/core/sqlite-tool-audit.ts";
import { ToolExecutionGateway } from "../src/core/tool-gateway.ts";
import type { CapabilityGrant } from "../src/core/capability.ts";

const grant: CapabilityGrant = {
  grantId: "cp13-grant", agentId: "ainun-core", toolId: "notes.read",
  action: "read", resource: "workspace:project", expiresAt: 9_000
};
const invocation = {
  agentId: "ainun-core", toolId: "notes.read", action: "read",
  resource: "workspace:project", input: { secret: "must-not-be-audited" }
};

test("records successful tool lifecycle durably without storing input or output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ainun-cp13-"));
  const path = join(dir, "audit.sqlite");
  const sink = new SqliteToolAuditSink(path);
  try {
    const gateway = new ToolExecutionGateway([grant], () => 1_000, sink);
    gateway.register({ id: "notes.read", execute: async () => ({ secret: "private-output" }) });
    assert.deepEqual(await gateway.execute(invocation), {
      ok: true, toolId: "notes.read", output: { secret: "private-output" }
    });
    const events = await sink.listEvents();
    assert.deepEqual(events.map((event) => event.eventType), [
      "tool.invocation.started", "tool.invocation.succeeded"
    ]);
    assert.equal(JSON.stringify(events).includes("must-not-be-audited"), false);
    assert.equal(JSON.stringify(events).includes("private-output"), false);
  } finally {
    sink.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("records denied capability attempts and does not execute the tool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ainun-cp13-"));
  const sink = new SqliteToolAuditSink(join(dir, "audit.sqlite"));
  try {
    const gateway = new ToolExecutionGateway([], () => 1_000, sink);
    let calls = 0;
    gateway.register({ id: "notes.read", execute: async () => { calls += 1; } });
    assert.deepEqual(await gateway.execute(invocation), {
      ok: false, reason: "capability_missing"
    });
    const events = await sink.listEvents();
    assert.equal(events.length, 1);
    assert.equal(events[0].eventType, "tool.invocation.denied");
    assert.equal(events[0].reason, "capability_missing");
    assert.equal(calls, 0);
  } finally {
    sink.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails closed when audit storage is unavailable", async () => {
  const gateway = new ToolExecutionGateway([grant], () => 1_000, {
    append: async () => { throw new Error("private database details"); },
    listEvents: async () => []
  });
  let calls = 0;
  gateway.register({ id: "notes.read", execute: async () => { calls += 1; } });
  assert.deepEqual(await gateway.execute(invocation), {
    ok: false, reason: "tool_audit_unavailable"
  });
  assert.equal(calls, 0);
});
