/**
 * relay-region-n5.test.ts — 74: N5 sends per-host migration tickets by region; hubInstances are no longer filtered by node region.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubDb } from "../src/db.ts";
import { HubAuth } from "../src/auth.ts";
import { createSqliteStore } from "../src/store.ts";
import { loadHostCookieSigner } from "../src/hostcookie.ts";
import { Jwt, randomToken, sha256 } from "../src/jwt.ts";
import { TunnelRegistry } from "../src/tunnel.ts";
import { EventHub } from "../src/events.ts";
import { startHubServer } from "../src/server.ts";
import type { RunningHub } from "../src/server.ts";

const SECRET = Buffer.from("test-key-0123456789abcdef");

test("N5: pending host gets a per-host migrateTo + hubInstances are not filtered by node region", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rdsh-n5-"));
  const db = new HubDb(":memory:");
  const signer = loadHostCookieSigner(join(dir, "hostcookie.key"), { allowCreate: true });
  const auth = new HubAuth(createSqliteStore(db), (id) => db.getUserById(id), new Jwt(SECRET), {}, signer);
  const tunnels = new TunnelRegistry();
  const events = new EventHub();
  let server: RunningHub | null = null;
  try {
    server = await startHubServer({
      host: "127.0.0.1",
      port: 0,
      db,
      auth,
      tunnels,
      events,
      portalDir: "/nonexistent-portal",
      hostCookieSigner: signer,
    });
    const user = db.createUser("alice", "hash");
    const nodeToken = randomToken();
    db.createNode("n-cn", "cn-01", "https://cn.example.com", sha256(nodeToken), "cn", 0, 100, true, null, 1);
    db.createNode("n-us", "us-01", "https://us.example.com", sha256(randomToken()), "us", 0, 100, true, null, 2);

    // h1: in the US, currently on the cn node, pending reassign → should get migrateTo(us).
    db.createHost("h1", user.id, "us-host", sha256(randomToken()));
    db.setHostRegionManual("h1", "us", 10);
    db.setHostNode("h1", "n-cn");
    db.requestHostMigrate("h1", 20);
    // h2: in China, on the cn node, pending but region already matches → no migrateTo, marker cleared.
    db.createHost("h2", user.id, "cn-host", sha256(randomToken()));
    db.setHostRegionManual("h2", "cn", 10);
    db.setHostNode("h2", "n-cn");
    db.requestHostMigrate("h2", 20);
    // h3: pending + region us, but already on the us node → region matches → no migration.
    db.createHost("h3", user.id, "us-host-2", sha256(randomToken()));
    db.setHostRegionManual("h3", "us", 10);
    db.setHostNode("h3", "n-us");
    db.requestHostMigrate("h3", 20);

    // hub instance region=cn; a node with region=us must still receive it (decoupled).
    await createSqliteStore(db).upsertHubInstance("https://hub-a.example", "cn", null, Date.now());

    const res = await fetch(`http://127.0.0.1:${server.actualPort}/api/nodes/sync`, {
      method: "POST",
      headers: { authorization: `Bearer ${nodeToken}`, "content-type": "application/json" },
      body: JSON.stringify({ nodeId: "n-cn" }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      hosts: Array<{ hostId: string; migrateTo?: { nodeUrl: string } }>;
      hubInstances: Array<{ url: string; region: string }>;
    };
    const m = new Map(body.hosts.map((h) => [h.hostId, h]));
    assert.ok(m.get("h1")?.migrateTo !== undefined, "h1 should get a migrateTo");
    assert.ok(m.get("h1")!.migrateTo!.nodeUrl.includes("us.example.com"), `h1 target=${m.get("h1")!.migrateTo!.nodeUrl}`);
    assert.equal(m.get("h2")?.migrateTo, undefined, "h2 region already matches, should not migrate");
    assert.equal(m.get("h3")?.migrateTo, undefined, "h3 already on the new node, should not migrate");
    assert.equal(db.getHostById("h1")!.pendingMigrateAt, 20, "marker kept until actual migration/reconnect");
    assert.equal(db.getHostById("h2")!.pendingMigrateAt, null, "marker cleared when no migration is needed");
    assert.ok(body.hubInstances.some((i) => i.url === "https://hub-a.example"), "hubInstances must not be filtered by node region");
  } finally {
    if (server !== null) await new Promise<void>((r) => server!.server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N5: reassign only migrates to a same-region node — no cross-region churn, marker cleared", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rdsh-n5b-"));
  const db = new HubDb(":memory:");
  const signer = loadHostCookieSigner(join(dir, "hostcookie.key"), { allowCreate: true });
  const auth = new HubAuth(createSqliteStore(db), (id) => db.getUserById(id), new Jwt(SECRET), {}, signer);
  const tunnels = new TunnelRegistry();
  const events = new EventHub();
  let server: RunningHub | null = null;
  try {
    server = await startHubServer({
      host: "127.0.0.1",
      port: 0,
      db,
      auth,
      tunnels,
      events,
      portalDir: "/nonexistent-portal",
      hostCookieSigner: signer,
    });
    const user = db.createUser("alice", "hash");
    const nodeToken = randomToken();
    // Two cn nodes, no us node.
    db.createNode("n-cn-a", "cn-a", "https://cn-a.example.com", sha256(nodeToken), "cn", 0, 100, true, null, 1);
    db.createNode("n-cn-b", "cn-b", "https://cn-b.example.com", sha256(randomToken()), "cn", 0, 100, true, null, 2);
    // US host on cn-a, reassign triggered: no us node → must not migrate to cn-b (cross-region churn), just clear the marker.
    db.createHost("h1", user.id, "us-host", sha256(randomToken()));
    db.setHostRegionManual("h1", "us", 10);
    db.setHostNode("h1", "n-cn-a");
    db.requestHostMigrate("h1", 20);

    const res = await fetch(`http://127.0.0.1:${server.actualPort}/api/nodes/sync`, {
      method: "POST",
      headers: { authorization: `Bearer ${nodeToken}`, "content-type": "application/json" },
      body: JSON.stringify({ nodeId: "n-cn-a" }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { hosts: Array<{ hostId: string; migrateTo?: { nodeUrl: string } }> };
    const h = body.hosts.find((x) => x.hostId === "h1");
    assert.equal(h?.migrateTo, undefined, "reassign must not migrate cross-region when there is no same-region node");
    assert.equal(db.getHostById("h1")!.pendingMigrateAt, null, "marker cleared when there is no same-region target");
    assert.equal(db.getHostById("h1")!.nodeId, "n-cn-a", "host stays on the original node, no churn");
  } finally {
    if (server !== null) await new Promise<void>((r) => server!.server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
