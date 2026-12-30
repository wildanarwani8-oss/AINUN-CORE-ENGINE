import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteCapabilityStore } from "../src/core/sqlite-capability-store.ts";
import type { CapabilityGrant } from "../src/core/capability.ts";

const grant: CapabilityGrant = {
  grantId: "grant-cp11-001", agentId: "plato", toolId: "github.read",
  action: "repository.read", resource: "repo:LYCEUM-IX-V2", expiresAt: 10_000
};

async function withStore(run: (store: SqliteCapabilityStore, path: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "ainun-capability-"));
  const path = join(dir, "capabilities.sqlite");
  const store = new SqliteCapabilityStore(path);
  try { await run(store, path); }
  finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}

test("persists grants across restart", async () => withStore(async (store, path) => {
  await store.put(grant);
  store.close();
  const reopened = new SqliteCapabilityStore(path);
  try { assert.deepEqual(await reopened.get(grant.grantId), grant); }
  finally { reopened.close(); }
}));

test("lists only unrevoked and unexpired grants", async () => withStore(async (store) => {
  await store.put(grant);
  await store.put({ ...grant, grantId: "grant-expired", expiresAt: 500 });
  await store.put({ ...grant, grantId: "grant-revoked" });
  assert.equal(await store.revoke("grant-revoked", 200), true);
  assert.deepEqual(await store.listActive(1_000), [grant]);
}));

test("revocation is durable and idempotent", async () => withStore(async (store, path) => {
  await store.put(grant);
  assert.equal(await store.revoke(grant.grantId, 1_500), true);
  assert.equal(await store.revoke(grant.grantId, 1_600), false);
  store.close();
  const reopened = new SqliteCapabilityStore(path);
  try {
    assert.deepEqual(await reopened.get(grant.grantId), { ...grant, revokedAt: 1_500 });
    assert.deepEqual(await reopened.listActive(1_000), []);
  } finally { reopened.close(); }
}));

test("rejects duplicate grant identifiers", async () => withStore(async (store) => {
  await store.put(grant);
  await assert.rejects(() => store.put(grant), /capability_grant_id_collision/);
}));

test("rejects malformed grants and invalid query times", async () => withStore(async (store) => {
  await assert.rejects(() => store.put({ ...grant, resource: " " }), /capability_grant_invalid/);
  await assert.rejects(() => store.listActive(Number.NaN), /capability_store_invalid_time/);
  assert.equal(await store.revoke(" ", 1_000), false);
}));
