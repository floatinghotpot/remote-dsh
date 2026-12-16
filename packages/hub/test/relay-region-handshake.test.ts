/**
 * relay-region-handshake.test.ts — 74: host handshake assigns a node by host region.
 * - same-region first;
 * - sticky node online but region-mismatched → re-pick the same-region node;
 * - cn host never crosses region (no 307 to a us node when only a us node is online).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { HubDb } from "../src/db.ts";
import { HubAuth } from "../src/auth.ts";
import { createSqliteStore } from "../src/store.ts";
import { Jwt, randomToken, sha256 } from "../src/jwt.ts";
import { TunnelRegistry } from "../src/tunnel.ts";
import { EventHub } from "../src/events.ts";
import { startHubServer } from "../src/server.ts";
import type { RunningHub } from "../src/server.ts";

interface Fixture {
  server: RunningHub;
  db: HubDb;
  hostToken: string;
  wsUrl: string;
}

async function startFixture(hostRegion: string | null): Promise<Fixture> {
  const db = new HubDb(":memory:");
  const auth = new HubAuth(createSqliteStore(db), (id) => db.getUserById(id), new Jwt(Buffer.from("test-key-0123456789abcdef")));
  const tunnels = new TunnelRegistry();
  const events = new EventHub();
  const server = await startHubServer({
    host: "127.0.0.1",
    port: 0,
    db,
    auth,
    tunnels,
    events,
    portalDir: "/nonexistent-portal",
  });
  const user = db.createUser("alice", "hash");
  const hostId = "host-region";
  const hostToken = randomToken();
  db.createHost(hostId, user.id, "region-host", sha256(hostToken));
  db.createNode("n-cn", "cn-01", "https://cn.example.com", sha256(randomToken()), "cn", 0, 100, true, null, 1);
  db.createNode("n-us", "us-01", "https://us.example.com", sha256(randomToken()), "us", 0, 100, true, null, 2);
  if (hostRegion !== null) db.setHostRegionManual(hostId, hostRegion, 10);
  return { server, db, hostToken, wsUrl: `ws://127.0.0.1:${server.actualPort}/tunnel` };
}

async function stopFixture(f: Fixture): Promise<void> {
  await new Promise<void>((r) => f.server.server.close(() => r()));
  f.db.close();
}

function upgrade(wsUrl: string, hostToken: string): Promise<{ status: number; location: string }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${hostToken}`, "x-rdsh-relay-follow": "1" } });
    ws.on("unexpected-response", (_req, res) => {
      const status = res.statusCode ?? 0;
      const location = typeof res.headers.location === "string" ? res.headers.location : "";
      res.resume();
      resolve({ status, location });
    });
    ws.on("open", () => {
      ws.close();
      resolve({ status: 101, location: "" });
    });
    ws.on("error", reject);
    setTimeout(() => reject(new Error("upgrade timeout")), 3000).unref();
  });
}

test("handshake: US host → 307 to the us node (same-region first)", async () => {
  const f = await startFixture("us");
  try {
    const r = await upgrade(f.wsUrl, f.hostToken);
    assert.equal(r.status, 307);
    assert.ok(r.location.includes("us.example.com"), `location=${r.location}`);
    assert.equal(f.db.getHostById("host-region")!.nodeId, "n-us");
  } finally {
    await stopFixture(f);
  }
});

test("handshake: sticky node online but region-mismatched → re-pick the same-region node", async () => {
  const f = await startFixture("us");
  try {
    f.db.setHostNode("host-region", "n-cn");
    const r = await upgrade(f.wsUrl, f.hostToken);
    assert.equal(r.status, 307);
    assert.ok(r.location.includes("us.example.com"), `location=${r.location}`);
    assert.equal(f.db.getHostById("host-region")!.nodeId, "n-us");
  } finally {
    await stopFixture(f);
  }
});

test("handshake: cn host never crosses region (no 307 to us when only a us node is online)", async () => {
  const f = await startFixture("cn");
  try {
    f.db.setNodeEnabled("n-cn", false);
    const r = await upgrade(f.wsUrl, f.hostToken);
    assert.equal(r.status, 101, "cn host must not be 307-ed to a us node (falls back to direct relay)");
    assert.equal(f.db.getHostById("host-region")!.nodeId, null);
  } finally {
    await stopFixture(f);
  }
});
