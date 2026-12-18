/**
 * node-assign.test.ts — assign response carries host authorization so the node
 * can authorize the host before it reports online (first-entry 401 fix).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

interface AssignBody {
  hostId: string;
  auth?: { ownerId?: number; userVers: Record<string, number> };
}

const FIXTURE = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../../e2e/fixtures/node-assign.json"), "utf8"),
) as { assign: { response: { auth: { ownerId: number; userVers: Record<string, number> } } } };

test("assign: returns owner + share userVers for the assigned node, omits auth otherwise", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rdsh-assign-"));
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
    const owner = db.createUser("owner", "hash");
    const member = db.createUser("member", "hash");
    const nodeToken = randomToken();
    const otherToken = randomToken();
    db.createNode("n-a", "a", "https://a.example.com", sha256(nodeToken), "cn", 0, 100, true, null, 1);
    db.createNode("n-b", "b", "https://b.example.com", sha256(otherToken), "cn", 0, 100, true, null, 2);

    db.createHost("h1", owner.id, "host-1", sha256(randomToken()));
    db.shareHost("h1", member.id, "member");
    db.setHostNode("h1", "n-a");

    db.createHost("h2", owner.id, "host-2", sha256(randomToken()));
    db.setHostNode("h2", "n-b");

    async function assign(assignToken: string, bearer: string): Promise<{ status: number; body: AssignBody }> {
      const res = await fetch(`http://127.0.0.1:${server!.actualPort}/api/nodes/assign`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ assign: assignToken }),
      });
      return { status: res.status, body: (await res.json()) as AssignBody };
    }

    // Own host on n-a: owner + shared member both present.
    const ok = await assign(auth.signAssignToken("h1", "n-a"), nodeToken);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.hostId, "h1");
    assert.equal(ok.body.auth?.ownerId, owner.id);
    assert.deepEqual(ok.body.auth?.userVers, {
      [String(owner.id)]: owner.ver,
      [String(member.id)]: member.ver,
    });
    // Field names must match the shared conformance fixture (guards cross-language drift).
    assert.deepEqual(
      Object.keys(ok.body.auth ?? {}).sort(),
      Object.keys(FIXTURE.assign.response.auth).sort(),
    );

    // Host assigned to another node: token is for n-a but host belongs to n-b → no auth.
    const foreign = await assign(auth.signAssignToken("h2", "n-a"), nodeToken);
    assert.equal(foreign.status, 200);
    assert.equal(foreign.body.hostId, "h2");
    assert.equal(foreign.body.auth, undefined);

    // Missing host: no auth.
    const ghost = await assign(auth.signAssignToken("ghost", "n-a"), nodeToken);
    assert.equal(ghost.status, 200);
    assert.equal(ghost.body.hostId, "ghost");
    assert.equal(ghost.body.auth, undefined);
  } finally {
    if (server !== null) await new Promise<void>((r) => server!.server.close(() => r()));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
