/**
 * host-share-identity.test.ts — 主机共享：用户名 / 邮箱 / 手机号指定目标 + 列表展示。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { HubDb } from "../src/db.ts";
import { HubAuth, hashPassword } from "../src/auth.ts";
import { createSqliteStore } from "../src/store.ts";
import { Jwt } from "../src/jwt.ts";
import { TunnelRegistry } from "../src/tunnel.ts";
import { EventHub } from "../src/events.ts";
import { startHubServer } from "../src/server.ts";
import { listAudit } from "../src/admin.ts";
import type { RunningHub } from "../src/server.ts";

let server: RunningHub | null = null;
let base = "";
let db: HubDb;

async function start(): Promise<void> {
  db = new HubDb(":memory:");
  const auth = new HubAuth(createSqliteStore(db), (id) => db.getUserById(id), new Jwt(Buffer.from("test-key-0123456789abcdef")));
  server = await startHubServer({
    host: "127.0.0.1",
    port: 0,
    db,
    auth,
    tunnels: new TunnelRegistry(),
    events: new EventHub(),
    portalDir: "/nonexistent-portal",
  });
  base = `http://127.0.0.1:${server.actualPort}`;
}

async function stop(): Promise<void> {
  if (server !== null) {
    await new Promise<void>((r) => server!.server.close(() => r()));
    db.close();
    server = null;
  }
}

async function req(method: string, path: string, body?: unknown, cookie?: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json", ...(cookie !== undefined ? { cookie } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

async function loginCookie(name: string): Promise<string> {
  const r = await req("POST", "/api/auth/login", { name, password: "pw123456" });
  assert.equal(r.status, 200);
  return `rdsh_hub_session=${r.json.accessToken as string}`;
}

async function makeOwner(tag: string): Promise<{ ownerId: number; cookie: string; hostId: string }> {
  const owner = db.createUser(`owner-${tag}`, await hashPassword("pw123456"));
  const cookie = await loginCookie(`owner-${tag}`);
  const hostId = `host-${tag}`;
  db.createHost(hostId, owner.id, `host-${tag}`, `token-${tag}`, undefined);
  return { ownerId: owner.id, cookie, hostId };
}

test.before(start);
test.after(stop);

test("按邮箱 / 用户名共享，列表返回 displayName（identifier）", async () => {
  const { ownerId, hostId, cookie } = await makeOwner("by-email");
  const target = db.createUser("target-user", await hashPassword("pw123456"));
  db.setEmail(target.id, "target@example.com");
  db.setDisplayName(target.id, "张三");

  const r = await req("POST", `/api/hosts/${hostId}/share`, { identifier: "Target@Example.com" }, cookie);
  assert.equal(r.status, 200);
  const list = await req("GET", `/api/hosts/${hostId}/share`, undefined, cookie);
  const shares = list.json.shares as Array<Record<string, unknown>>;
  assert.equal(shares.length, 1);
  assert.equal(shares[0]!.userId, target.id);
  assert.equal(shares[0]!.displayName, "张三");
  assert.equal(shares[0]!.identifier, "target@example.com");
  assert.equal(db.getShare(hostId, target.id)!.viaIdentifier, "target@example.com");
  const audits = await listAudit(createSqliteStore(db), { userId: ownerId, event: "host.share" });
  assert.equal(audits.length, 1);
  assert.ok(audits[0]!.detailJson.includes("target@example.com"));

  // 用用户名共享同一用户：不新增重复行，标识更新为最近一次指定值
  const r2 = await req("POST", `/api/hosts/${hostId}/share`, { identifier: "target-user" }, cookie);
  assert.equal(r2.status, 200);
  const list2 = await req("GET", `/api/hosts/${hostId}/share`, undefined, cookie);
  const s2 = list2.json.shares as Array<Record<string, unknown>>;
  assert.equal(s2.length, 1);
  assert.equal(s2[0]!.identifier, "target-user");
});

test("按手机号共享：11 位 / +86 / 空格连字符都定位同一账号", async () => {
  const { hostId, cookie } = await makeOwner("by-phone");
  const target = db.createUser("phone-user", await hashPassword("pw123456"));
  db.setPhone(target.id, "+8613800138000");
  for (const input of ["13800138000", "+8613800138000", "138 0013-8000"]) {
    const r = await req("POST", `/api/hosts/${hostId}/share`, { identifier: input }, cookie);
    assert.equal(r.status, 200, `input ${input}`);
  }
  const list = await req("GET", `/api/hosts/${hostId}/share`, undefined, cookie);
  const shares = list.json.shares as Array<Record<string, unknown>>;
  assert.equal(shares.length, 1);
  assert.equal(shares[0]!.identifier, "+8613800138000");
});

test("旧字段 name 兼容；identifier 与 name 同时给 → 400", async () => {
  const { hostId, cookie } = await makeOwner("legacy");
  db.createUser("legacy-target", await hashPassword("pw123456"));
  const ok = await req("POST", `/api/hosts/${hostId}/share`, { name: "legacy-target" }, cookie);
  assert.equal(ok.status, 200);
  const both = await req("POST", `/api/hosts/${hostId}/share`, { identifier: "legacy-target", name: "legacy-target" }, cookie);
  assert.equal(both.status, 400);
});

test("不存在 → SHARE_TARGET_NOT_FOUND；跨列冲突 → SHARE_TARGET_AMBIGUOUS", async () => {
  const { hostId, cookie } = await makeOwner("errors");
  const nf = await req("POST", `/api/hosts/${hostId}/share`, { identifier: "no-such-user@example.com" }, cookie);
  assert.equal(nf.status, 400);
  assert.equal((nf.json.error as Record<string, unknown>).code, "SHARE_TARGET_NOT_FOUND");

  // 用户名恰是另一账号的手机号 → 同一输入命中两个不同用户
  db.createUser("13800138001", await hashPassword("pw123456"));
  const phoneOwner = db.createUser("another-phone-owner", await hashPassword("pw123456"));
  db.setPhone(phoneOwner.id, "+8613800138001");
  const amb = await req("POST", `/api/hosts/${hostId}/share`, { identifier: "13800138001" }, cookie);
  assert.equal(amb.status, 400);
  assert.equal((amb.json.error as Record<string, unknown>).code, "SHARE_TARGET_AMBIGUOUS");

  const tooLong = await req("POST", `/api/hosts/${hostId}/share`, { identifier: "x".repeat(255) }, cookie);
  assert.equal(tooLong.status, 400);
  assert.equal((tooLong.json.error as Record<string, unknown>).code, "BAD_REQUEST");
});

test("旧共享记录回退 name；标识失效（邮箱解绑）后回退 name", async () => {
  const { hostId, cookie } = await makeOwner("fallback");
  const t = db.createUser("fallback-user", await hashPassword("pw123456"));
  db.shareHost(hostId, t.id, "member"); // 旧记录：无 via_identifier
  const list = await req("GET", `/api/hosts/${hostId}/share`, undefined, cookie);
  const s = list.json.shares as Array<Record<string, unknown>>;
  assert.equal(s[0]!.identifier, "fallback-user");

  db.setEmail(t.id, "fallback@example.com");
  await req("POST", `/api/hosts/${hostId}/share`, { identifier: "fallback@example.com" }, cookie);
  const list2 = await req("GET", `/api/hosts/${hostId}/share`, undefined, cookie);
  assert.equal((list2.json.shares as Array<Record<string, unknown>>)[0]!.identifier, "fallback@example.com");
  db.clearEmail(t.id);
  const list3 = await req("GET", `/api/hosts/${hostId}/share`, undefined, cookie);
  assert.equal((list3.json.shares as Array<Record<string, unknown>>)[0]!.identifier, "fallback-user");
});

test("失败限流：同一用户连续失败 10 次后返回 429", async () => {
  const { hostId, cookie } = await makeOwner("ratelimit");
  for (let i = 0; i < 10; i++) {
    const r = await req("POST", `/api/hosts/${hostId}/share`, { identifier: `missing-${i}@example.com` }, cookie);
    assert.equal(r.status, 400);
  }
  const blocked = await req("POST", `/api/hosts/${hostId}/share`, { identifier: "missing@example.com" }, cookie);
  assert.equal(blocked.status, 429);
  assert.equal((blocked.json.error as Record<string, unknown>).code, "RATE_LIMITED");
});
