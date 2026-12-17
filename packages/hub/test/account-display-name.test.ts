/**
 * account-display-name.test.ts — 账号展示名（display_name）需求。
 *
 * 覆盖：纯函数（有效展示名/校验/外部昵称规范化/占位名）、PATCH /api/account、
 * 登录响应带 displayName、新账号默认占位名、存量回填、绑定不覆盖、管理员代改。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { HubDb, type UserRow } from "../src/db.ts";
import { HubAuth, hashPassword } from "../src/auth.ts";
import { createSqliteStore } from "../src/store.ts";
import { Jwt } from "../src/jwt.ts";
import { TunnelRegistry } from "../src/tunnel.ts";
import { EventHub } from "../src/events.ts";
import { startHubServer } from "../src/server.ts";
import type { RunningHub } from "../src/server.ts";
import type { HubConfig } from "../src/config.ts";
import {
  backfillDisplayNames,
  defaultDisplayName,
  effectiveDisplayName,
  sanitizeExternalName,
  validateDisplayName,
} from "../src/display-name.ts";
import { AdminError, listAudit, setDisplayName as adminSetDisplayName } from "../src/admin.ts";
import type { AdminCtx } from "../src/admin.ts";

const config: HubConfig = {
  host: "127.0.0.1",
  port: 0,
  dbPath: ":memory:",
  jwtKeyPath: "",
  behindProxy: false,
  email: { provider: "log", from: "noreply@test.local" },
  sms: { provider: "log" },
  captcha: { provider: "none" },
  registration: "open",
};

function row(overrides: Partial<UserRow> = {}): UserRow {
  return {
    id: 1, name: "u1", displayName: null, passwordHash: "x", ver: 1, createdAt: "x", mustChange: 0,
    email: null, emailVerified: 0, totpSecret: null, failedAttempts: 0, lockedUntil: null,
    phone: null, phoneVerified: 0, accountStatus: "active", role: "user",
    planStatus: null, planExpiresAt: null, trialStartedAt: null, freeSinceAt: null, lastLoginAt: null,
    wxwebOpenid: null, wxappOpenid: null, wechatUnionid: null, wechatNickname: null, wechatAvatar: null,
    appleSub: null, appleEmail: null, appleFullName: null, changeSeq: 0,
    ...overrides,
  };
}

test("effectiveDisplayName：displayName 非空取它，否则回退 name", () => {
  assert.equal(effectiveDisplayName(row({ displayName: null })), "u1");
  assert.equal(effectiveDisplayName(row({ displayName: "" })), "u1");
  assert.equal(effectiveDisplayName(row({ displayName: "张三" })), "张三");
});

test("validateDisplayName：1–32 grapheme，拒绝空白/控制字符/超长，trim 后返回", () => {
  assert.equal(validateDisplayName("  张三  "), "张三");
  assert.equal(validateDisplayName(" "), null);
  assert.equal(validateDisplayName("a\nb"), null);
  assert.equal(validateDisplayName("a\u0000b"), null);
  assert.equal(validateDisplayName("好".repeat(32)), "好".repeat(32));
  assert.equal(validateDisplayName("好".repeat(33)), null);
  // 多码位 emoji 按用户可见字符计 1
  assert.equal(validateDisplayName("👨‍👩‍👧‍👦".repeat(32))?.length! > 0, true);
  assert.equal(validateDisplayName("👨‍👩‍👧‍👦".repeat(33)), null);
  assert.equal(validateDisplayName(123), null);
});

test("sanitizeExternalName：trim；空/控制字符 → null；超长按 grapheme 截断", () => {
  assert.equal(sanitizeExternalName(" 小明 "), "小明");
  assert.equal(sanitizeExternalName(""), null);
  assert.equal(sanitizeExternalName(null), null);
  assert.equal(sanitizeExternalName("a\tb"), null);
  const long = "a".repeat(40);
  assert.equal(sanitizeExternalName(long), "a".repeat(32));
  // 不拆多码位 emoji
  const emo = "👨‍👩‍👧‍👦".repeat(33);
  assert.equal(sanitizeExternalName(emo), "👨‍👩‍👧‍👦".repeat(32));
});

test("defaultDisplayName：zh/缺省用中文品牌，其它语言回退英文；超长时不超 32", () => {
  assert.equal(defaultDisplayName(7, "zh"), "鲸语通用户7");
  assert.equal(defaultDisplayName(7), "鲸语通用户7");
  assert.equal(defaultDisplayName(7, "en"), "WhaleLink User 7");
  assert.equal(defaultDisplayName(7, "fr"), "WhaleLink User 7");
  const huge = defaultDisplayName(Number.MAX_SAFE_INTEGER, "en");
  assert.ok(Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(huge)).length <= 32);
  assert.ok(huge.endsWith(String(Number.MAX_SAFE_INTEGER)));
});

// ---- HTTP 端到端 ----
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
    email: config.email,
    sms: config.sms,
    captcha: config.captcha,
    registration: config.registration,
    wechatLogin: { appid: "wxappid", appSecret: "secret", redirectUri: "https://rdsh.cn/api/wechat/login/callback" },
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

async function loginCookie(name: string, password: string): Promise<string> {
  const r = await req("POST", "/api/auth/login", { name, password });
  assert.equal(r.status, 200);
  return `rdsh_hub_session=${r.json.accessToken as string}`;
}

test.before(start);
test.after(stop);

test("PATCH /api/account：校验 + 成功 + GET/登录响应都带 displayName", async () => {
  const u = db.createUser("alice", await hashPassword("pw123456"));
  const cookie = await loginCookie("alice", "pw123456");
  // 初始：登录响应 displayName 回退 name
  const login = await req("POST", "/api/auth/login", { name: "alice", password: "pw123456" });
  assert.equal((login.json.user as Record<string, unknown>).displayName, "alice");
  // 校验失败
  for (const bad of ["", "   ", "a\nb", "a".repeat(33)]) {
    const r = await req("PATCH", "/api/account", { displayName: bad }, cookie);
    assert.equal(r.status, 400, `bad value should 400: ${JSON.stringify(bad)}`);
  }
  // 未登录
  const unauth = await req("PATCH", "/api/account", { displayName: "张三" });
  assert.equal(unauth.status, 401);
  // 成功
  const ok = await req("PATCH", "/api/account", { displayName: " 张三 " }, cookie);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.displayName, "张三");
  const acc = await req("GET", "/api/account", undefined, cookie);
  assert.equal(acc.json.displayName, "张三");
  assert.equal(db.getUserById(u.id)!.displayName, "张三");
  // name 未变
  assert.equal(db.getUserById(u.id)!.name, "alice");
  // 审计
  const audits = await listAudit(createSqliteStore(db), { userId: u.id, event: "account.display_name.set" });
  assert.equal(audits.length, 1);
});

test("重名允许：两个账号可设相同 displayName，登录与授权不受影响", async () => {
  db.createUser("bob", await hashPassword("pw123456"));
  const cookie = await loginCookie("bob", "pw123456");
  const r = await req("PATCH", "/api/account", { displayName: "张三" }, cookie);
  assert.equal(r.status, 200);
  assert.equal(db.getUserByName("bob")!.displayName, "张三");
  assert.notEqual(db.getUserByName("bob")!.name, "张三");
});

test("新邮箱注册：初始为本地化占位名（不是邮箱）", async () => {
  const r = await req("POST", "/api/auth/register", { channel: "email", identifier: "new@test.com", password: "pw123456", lang: "en" });
  assert.equal(r.status, 200);
  const u = db.getUserByEmail("new@test.com")!;
  assert.equal(u.name, "new@test.com");
  assert.equal(u.displayName, `WhaleLink User ${u.id}`);
});

test("管理员代改：operator 可改、readonly 拒绝、审计带 reason", async () => {
  const target = db.createUser("carol", "hash").id;
  const opId = db.createUser("op", "hash").id;
  db.setRole(opId, "operator");
  const roId = db.createUser("ro", "hash").id;
  db.setRole(roId, "readonly");
  const store = createSqliteStore(db);
  const ctx = (actorId: number, role: string): AdminCtx => ({ actorId, role, ip: "127.0.0.1" });
  await adminSetDisplayName(store, ctx(opId, "operator"), target, "Carol", "客服代改");
  assert.equal(db.getUserById(target)!.displayName, "Carol");
  const audits = await listAudit(store, { userId: target, event: "admin.user.display-name.set" });
  assert.equal(audits.length, 1);
  assert.ok(audits[0]!.detailJson.includes("客服代改"));
  await assert.rejects(
    adminSetDisplayName(store, ctx(roId, "readonly"), target, "X", "nope"),
    (e: unknown) => e instanceof AdminError && e.code === "FORBIDDEN",
  );
});

test("绑定微信不覆盖已有展示名", async () => {
  const u = db.createUser("dave", "hash");
  db.setDisplayName(u.id, "自定义名");
  db.bindWechat(u.id, "openid-d", "unionid-d", "微信昵称", null);
  assert.equal(db.getUserById(u.id)!.displayName, "自定义名");
  // 解绑也不清展示名
  db.clearWechat(u.id);
  assert.equal(db.getUserById(u.id)!.displayName, "自定义名");
});

test("存量回填：wx_/apple- 回填昵称、其余不动、幂等", async () => {
  const mem = new HubDb(":memory:");
  const wx = mem.createWechatUser("wx_abc", "oid", "un", "小明", null);
  const apple = mem.createAppleUser("apple-123", "sub-123", null, "Apple Name");
  const plain = mem.createUser("plain@x.com", "hash");
  const store = createSqliteStore(mem);
  assert.equal(await backfillDisplayNames(store), 2);
  assert.equal(mem.getUserById(wx.id)!.displayName, "小明");
  assert.equal(mem.getUserById(apple.id)!.displayName, "Apple Name");
  assert.equal(mem.getUserById(plain.id)!.displayName, null);
  // 幂等
  assert.equal(await backfillDisplayNames(store), 0);
  mem.close();
});

test("存量回填：wx_ 无昵称 → 占位名；已有 displayName 不被覆盖", async () => {
  const mem = new HubDb(":memory:");
  const wx = mem.createWechatUser("wx_nickless", "oid2", null, null, null);
  const preset = mem.createWechatUser("wx_preset", "oid3", null, "别名", null);
  mem.setDisplayName(preset.id, "用户自定义");
  const store = createSqliteStore(mem);
  await backfillDisplayNames(store);
  assert.equal(mem.getUserById(wx.id)!.displayName, `鲸语通用户${wx.id}`);
  assert.equal(mem.getUserById(preset.id)!.displayName, "用户自定义");
  mem.close();
});

test("微信自动建号：有昵称用昵称、无昵称用占位名", async () => {
  const seed = (token: string, openid: string, nickname: string | null): void => {
    db.setWechatFlow(token, "pending", null, JSON.stringify({ openid, unionid: `u-${openid}`, nickname, avatar: null, app: false }), null, Date.now() + 60_000);
  };
  seed("tok-1", "oid-1", "小明");
  const r1 = await req("POST", "/api/wechat/confirm", { token: "tok-1" });
  assert.equal(r1.status, 200);
  assert.equal((r1.json.user as Record<string, unknown>).displayName, "小明");
  const u1 = db.getUserByWxwebOpenid("oid-1")!;
  assert.ok(u1.name.startsWith("wx_"));
  assert.equal(u1.displayName, "小明");

  seed("tok-2", "oid-2", null);
  const r2 = await req("POST", "/api/wechat/confirm", { token: "tok-2" });
  assert.equal(r2.status, 200);
  const u2 = db.getUserByWxwebOpenid("oid-2")!;
  assert.equal(u2.displayName, `鲸语通用户${u2.id}`);
});
