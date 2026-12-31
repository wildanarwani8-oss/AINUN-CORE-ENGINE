import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteCapabilityStore } from "../src/core/sqlite-capability-store.ts";
import { ToolExecutionGateway } from "../src/core/tool-gateway.ts";
import type { CapabilityGrant } from "../src/core/capability.ts";

const grant: CapabilityGrant = {
  grantId: "persistent-grant-001",
  agentId: "ainun-core",
  toolId: "notes.read",
  action: "read",
  resource: "workspace:project",
  expiresAt: 9_000
};

const invocation = {
  agentId: "ainun-core",
  toolId: "notes.read",
  action: "read",
  resource: "workspace:project",
  input: { title: "Architecture" }
};

test("gateway reads persistent grants and immediately honors revocation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ainun-cp12-"));
  const store = new SqliteCapabilityStore(join(directory, "capabilities.sqlite"));
  try {
    await store.put(grant);
    const gateway = new ToolExecutionGateway(store, () => 1_000);
    let calls = 0;
    gateway.register({ id: "notes.read", execute: async () => { calls += 1; return "ok"; } });

    assert.deepEqual(await gateway.execute(invocation), {
      ok: true, toolId: "notes.read", output: "ok"
    });
    assert.equal(calls, 1);

    assert.equal(await store.revoke(grant.grantId, 1_500), true);
    assert.deepEqual(await gateway.execute(invocation), {
      ok: false, reason: "capability_missing"
    });
    assert.equal(calls, 1);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("gateway sees grants added after construction without rebuilding", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ainun-cp12-"));
  const store = new SqliteCapabilityStore(join(directory, "capabilities.sqlite"));
  try {
    const gateway = new ToolExecutionGateway(store, () => 1_000);
    gateway.register({ id: "notes.read", execute: async () => "fresh grant used" });

    assert.deepEqual(await gateway.execute(invocation), {
      ok: false, reason: "capability_missing"
    });
    await store.put(grant);
    assert.deepEqual(await gateway.execute(invocation), {
      ok: true, toolId: "notes.read", output: "fresh grant used"
    });
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("gateway fails closed when the persistent capability store is unavailable", async () => {
  const gateway = new ToolExecutionGateway({
    listActive: async () => { throw new Error("private database path"); }
  }, () => 1_000);
  let calls = 0;
  gateway.register({ id: "notes.read", execute: async () => { calls += 1; } });

  assert.deepEqual(await gateway.execute(invocation), {
    ok: false, reason: "capability_store_unavailable"
  });
  assert.equal(calls, 0);
});
