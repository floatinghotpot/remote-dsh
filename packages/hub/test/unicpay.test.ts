/**
 * unicpay.test.ts — feature 121 hub 侧契约修复（H1–H6）行为测试。
 *
 * 覆盖：身份 users.id（H1）、换档 plan_id（H2）、时间戳新鲜度（H3）、金额比对（H4）、
 * 未知单/用户 ack 化（H5）、去 environment（H6a）、乱序单调守卫（H6b）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";
import { HubDb } from "../src/db.ts";
import { HubAuth, hashPassword } from "../src/auth.ts";
import { createSqliteStore } from "../src/store.ts";
import { Jwt } from "../src/jwt.ts";
import { TunnelRegistry } from "../src/tunnel.ts";
import { EventHub } from "../src/events.ts";
import { startHubServer } from "../src/server.ts";
import type { RunningHub } from "../src/server.ts";
import type { HubRuntime } from "../src/api.ts";
import { normalizeHubConfig } from "../src/config.ts";
import type { HubConfig } from "../src/config.ts";
import { CREDITS_MICRO_PER_CREDIT } from "../src/credits.ts";

let server: RunningHub | null = null;
let base = "";
let db: HubDb;
let runtime: HubRuntime;
let auth: HubAuth;
let config: HubConfig;

const webhookSecret = "wh-secret-0123456789abcdef";

/** 原始形状的夹具（与 hub.json 一致）；`start()` 里经 normalizeHubConfig 归一化 —— 
 *  生产走 loadHubConfig()，同样会归一化，测试必须对齐否则 `credits` 等派生字段为 undefined。 */
const rawConfig = {
  host: "127.0.0.1",
  port: 0,
  dbPath: ":memory:",
  jwtKeyPath: "",
  behindProxy: false,
  email: { provider: "log", from: "noreply@test.local" },
  sms: { provider: "log" },
  captcha: { provider: "none" },
  registration: "open",
  billing: {
    plans: [
      { id: "plus_monthly", name: "Plus", hosts: 5, priceCny: 30, intervalMonths: 1, bonusCredits: 1900 },
      { id: "pro_monthly", name: "Pro", hosts: 10, priceCny: 50, intervalMonths: 1, bonusCredits: 3400 },
    ],
    // 渠道加量：微信支付 +10%（第三方渠道费低于应用商店）。
    channelBonus: { wechatpay: 1.1 },
    // 点数档位改由配置提供（原先硬编码在 credits.ts）→ 测试配置里必须给全 6 档。
    credits: [
      { id: "credits_1_usd", package: { credits: 800 }, priceCny: 8, priceUsd: 0.99 },
      { id: "credits_5_usd", package: { credits: 5000 }, priceCny: 38, priceUsd: 4.99 },
      { id: "credits_10_usd", package: { credits: 12000 }, priceCny: 68, priceUsd: 9.99 },
      { id: "credits_20_usd", package: { credits: 25000 }, priceCny: 138, priceUsd: 19.99 },
      { id: "credits_50_usd", package: { credits: 65000 }, priceCny: 348, priceUsd: 49.99 },
      { id: "credits_100_usd", package: { credits: 140000 }, priceCny: 698, priceUsd: 99.99 },
    ],
    unicpay: { appId: "rdsh", baseUrl: "http://127.0.0.1:0", authSecret: "auth-secret-0123456789", webhookSecret },
  },
};

/** 模拟 unicpay 平台 store/verify：捕获转发体并返回 canned 响应。 */
let capturedVerify: { body: Record<string, unknown>; authorization: string } | null = null;
/** A 类下单（initiate）转发给平台的请求体（用于断言 orderType/goodsId）。 */
let capturedInitiate: Record<string, unknown> | null = null;
/** A 类 prepay 转发给平台的请求体（用于断言 openid/clientIp，feature 36）。 */
let capturedPrepay: Record<string, unknown> | null = null;
let mockServer: http.Server | null = null;
/** /v1/pay/order 的 canned 状态（各测试自行设置）。 */
let mockOrderStatus = "pending";
let mockOrderAmount = 800;
let initCounter = 0;
/** store/verify 的 canned 响应（null = 用默认订阅体）；配合 mockVerifyStatus 模拟上游成败。 */
let mockVerifyStatus = 200;
let mockVerifyBody: Record<string, unknown> | null = null;

function startMock(): Promise<string> {
  mockServer = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      if (req.url === "/v1/pay/initiate" && req.method === "POST") {
        capturedInitiate = data === "" ? {} : (JSON.parse(data) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ticket: "tkt-test", paymentId: "pay-" + ++initCounter }));
      } else if (req.url !== undefined && req.url.startsWith("/v1/pay/order?") && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: mockOrderStatus, amount: mockOrderAmount, goodsId: "credits_1_usd", orderType: "payment", channelOrderNo: "ch-test" }));
      } else if (req.url === "/v1/pay/prepay" && req.method === "POST") {
        capturedPrepay = data === "" ? {} : (JSON.parse(data) as Record<string, unknown>);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ nativeUrl: "weixin://pay/test" }));
      } else if (req.url === "/v1/pay/store/verify" && req.method === "POST") {
        capturedVerify = {
          body: data === "" ? {} : (JSON.parse(data) as Record<string, unknown>),
          authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : "",
        };
        const vbody = mockVerifyBody ?? { goodsId: "plus_monthly", orderType: "subscription", purchase: "purchased" };
        res.writeHead(mockVerifyStatus, { "content-type": "application/json" });
        res.end(JSON.stringify(vbody));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
  });
  return new Promise((resolve) => {
    mockServer!.listen(0, "127.0.0.1", () => {
      const a = mockServer!.address();
      resolve(`http://127.0.0.1:${typeof a === "object" && a !== null ? a.port : 0}`);
    });
  });
}

async function start(): Promise<void> {
  db = new HubDb(":memory:");
  auth = new HubAuth(createSqliteStore(db), (id) => db.getUserById(id), new Jwt(Buffer.from("test-key-0123456789abcdef")));
  const tunnels = new TunnelRegistry();
  const events = new EventHub();
  config = normalizeHubConfig(rawConfig);
  runtime = { config, db, store: createSqliteStore(db), auth, tunnels, events };
  const mockUrl = await startMock();
  config.billing!.unicpay!.baseUrl = mockUrl;
  server = await startHubServer({
    host: "127.0.0.1",
    port: 0,
    db,
    auth,
    tunnels,
    events,
    portalDir: "/nonexistent-portal",
    email: config.email,
    sms: config.sms,
    captcha: config.captcha,
    registration: config.registration,
    billing: config.billing,
  });
  base = `http://127.0.0.1:${server.actualPort}`;
}

async function stop(): Promise<void> {
  if (server !== null) {
    await new Promise<void>((r) => server!.server.close(() => r()));
    db.close();
    server = null;
  }
  if (mockServer !== null) {
    await new Promise<void>((r) => mockServer!.close(() => r()));
    mockServer = null;
  }
}

/** 按 unicpay 03-webhook 契约构造签名：canonical = `<ts>.<nonce>.<rawBody>`。 */
function sign(body: string, ts: number, nonce: string): string {
  return createHmac("sha256", webhookSecret).update(`${ts}.${nonce}.${body}`).digest("hex");
}

async function postWebhook(
  payload: unknown,
  opts: { tsSeconds?: number; nonce?: string; secret?: string } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const tsSeconds = opts.tsSeconds ?? Math.floor(Date.now() / 1000);
  const nonce = opts.nonce ?? "0123456789abcdef";
  const body = JSON.stringify(payload);
  const res = await fetch(base + "/api/billing/unicpay/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-webhook-timestamp": String(tsSeconds),
      "x-webhook-nonce": nonce,
      "x-webhook-signature": sign(body, tsSeconds, nonce),
    },
    body,
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

function subEvent(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    eventId: "evt-0000000000000000",
    eventType: "subscription.renewed",
    appId: "rdsh",
    userId: "",
    goodsId: "plus_monthly",
    subscriptionId: "sub-1",
    store: "apple",
    status: "active",
    expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    willRenew: true,
    ...overrides,
  };
}

test("GET /api/credits/tiers：公开返回 6 档（portal 不再写死）", async () => {
  const res = await fetch(base + "/api/credits/tiers");
  assert.equal(res.status, 200);
  const json = (await res.json()) as { tiers: Array<{ id: string; credits: number; priceCny: number; priceUsd?: number }> };
  assert.equal(json.tiers.length, 6);
  assert.deepEqual(json.tiers[0], { id: "credits_1_usd", credits: 800, priceCny: 8, priceUsd: 0.99 });
  assert.equal(json.tiers[5].id, "credits_100_usd");
  assert.equal(json.tiers[5].credits, 140000);
});

test("A 类下单代理：**点数档位**也认（真机发现 unknown goodsId 回归）", async () => {
  const user = db.createUser("wh-recharge", await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  capturedInitiate = null;
  const res = await fetch(base + "/api/billing/unicpay/initiate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ goodsId: "credits_1_usd", scene: "app" }),
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(json.payParams, { nativeUrl: "weixin://pay/test" });
  // 转发给平台的是**一次性 payment**（不是 subscription），goodsId 就是点数档位
  assert.equal(capturedInitiate?.goodsId, "credits_1_usd");
  assert.equal(capturedInitiate?.orderType, "payment");
});

test("A 类下单代理：订阅仍走 subscription（不回归）", async () => {
  const user = db.createUser("wh-sub-init", await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  capturedInitiate = null;
  const res = await fetch(base + "/api/billing/unicpay/initiate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ goodsId: "plus_monthly", scene: "app" }),
  });
  assert.equal(res.status, 200);
  assert.equal(capturedInitiate?.goodsId, "plus_monthly");
  assert.equal(capturedInitiate?.orderType, "subscription");
});

test("A 类下单 h5：prepay 载荷含 clientIp 且不含 openid（R4）", async () => {
  const user = db.createUser("wh-h5", await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  capturedPrepay = null;
  const res = await fetch(base + "/api/billing/unicpay/initiate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ goodsId: "plus_monthly", scene: "h5" }),
  });
  assert.equal(res.status, 200);
  assert.equal(typeof capturedPrepay?.clientIp, "string");
  assert.ok((capturedPrepay?.clientIp as string).length > 0);
  assert.ok(!("openid" in (capturedPrepay ?? {})));
});

test("A 类下单 jsapi：prepay 载荷含 openid（R3）", async () => {
  const user = db.createUser("wh-jsapi", await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  const openidToken = auth.issueOpenidToken(user.id, "o-test");
  capturedPrepay = null;
  const res = await fetch(base + "/api/billing/unicpay/initiate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, cookie: `rdsh_openid=${openidToken}` },
    body: JSON.stringify({ goodsId: "plus_monthly", scene: "jsapi" }),
  });
  assert.equal(res.status, 200);
  assert.equal(capturedPrepay?.openid, "o-test");
});

test("A 类下单 jsapi 缺 openid：400 JSAPI_OPENID_REQUIRED（R3）", async () => {
  const user = db.createUser("wh-jsapi-nooid", await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  const res = await fetch(base + "/api/billing/unicpay/initiate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ goodsId: "plus_monthly", scene: "jsapi" }),
  });
  assert.equal(res.status, 400);
  const json = (await res.json()) as { error: { code: string } };
  assert.equal(json.error.code, "JSAPI_OPENID_REQUIRED");
});

async function makeUserAndInitiate(name: string, goodsId = "credits_1_usd"): Promise<{ user: ReturnType<HubDb["createUser"]>; token: string; appOrderId: string }> {
  const user = db.createUser(name, await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  const res = await fetch(base + "/api/billing/unicpay/initiate", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ goodsId, scene: "app" }),
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as Record<string, unknown>;
  return { user, token, appOrderId: String(json.appOrderId) };
}

async function checkOrder(token: string, appOrderId: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(base + "/api/billing/order/check", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ appOrderId }),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

test("order/check：平台已支付但 webhook 未达 ⇒ 主动查单并补发（AC1+AC2）", async () => {
  mockOrderStatus = "paid"; mockOrderAmount = 800;
  const { user, token, appOrderId } = await makeUserAndInitiate("wh-check");
  // 下单即落库 ticket + paymentId（AC1）
  const order = db.getOrder(appOrderId);
  assert.equal(order?.ticket, "tkt-test");
  assert.ok(order?.paymentId !== null && order?.paymentId !== undefined && order.paymentId.startsWith("pay-"));
  assert.equal(db.getCreditBalances(user.id).total, 0);

  const r = await checkOrder(token, appOrderId);
  assert.equal(r.status, 200);
  assert.equal(r.json.status, "paid");
  assert.equal(r.json.delivered, true);
  // 800 点数 → 8,000,000 微单位
  assert.equal(db.getCreditBalances(user.id).total, 8000000);
});

test("order/check：webhook 已入账后再查 ⇒ 不重复发放（AC3）", async () => {
  mockOrderStatus = "paid"; mockOrderAmount = 800;
  const { user, token, appOrderId } = await makeUserAndInitiate("wh-idem");
  const orderPaymentId = db.getOrder(appOrderId)?.paymentId ?? "";
  const wh = await postWebhook({ eventType: "payment.succeeded", paymentId: orderPaymentId, appOrderId, amount: 800, goodsType: "consumable" });
  assert.equal(wh.status, 200);
  assert.equal(db.getCreditBalances(user.id).total, 8000000);

  const r = await checkOrder(token, appOrderId);
  assert.equal(r.status, 200);
  assert.equal(r.json.status, "paid");
  assert.equal(r.json.delivered, true);
  assert.equal(db.getCreditBalances(user.id).total, 8000000); // 不变
});

test("order/check：他人订单 ⇒ 404 且不泄露（AC4）", async () => {
  mockOrderStatus = "pending";
  const a = await makeUserAndInitiate("wh-own");
  const bUser = db.createUser("wh-other", await hashPassword("pw123456"));
  const bToken = (await auth.issueTokens(bUser)).accessToken;
  const r = await checkOrder(bToken, a.appOrderId);
  assert.equal(r.status, 404);
});

test("order/check：平台未支付 ⇒ pending；已支付但金额不符 ⇒ 不入账（AC5+AC6）", async () => {
  mockOrderStatus = "pending";
  const p = await makeUserAndInitiate("wh-pending");
  const rp = await checkOrder(p.token, p.appOrderId);
  assert.equal(rp.status, 200);
  assert.equal(rp.json.status, "pending");
  assert.equal(rp.json.delivered, false);
  assert.equal(db.getCreditBalances(p.user.id).total, 0);

  mockOrderStatus = "paid"; mockOrderAmount = 999; // 与订单 ¥8（800 分）不符
  const m = await makeUserAndInitiate("wh-mismatch");
  const rm = await checkOrder(m.token, m.appOrderId);
  assert.equal(rm.status, 502);
  assert.equal(db.getCreditBalances(m.user.id).total, 0);
});

test("order/check：订阅补发（平台已支付但 webhook 未达）⇒ 激活订阅（R7）", async () => {
  mockOrderStatus = "paid"; mockOrderAmount = 3000; // 测试配置里 plus_monthly ¥30 → 3000 分
  const { user, token, appOrderId } = await makeUserAndInitiate("wh-sub-check", "plus_monthly");
  assert.notEqual(db.getUserById(user.id).planStatus, "subscribed"); // 新用户默认无套餐
  const r = await checkOrder(token, appOrderId);
  assert.equal(r.status, 200);
  assert.equal(r.json.status, "paid");
  assert.equal(r.json.delivered, true);
  assert.equal(db.getUserById(user.id).planStatus, "subscribed");
});

test("markOrderPaidIfCreated 原子守卫：第二次跃迁返回 false", async () => {
  const user = db.createUser("wh-atomic", await hashPassword("pw123456"));
  const order = db.createOrder("ord-atomic", user.id, "credits_1_usd", 8);
  assert.equal(db.markOrderPaidIfCreated(order.id, "unicpay", "p1"), true);
  assert.equal(db.markOrderPaidIfCreated(order.id, "unicpay", "p2"), false);
  assert.equal(db.getOrder("ord-atomic")?.status, "paid");
});

test.before(start);
test.after(stop);

test("H1: subscription 事件按不可变 users.id 反查并落订阅", async () => {
  const user = db.createUser("wh-user", await hashPassword("pw123456"));
  const r = await postWebhook(subEvent({ userId: String(user.id) }));
  assert.equal(r.status, 200);
  const sub = db.getSubscriptionBySubscriptionId("sub-1");
  assert.ok(sub !== null);
  assert.equal(sub.userId, user.id);
  assert.equal(sub.planId, "plus_monthly");
  assert.equal(sub.status, "active");
  assert.equal(db.getUserById(user.id).planStatus, "subscribed");
});

test("H5: 未知用户 → 200 ack（不再 4xx）", async () => {
  const r = await postWebhook(subEvent({ userId: "999999", subscriptionId: "sub-unknown" }));
  assert.equal(r.status, 200);
  assert.equal(r.json.ignored, "unknown userId");
  assert.equal(db.getSubscriptionBySubscriptionId("sub-unknown"), null);
});

test("R5/R6: subscription 未知 planId → 503；补配置后重投 → 授予订阅", async () => {
  const user = db.createUser("wh-sub-ug", await hashPassword("pw123456"));
  const evt = subEvent({ userId: String(user.id), subscriptionId: "sub-ug-1", goodsId: "no_such_plan" });
  const r1 = await postWebhook(evt);
  assert.equal(r1.status, 503);
  assert.notEqual(db.getUserById(user.id)!.planStatus, "subscribed");
  const plans = runtime.config.billing!.plans!;
  plans.push({ id: "no_such_plan", name: "X", hosts: 5, priceCny: 30, intervalMonths: 1, bonusCredits: 0 });
  try {
    const r2 = await postWebhook(evt);
    assert.equal(r2.status, 200);
    assert.equal(db.getUserById(user.id)!.planStatus, "subscribed");
    assert.equal(db.getSubscriptionBySubscriptionId("sub-ug-1")!.planId, "no_such_plan");
  } finally {
    const idx = plans.findIndex((p) => p.id === "no_such_plan");
    if (idx >= 0) plans.splice(idx, 1);
  }
});

test("H2: subscription.changed 换档 → plan_id 更新为新档", async () => {
  const user = db.getUserByName("wh-user")!;
  const r = await postWebhook(subEvent({ eventType: "subscription.changed", userId: String(user.id), goodsId: "pro_monthly" }));
  assert.equal(r.status, 200);
  const sub = db.getSubscriptionBySubscriptionId("sub-1");
  assert.equal(sub!.planId, "pro_monthly");
});

test("H6b: 到期时间只延长（旧事件不改短）", async () => {
  const user = db.getUserByName("wh-user")!;
  const later = new Date(Date.now() + 60 * 86_400_000).toISOString();
  const earlier = new Date(Date.now() + 10 * 86_400_000).toISOString();
  await postWebhook(subEvent({ userId: String(user.id), expiresAt: later }));
  await postWebhook(subEvent({ userId: String(user.id), expiresAt: earlier }));
  const sub = db.getSubscriptionBySubscriptionId("sub-1")!;
  assert.equal(sub.expiresAt, Date.parse(later));
});

test("R4: subscription.grace_period → 订阅行 grace，plan_status 保持 subscribed", async () => {
  const user = db.createUser("wh-grace", await hashPassword("pw123456"));
  const uid = String(user.id);
  const expiry = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await postWebhook(subEvent({ eventType: "subscription.renewed", userId: uid, subscriptionId: "sub-grace-1", status: "active", expiresAt: expiry }));
  const r = await postWebhook(subEvent({ eventType: "subscription.grace_period", userId: uid, subscriptionId: "sub-grace-1", status: "grace", expiresAt: expiry }));
  assert.equal(r.status, 200);
  assert.equal(db.getSubscriptionBySubscriptionId("sub-grace-1")!.status, "grace");
  // 宽限期仍有权益（03-webhook：grace 由 sweepBilling 在宽限结束后降 free）
  assert.equal(db.getUserById(user.id)!.planStatus, "subscribed");
});

test("R4: subscription.renewal_intent → 关续费不撤权（willRenew=false，到期时间不变）", async () => {
  const user = db.createUser("wh-renewal-intent", await hashPassword("pw123456"));
  const uid = String(user.id);
  const expiry = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await postWebhook(subEvent({ eventType: "subscription.renewed", userId: uid, subscriptionId: "sub-ri-1", status: "active", expiresAt: expiry }));
  // 03-webhook：`willRenew=false` 只表示「到期后不再续」，当期权益保留至 expiresAt
  const r = await postWebhook(subEvent({ eventType: "subscription.renewal_intent", userId: uid, subscriptionId: "sub-ri-1", status: "active", expiresAt: expiry, willRenew: false }));
  assert.equal(r.status, 200);
  const sub = db.getSubscriptionBySubscriptionId("sub-ri-1")!;
  assert.equal(sub.willRenew, false);
  assert.equal(sub.expiresAt, Date.parse(expiry));
  const after = db.getUserById(user.id)!;
  assert.equal(after.planStatus, "subscribed");
  assert.equal(after.planExpiresAt, Date.parse(expiry));
});

test("H6b: revoked 为终态，迟到的 renewed 不回退", async () => {
  const user = db.getUserByName("wh-user")!;
  await postWebhook(subEvent({ eventType: "subscription.revoked", userId: String(user.id), status: "revoked" }));
  assert.equal(db.getSubscriptionBySubscriptionId("sub-1")!.status, "revoked");
  const r = await postWebhook(subEvent({ userId: String(user.id), expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString() }));
  assert.equal(r.status, 200);
  assert.equal(db.getSubscriptionBySubscriptionId("sub-1")!.status, "revoked");
});

test("H6b: revoked 后迟到的 expired 也不撤权（plan_status 保持 subscribed）", async () => {
  const user = db.createUser("wh-revoked", await hashPassword("pw123456"));
  const uid = String(user.id);
  await postWebhook(subEvent({ userId: uid, subscriptionId: "sub-rev", status: "active", expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() }));
  assert.equal(db.getUserById(user.id).planStatus, "subscribed");
  await postWebhook(subEvent({ eventType: "subscription.revoked", userId: uid, subscriptionId: "sub-rev", status: "revoked" }));
  assert.equal(db.getSubscriptionBySubscriptionId("sub-rev")!.status, "revoked");
  assert.equal(db.getUserById(user.id).planStatus, "subscribed");
  // 迟到的 expired：revoked 终态应整条忽略，不得 setPlan(null) 撤权
  await postWebhook(subEvent({ eventType: "subscription.expired", userId: uid, subscriptionId: "sub-rev", status: "expired", expiresAt: new Date(Date.now() - 86_400_000).toISOString() }));
  assert.equal(db.getSubscriptionBySubscriptionId("sub-rev")!.status, "revoked");
  assert.equal(db.getUserById(user.id).planStatus, "subscribed");
});

test("R4: subscription.expired → grace（不再写 null/internal）", async () => {
  const user = db.createUser("wh-expire", await hashPassword("pw123456"));
  const uid = String(user.id);
  await postWebhook(subEvent({ eventType: "subscription.renewed", userId: uid, subscriptionId: "sub-expire-1", status: "active", expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() }));
  assert.equal(db.getUserById(user.id).planStatus, "subscribed");
  await postWebhook(subEvent({ eventType: "subscription.expired", userId: uid, subscriptionId: "sub-expire-1", status: "expired", expiresAt: new Date(Date.now() - 86_400_000).toISOString() }));
  const after = db.getUserById(user.id)!;
  assert.equal(after.planStatus, "grace");
  assert.notEqual(after.planStatus, "internal");
});

test("internal（专属账号）完全免计费：不落订阅行、不改写 plan", async () => {
  const user = db.createUser("wh-internal", await hashPassword("pw123456"));
  db.setPlan(user.id, "internal", null);
  const uid = String(user.id);

  // 续订（active）：不落订阅行、不覆盖 internal
  await postWebhook(subEvent({ eventType: "subscription.renewed", userId: uid, subscriptionId: "sub-int-1", status: "active", expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() }));
  assert.equal(db.getUserById(user.id)!.planStatus, "internal");
  assert.equal(db.getSubscriptionBySubscriptionId("sub-int-1"), null);

  // 到期（expired）：同样无副作用
  await postWebhook(subEvent({ eventType: "subscription.expired", userId: uid, subscriptionId: "sub-int-1", status: "expired", expiresAt: new Date(Date.now() - 86_400_000).toISOString() }));
  assert.equal(db.getUserById(user.id)!.planStatus, "internal");
  assert.equal(db.getSubscriptionBySubscriptionId("sub-int-1"), null);
});

test("R12: subscription.renewed（新订阅）→ 发首月赠点入 bonus_current", async () => {
  const user = db.createUser("wh-bonus-start", await hashPassword("pw123456"));
  const uid = String(user.id);
  await postWebhook(subEvent({ eventType: "subscription.renewed", userId: uid, subscriptionId: "sub-bonus-1", status: "active", expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() }));
  assert.equal(db.getUserById(user.id).planStatus, "subscribed");
  const b = db.getCreditBalances(user.id);
  assert.equal(b.bonusCurrent, 1900 * CREDITS_MICRO_PER_CREDIT);
});

test("R12: subscription.renewed → 结转 + 发下月赠点", async () => {
  const user = db.createUser("wh-bonus-renew", await hashPassword("pw123456"));
  const uid = String(user.id);
  await postWebhook(subEvent({ eventType: "subscription.renewed", userId: uid, subscriptionId: "sub-bonus-2", status: "active", expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() }));
  await postWebhook(subEvent({ eventType: "subscription.renewed", userId: uid, subscriptionId: "sub-bonus-2", status: "active", expiresAt: new Date(Date.now() + 60 * 86_400_000).toISOString() }));
  const b = db.getCreditBalances(user.id);
  assert.equal(b.bonusCarried, 1900 * CREDITS_MICRO_PER_CREDIT); // 第一期结转
  assert.equal(b.bonusCurrent, 1900 * CREDITS_MICRO_PER_CREDIT); // 第二期新发
});

test("R12/P2-2: subscription.changed 升级 → 补发差额（整额）", async () => {
  const user = db.createUser("wh-upgrade", await hashPassword("pw123456"));
  const uid = String(user.id);
  await postWebhook(subEvent({ eventType: "subscription.renewed", userId: uid, subscriptionId: "sub-up-1", status: "active", expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() }));
  assert.equal(db.getCreditBalances(user.id).bonusCurrent, 1900 * CREDITS_MICRO_PER_CREDIT);
  // Plus → Pro 升级（换档，expiresAt 顺延）
  await postWebhook(subEvent({ eventType: "subscription.changed", userId: uid, subscriptionId: "sub-up-1", goodsId: "pro_monthly", status: "active", expiresAt: new Date(Date.now() + 60 * 86_400_000).toISOString() }));
  // 差额 3400 − 1900 = 1500 → bonus_current 累积到 3400
  assert.equal(db.getCreditBalances(user.id).bonusCurrent, 3400 * CREDITS_MICRO_PER_CREDIT);
});

test("H3: 陈旧时间戳 → 401", async () => {
  const stale = Math.floor(Date.now() / 1000) - 600;
  const r = await postWebhook(subEvent({}), { tsSeconds: stale });
  assert.equal(r.status, 401);
});

test("H4: 金额不符 → 422 且不发货；金额一致 → 200 并激活订阅", async () => {
  const user = db.createUser("wh-payer", await hashPassword("pw123456"));
  db.createOrder("o1", user.id, "plus_monthly", 30); // 30 元 = 3000 分

  const wrong = await postWebhook({
    eventType: "payment.succeeded",
    paymentId: "p1",
    appOrderId: "o1",
    amount: 5000,
    currency: "CNY",
  });
  assert.equal(wrong.status, 422);
  assert.equal(db.getPaymentByChannelOrderId("unicpay", "p1"), null);

  const ok = await postWebhook({
    eventType: "payment.succeeded",
    paymentId: "p1",
    appOrderId: "o1",
    amount: 3000,
    currency: "CNY",
  });
  assert.equal(ok.status, 200);
  assert.ok(db.getPaymentByChannelOrderId("unicpay", "p1") !== null);
  assert.equal(db.getUserById(user.id).planStatus, "subscribed");
});

test("P2-2: A 类订阅重复购买 → 到期顺延（不重置）", async () => {
  const user = db.createUser("wh-restack", await hashPassword("pw123456"));
  const pay = (orderId: string, paymentId: string) => postWebhook({
    eventType: "payment.succeeded", paymentId, appOrderId: orderId, amount: 3000, currency: "CNY",
  });
  db.createOrder("o-r1", user.id, "plus_monthly", 30);
  await pay("o-r1", "pr1");
  const exp1 = db.getUserById(user.id)!.planExpiresAt!;
  assert.ok(exp1 > Date.now());
  db.createOrder("o-r2", user.id, "plus_monthly", 30);
  await pay("o-r2", "pr2");
  const after2 = db.getUserById(user.id)!;
  assert.ok(after2.planExpiresAt! > exp1, "重复购买应从原到期顺延而非从 now 重置");
});

test("H5: 未知订单 → 200 ack", async () => {
  const r = await postWebhook({ eventType: "payment.succeeded", paymentId: "p2", appOrderId: "nope", amount: 3000 });
  assert.equal(r.status, 200);
  assert.equal(r.json.ignored, "unknown or closed order");
});

test("H6a + H1: store/verify 转发用 users.id 且不带 environment", async () => {
  const user = db.createUser("wh-iap", await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  const res = await fetch(base + "/api/billing/unicpay/store/verify", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ store: "apple", storeProductId: "com.x.plus", receipt: "jws-receipt" }),
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as Record<string, unknown>;
  assert.equal(json.purchase, "purchased");
  assert.ok(capturedVerify !== null);
  assert.equal(capturedVerify.body.userId, String(user.id));
  assert.ok(!("environment" in capturedVerify.body));
  assert.equal(capturedVerify.authorization, "UnicPay-App rdsh");
});

test("store/verify: store 透传 —— huawei 通过，非法格式 400", async () => {
  const user = db.createUser("wh-huawei", await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  // 合法小写字母 store（huawei；未来 amazon 同理）透传成功
  const ok = await fetch(base + "/api/billing/unicpay/store/verify", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ store: "huawei", storeProductId: "plus_monthly", receipt: "purchaseData-json" }),
  });
  assert.equal(ok.status, 200);
  assert.equal(capturedVerify?.body.store, "huawei");
  // 非法格式（大写/数字/下划线/连字符/超长/空）在 hub 即拒绝，不透传
  for (const bad of ["Huawei", "store1", "store_1", "store-1", "a".repeat(33), ""]) {
    const r = await fetch(base + "/api/billing/unicpay/store/verify", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ store: bad, storeProductId: "plus_monthly", receipt: "r" }),
    });
    assert.equal(r.status, 400, `store=${JSON.stringify(bad)}`);
  }
});

test("store.purchase.succeeded → 入账 purchased 桶（幂等去重）", async () => {
  const user = db.createUser("wh-store", await hashPassword("pw123456"));
  const evt = {
    eventType: "store.purchase.succeeded",
    goodsId: "credits_1_usd",
    goodsType: "consumable",
    store: "apple",
    storeTransactionId: "tx-1001",
    userId: String(user.id),
    amount: 800,
    currency: "CNY",
  };
  const r1 = await postWebhook(evt);
  assert.equal(r1.status, 200);
  assert.equal(db.getCreditBalances(user.id).purchased, 800 * CREDITS_MICRO_PER_CREDIT);
  // 重复事件：幂等去重，不重复入账
  const r2 = await postWebhook(evt);
  assert.equal(r2.status, 200);
  assert.equal(db.getCreditBalances(user.id).purchased, 800 * CREDITS_MICRO_PER_CREDIT);
});

test("store.purchase.refunded → 冲正 purchased 桶", async () => {
  const user = db.getUserByName("wh-store")!;
  const before = db.getCreditBalances(user.id).purchased;
  const r = await postWebhook({
    eventType: "store.purchase.refunded",
    goodsId: "credits_1_usd",
    goodsType: "consumable",
    store: "apple",
    storeTransactionId: "tx-1001",
    userId: String(user.id),
  });
  assert.equal(r.status, 200);
  assert.equal(db.getCreditBalances(user.id).purchased, before - 800 * CREDITS_MICRO_PER_CREDIT);
});

test("R4: 商店退款按原入账 delta 冲正（改配置后仍冲原值）", async () => {
  const user = db.createUser("wh-store-delta", await hashPassword("pw123456"));
  const succ = {
    eventType: "store.purchase.succeeded",
    goodsId: "credits_1_usd",
    goodsType: "consumable",
    store: "apple",
    storeTransactionId: "tx-delta-1",
    userId: String(user.id),
  };
  await postWebhook(succ);
  assert.equal(db.getCreditBalances(user.id).purchased, 800 * CREDITS_MICRO_PER_CREDIT);
  const tiers = runtime.config.billing!.credits!;
  const tier = tiers.find((c) => c.id === "credits_1_usd")!;
  const original = tier.credits;
  try {
    tier.credits = 1000; // 模拟购买后、退款前改档位
    const r = await postWebhook({ ...succ, eventType: "store.purchase.refunded" });
    assert.equal(r.status, 200);
    // 若按当前配置冲正会冲 1000，余额变 -200；按原 delta 冲正才是 0
    assert.equal(db.getCreditBalances(user.id).purchased, 0);
  } finally {
    tier.credits = original;
  }
});

test("R4/R5: 档位下架后退款仍按原入账 delta 冲正", async () => {
  const user = db.createUser("wh-store-del", await hashPassword("pw123456"));
  const succ = {
    eventType: "store.purchase.succeeded",
    goodsId: "credits_1_usd",
    goodsType: "consumable",
    store: "apple",
    storeTransactionId: "tx-del-1",
    userId: String(user.id),
  };
  await postWebhook(succ);
  assert.equal(db.getCreditBalances(user.id).purchased, 800 * CREDITS_MICRO_PER_CREDIT);
  const tiers = runtime.config.billing!.credits!;
  const idx = tiers.findIndex((c) => c.id === "credits_1_usd");
  const removed = tiers.splice(idx, 1)[0]!;
  try {
    const r = await postWebhook({ ...succ, eventType: "store.purchase.refunded" });
    assert.equal(r.status, 200);
    assert.equal(db.getCreditBalances(user.id).purchased, 0);
  } finally {
    tiers.splice(idx, 0, removed);
  }
});

test("store.purchase: 非 consumable（买断）→ ack 忽略", async () => {
  const r = await postWebhook({
    eventType: "store.purchase.succeeded",
    goodsId: "unlock_forever",
    goodsType: "non_consumable",
    store: "apple",
    storeTransactionId: "tx-2001",
    userId: "1",
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.ignored, "goodsType=non_consumable");
});

test("store.purchase: 未知用户 → ack 忽略", async () => {
  const r = await postWebhook({
    eventType: "store.purchase.succeeded",
    goodsId: "credits_1_usd",
    goodsType: "consumable",
    store: "apple",
    storeTransactionId: "tx-3001",
    userId: "999999",
  });
  assert.equal(r.status, 200);
  assert.equal(r.json.ignored, "unknown userId");
});

test("store.purchase: refunded 先于 succeeded（乱序）→ 503 重试；succeeded 到达后冲正成功", async () => {
  const user = db.createUser("wh-store-oob", await hashPassword("pw123456"));
  const refundEvt = {
    eventType: "store.purchase.refunded",
    goodsId: "credits_1_usd",
    goodsType: "consumable",
    store: "apple",
    storeTransactionId: "tx-oob-1",
    userId: String(user.id),
  };
  // 乱序：refunded 先到，无入账流水 → 503（不冲成负余额）
  const r1 = await postWebhook(refundEvt);
  assert.equal(r1.status, 503);
  assert.equal(db.getCreditBalances(user.id).purchased, 0);
  // succeeded 到达 → 入账
  const r2 = await postWebhook({ ...refundEvt, eventType: "store.purchase.succeeded" });
  assert.equal(r2.status, 200);
  assert.equal(db.getCreditBalances(user.id).purchased, 800 * CREDITS_MICRO_PER_CREDIT);
  // refunded 重试 → 冲正
  const r3 = await postWebhook(refundEvt);
  assert.equal(r3.status, 200);
  assert.equal(db.getCreditBalances(user.id).purchased, 0);
});

test("store.purchase.revoked → 冲正 purchased 桶", async () => {
  const user = db.createUser("wh-store-rev", await hashPassword("pw123456"));
  const evt = {
    eventType: "store.purchase.succeeded",
    goodsId: "credits_1_usd",
    goodsType: "consumable",
    store: "apple",
    storeTransactionId: "tx-rev-1",
    userId: String(user.id),
  };
  await postWebhook(evt);
  assert.equal(db.getCreditBalances(user.id).purchased, 800 * CREDITS_MICRO_PER_CREDIT);
  const r = await postWebhook({ ...evt, eventType: "store.purchase.revoked" });
  assert.equal(r.status, 200);
  assert.equal(db.getCreditBalances(user.id).purchased, 0);
});

test("A 类 payment.succeeded + goodsType=consumable → 入账", async () => {
  const user = db.createUser("wh-a-consumable", await hashPassword("pw123456"));
  db.createOrder("o-credits", user.id, "credits_1_usd", 8); // 8 元 = 800 分
  const r = await postWebhook({
    eventType: "payment.succeeded",
    paymentId: "p-credits",
    appOrderId: "o-credits",
    amount: 800,
    currency: "CNY",
    goodsType: "consumable",
  });
  assert.equal(r.status, 200);
  assert.equal(db.getCreditBalances(user.id).purchased, 800 * CREDITS_MICRO_PER_CREDIT);
});

test("A 类 payment.succeeded + channel=wechatpay → 按 channelBonus 加量 10%", async () => {
  const user = db.createUser("wh-a-channel", await hashPassword("pw123456"));
  db.createOrder("o-channel", user.id, "credits_1_usd", 8); // 800 分
  const r = await postWebhook({
    eventType: "payment.succeeded",
    paymentId: "p-channel",
    appOrderId: "o-channel",
    amount: 800,
    currency: "CNY",
    goodsType: "consumable",
    channel: "wechatpay",
  });
  assert.equal(r.status, 200);
  // 800 点 × 1.1 = 880 点
  assert.equal(db.getCreditBalances(user.id).purchased, 880 * CREDITS_MICRO_PER_CREDIT);
});

test("A 类 payment.succeeded + 未知 channel → 按 1.0 不加量", async () => {
  const user = db.createUser("wh-a-unknown-ch", await hashPassword("pw123456"));
  db.createOrder("o-unknown-ch", user.id, "credits_1_usd", 8);
  const r = await postWebhook({
    eventType: "payment.succeeded",
    paymentId: "p-unknown-ch",
    appOrderId: "o-unknown-ch",
    amount: 800,
    currency: "CNY",
    goodsType: "consumable",
    channel: "unknownpay",
  });
  assert.equal(r.status, 200);
  assert.equal(db.getCreditBalances(user.id).purchased, 800 * CREDITS_MICRO_PER_CREDIT);
});

test("payment.refunded：按实际入账金额冲正（含渠道加量，880 入账则冲 880）", async () => {
  const user = db.createUser("wh-refund-channel", await hashPassword("pw123456"));
  db.createOrder("o-refund-channel", user.id, "credits_1_usd", 8);
  // 微信支付 → 800 × 1.1 = 880 点
  await postWebhook({ eventType: "payment.succeeded", paymentId: "p-refund-channel", appOrderId: "o-refund-channel", amount: 800, currency: "CNY", goodsType: "consumable", channel: "wechatpay" });
  assert.equal(db.getCreditBalances(user.id).purchased, 880 * CREDITS_MICRO_PER_CREDIT);
  // 退款 → 冲正 880（而非基础档 800），余额归零，不残留点数
  const r = await postWebhook({ eventType: "payment.refunded", paymentId: "p-refund-channel", appOrderId: "o-refund-channel" });
  assert.equal(r.status, 200);
  assert.equal(db.getCreditBalances(user.id).purchased, 0);
});

test("payment.refunded：入账未到（乱序）→ 503 退避重试", async () => {
  const user = db.createUser("wh-refund-before", await hashPassword("pw123456"));
  db.createOrder("o-refund-before", user.id, "credits_1_usd", 8);
  const r = await postWebhook({ eventType: "payment.refunded", paymentId: "p-refund-before", appOrderId: "o-refund-before" });
  assert.equal(r.status, 503);
  assert.equal(db.getCreditBalances(user.id).purchased, 0);
});

test("A 类 payment.succeeded + goodsType 缺失 → planId 兜底入账（P1-2 回归）", async () => {
  const user = db.createUser("wh-a-fallback", await hashPassword("pw123456"));
  db.createOrder("o-fallback", user.id, "credits_1_usd", 8);
  const r = await postWebhook({
    eventType: "payment.succeeded",
    paymentId: "p-fallback",
    appOrderId: "o-fallback",
    amount: 800,
    currency: "CNY",
  });
  assert.equal(r.status, 200);
  assert.equal(db.getCreditBalances(user.id).purchased, 800 * CREDITS_MICRO_PER_CREDIT);
});

test("store.purchase.succeeded（google）→ 入账，幂等键 google:<purchaseToken>", async () => {
  const user = db.createUser("wh-store-g", await hashPassword("pw123456"));
  const evt = {
    eventType: "store.purchase.succeeded",
    goodsId: "credits_5_usd",
    goodsType: "consumable",
    store: "google",
    storeTransactionId: "purchase-token-1",
    userId: String(user.id),
  };
  await postWebhook(evt);
  assert.equal(db.getCreditBalances(user.id).purchased, 5000 * CREDITS_MICRO_PER_CREDIT);
  await postWebhook(evt); // 重复 → 幂等
  assert.equal(db.getCreditBalances(user.id).purchased, 5000 * CREDITS_MICRO_PER_CREDIT);
});

test("R5: 未知 goodsId webhook → 503（不 ack）；补配置后重投 → 入账", async () => {
  const user = db.createUser("wh-store-ug", await hashPassword("pw123456"));
  const evt = {
    eventType: "store.purchase.succeeded",
    goodsId: "no_such_product",
    goodsType: "consumable",
    store: "apple",
    storeTransactionId: "tx-ug-1",
    userId: String(user.id),
  };
  const r1 = await postWebhook(evt);
  assert.equal(r1.status, 503);
  assert.equal(db.getCreditBalances(user.id).purchased, 0);
  const tiers = runtime.config.billing!.credits!;
  tiers.push({ id: "no_such_product", credits: 800, priceCny: 8 });
  try {
    const r2 = await postWebhook(evt);
    assert.equal(r2.status, 200);
    assert.equal(db.getCreditBalances(user.id).purchased, 800 * CREDITS_MICRO_PER_CREDIT);
  } finally {
    const idx = tiers.findIndex((c) => c.id === "no_such_product");
    if (idx >= 0) tiers.splice(idx, 1);
  }
});

test("store.purchase.refunded 幂等：两次 refunded 只冲正一次", async () => {
  const user = db.createUser("wh-store-r2", await hashPassword("pw123456"));
  const succ = { eventType: "store.purchase.succeeded", goodsId: "credits_1_usd", goodsType: "consumable", store: "apple", storeTransactionId: "tx-r2-1", userId: String(user.id) };
  const refund = { ...succ, eventType: "store.purchase.refunded" };
  await postWebhook(succ);
  assert.equal(db.getCreditBalances(user.id).purchased, 800 * CREDITS_MICRO_PER_CREDIT);
  await postWebhook(refund);
  await postWebhook(refund); // 重复 refunded → 幂等，不重复冲正
  assert.equal(db.getCreditBalances(user.id).purchased, 0);
});

test("R1: store/verify consumable 成功 ⇒ 就地入账，webhook 到达不重复", async () => {
  mockVerifyStatus = 200;
  mockVerifyBody = { goodsId: "credits_1_usd", goodsType: "consumable", storeTransactionId: "tx-iap-1", purchase: "purchased" };
  const user = db.createUser("wh-iap-credit", await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  const res = await fetch(base + "/api/billing/unicpay/store/verify", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ store: "apple", storeProductId: "credits_1_usd", receipt: "jws-receipt" }),
  });
  assert.equal(res.status, 200);
  assert.equal(db.getCreditBalances(user.id).purchased, 800 * CREDITS_MICRO_PER_CREDIT);
  // webhook 随后到达：同一幂等键 apple:tx-iap-1 → 不重复入账
  const wh = await postWebhook({
    eventType: "store.purchase.succeeded",
    goodsId: "credits_1_usd", goodsType: "consumable", store: "apple",
    storeTransactionId: "tx-iap-1", userId: String(user.id),
  });
  assert.equal(wh.status, 200);
  assert.equal(db.getCreditBalances(user.id).purchased, 800 * CREDITS_MICRO_PER_CREDIT);
  mockVerifyBody = null;
});

test("R5: store/verify 未知 goodsId ⇒ 不回 purchased（回 null）", async () => {
  mockVerifyStatus = 200;
  mockVerifyBody = { goodsId: "no_such_product", goodsType: "consumable", storeTransactionId: "tx-ugv-1", purchase: "purchased" };
  const user = db.createUser("wh-iap-ug", await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  const res = await fetch(base + "/api/billing/unicpay/store/verify", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ store: "apple", storeProductId: "no_such_product", receipt: "jws-unknown" }),
  });
  assert.equal(res.status, 200);
  const json = (await res.json()) as { purchase: string | null };
  assert.equal(json.purchase, null);
  assert.equal(db.getCreditBalances(user.id).purchased, 0);
  mockVerifyBody = null;
});

test("R3: store/verify 平台非 200 ⇒ 透传上游状态与错误码（不再一律 502）", async () => {
  mockVerifyStatus = 401;
  mockVerifyBody = { code: "unauthenticated", message: "store verify failed: google: purchases.get status 403" };
  const user = db.createUser("wh-iap-err", await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  const res = await fetch(base + "/api/billing/unicpay/store/verify", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ store: "google", storeProductId: "credits_1_usd", receipt: "purchase-token" }),
  });
  assert.equal(res.status, 401);
  const json = (await res.json()) as { error: { code: string; message: string } };
  assert.equal(json.error.code, "unauthenticated");
  assert.ok(json.error.message.includes("store verify failed"));
  mockVerifyStatus = 200;
  mockVerifyBody = null;
});

/** fix 20261126：订阅 verify 的 canned 平台响应（覆盖 mockVerifyBody 用）。 */
function subVerifyBody(subscriptionId = "sub-vfy-1", expiresAtMs = Date.now() + 30 * 86_400_000): Record<string, unknown> {
  return {
    goodsId: "plus_monthly",
    goodsType: "subscription",
    orderType: "subscription",
    storeTransactionId: `tx-${subscriptionId}`,
    purchase: "purchased",
    subscription: {
      id: subscriptionId,
      status: "active",
      expiresAt: new Date(expiresAtMs).toISOString(),
      willRenew: true,
    },
  };
}

async function postStoreVerify(token: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(base + "/api/billing/unicpay/store/verify", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ store: "apple", storeProductId: "com.x.plus", receipt: "jws-receipt" }),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

test("fix: store/verify 订阅成功 ⇒ 即时落行 + planStatus + hostQuota，重复 verify 幂等、verify 发首月赠点", async () => {
  mockVerifyBody = subVerifyBody();
  const user = db.createUser("wh-iap-sub", await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  const r1 = await postStoreVerify(token);
  assert.equal(r1.status, 200);
  assert.equal(r1.json.purchase, "purchased");
  const sub = db.getSubscriptionBySubscriptionId("sub-vfy-1");
  assert.ok(sub !== null);
  assert.equal(sub!.planId, "plus_monthly");
  assert.equal(sub!.status, "active");
  assert.equal(db.getUserById(user.id)!.planStatus, "subscribed");
  // hostQuota 取自订阅行 → plus_monthly.hosts = 5（不再是 0）
  const subRes = await fetch(base + "/api/billing/subscription", { headers: { authorization: `Bearer ${token}` } });
  const subJson = (await subRes.json()) as { hostQuota: number };
  assert.equal(subJson.hostQuota, 5);
  // verify 首购同步发首月赠点（幂等键与 webhook 共用，后到方 no-op）
  assert.equal(db.getCreditBalances(user.id).bonusCurrent, 1900 * CREDITS_MICRO_PER_CREDIT);
  // 重复 verify：同 subscriptionId 幂等，不新增行、不改变权益、赠点不双发
  const r2 = await postStoreVerify(token);
  assert.equal(r2.status, 200);
  assert.equal(db.getSubscriptionBySubscriptionId("sub-vfy-1")!.planId, "plus_monthly");
  assert.equal(db.getUserById(user.id)!.planStatus, "subscribed");
  assert.equal(db.getCreditBalances(user.id).bonusCurrent, 1900 * CREDITS_MICRO_PER_CREDIT); // 赠点不双发
  mockVerifyBody = null;
});

test("fix: verify → webhook 乱序：到期只延长，更早不变短", async () => {
  const user = db.createUser("wh-iap-sub-order", await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  const t30 = Date.now() + 30 * 86_400_000;
  const t60 = Date.now() + 60 * 86_400_000;
  mockVerifyBody = subVerifyBody("sub-ord-1", t30);
  await postStoreVerify(token);
  assert.equal(db.getSubscriptionBySubscriptionId("sub-ord-1")!.expiresAt, t30);
  // webhook 更晚 → 延长
  await postWebhook(subEvent({ eventType: "subscription.renewed", userId: String(user.id), subscriptionId: "sub-ord-1", status: "active", expiresAt: new Date(t60).toISOString() }));
  assert.equal(db.getSubscriptionBySubscriptionId("sub-ord-1")!.expiresAt, t60);
  // webhook 更早 → 不变短
  await postWebhook(subEvent({ eventType: "subscription.renewed", userId: String(user.id), subscriptionId: "sub-ord-1", status: "active", expiresAt: new Date(t30 - 15 * 86_400_000).toISOString() }));
  assert.equal(db.getSubscriptionBySubscriptionId("sub-ord-1")!.expiresAt, t60);
  // verify 发首月（t30）；renewed 续订（t60，周期延长）先结转再发下月；更早事件不重复发
  assert.equal(db.getCreditBalances(user.id).bonusCurrent, 1900 * CREDITS_MICRO_PER_CREDIT);
  assert.equal(db.getCreditBalances(user.id).bonusCarried, 1900 * CREDITS_MICRO_PER_CREDIT);
  mockVerifyBody = null;
});

test("fix: verify 首购赠点不被后到 renewed（同到期）错位到 carried", async () => {
  const user = db.createUser("wh-iap-sub-sameexp", await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  const t30 = Date.now() + 30 * 86_400_000;
  mockVerifyBody = subVerifyBody("sub-same-1", t30);
  await postStoreVerify(token);
  // verify 首购发首月赠点 → current
  assert.equal(db.getCreditBalances(user.id).bonusCurrent, 1900 * CREDITS_MICRO_PER_CREDIT);
  // 后到 renewed（同 subscriptionId、同 expiresAt = 「新订阅」事件，非续订）→ 周期未延长 → 不得 carryOver
  await postWebhook(subEvent({ eventType: "subscription.renewed", userId: String(user.id), subscriptionId: "sub-same-1", status: "active", expiresAt: new Date(t30).toISOString() }));
  const b = db.getCreditBalances(user.id);
  assert.equal(b.bonusCurrent, 1900 * CREDITS_MICRO_PER_CREDIT); // 仍在 current
  assert.equal(b.bonusCarried, 0); // 未被错位到 carried
  mockVerifyBody = null;
});

test("fix: revoked 终态 → 迟到 verify 不复活订阅", async () => {
  const user = db.createUser("wh-iap-sub-revoked", await hashPassword("pw123456"));
  const uid = String(user.id);
  const t30 = new Date(Date.now() + 30 * 86_400_000).toISOString();
  await postWebhook(subEvent({ eventType: "subscription.renewed", userId: uid, subscriptionId: "sub-revoked-1", status: "active", expiresAt: t30 }));
  await postWebhook(subEvent({ eventType: "subscription.revoked", userId: uid, subscriptionId: "sub-revoked-1", status: "revoked", expiresAt: t30 }));
  assert.equal(db.getSubscriptionBySubscriptionId("sub-revoked-1")!.status, "revoked");
  mockVerifyBody = subVerifyBody("sub-revoked-1");
  const token = (await auth.issueTokens(user)).accessToken;
  const r = await postStoreVerify(token);
  assert.equal(r.status, 200);
  // 终态 no-op：不复活订阅，但 ack 收据（回 purchased 而非 null，避免 SDK 对终态永续重试）。
  assert.equal(db.getSubscriptionBySubscriptionId("sub-revoked-1")!.status, "revoked");
  assert.equal(r.json.purchase, "purchased");
  // 审计如实：applied=false + reason=stale_revoked + status=生效值 revoked（而非传入值 active）。
  const audit = db.listAudit({ userId: user.id, event: "billing.unicpay.store_verify_subscription" });
  assert.equal(audit.length, 1);
  const detail = JSON.parse(audit[0]!.detailJson) as Record<string, unknown>;
  assert.equal(detail.applied, false);
  assert.equal(detail.reason, "stale_revoked");
  assert.equal(detail.status, "revoked");
  mockVerifyBody = null;
});

test("fix: createSubscriptionIfAbsent 并发幂等（同 subscription_id 只落一行）", async () => {
  const user = db.createUser("wh-iap-csia", await hashPassword("pw123456"));
  const now = Date.now();
  const opts = { channel: "apple", subscriptionId: "sub-csia-1", willRenew: true };
  const first = db.createSubscriptionIfAbsent(user.id, "plus_monthly", now, now + 30 * 86_400_000, now, opts);
  assert.equal(first.created, true);
  // 同 subscription_id 二次插入命中唯一约束 → 返回既有行、created=false。
  const second = db.createSubscriptionIfAbsent(user.id, "plus_monthly", now, now + 60 * 86_400_000, now, opts);
  assert.equal(second.created, false);
  assert.equal(second.row.id, first.row.id);
  assert.equal(db.listSubscriptionsByUser(user.id).length, 1);
});

test("fix: verify 订阅缺 subscription.id 或未知 goodsId ⇒ 回 null（fail-closed）", async () => {
  // 缺 id
  mockVerifyBody = {
    goodsId: "plus_monthly", goodsType: "subscription", orderType: "subscription",
    storeTransactionId: "tx-noid-1", purchase: "purchased",
    subscription: { status: "active", expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(), willRenew: true },
  };
  const u1 = db.createUser("wh-iap-sub-noid", await hashPassword("pw123456"));
  const t1 = (await auth.issueTokens(u1)).accessToken;
  const r1 = await postStoreVerify(t1);
  assert.equal(r1.status, 200);
  assert.equal(r1.json.purchase, null);
  assert.equal(db.getSubscriptionBySubscriptionId("tx-noid-1"), null);
  // 未知 goodsId
  mockVerifyBody = { ...subVerifyBody("sub-vfy-ug-1"), goodsId: "no_such_plan" };
  const u2 = db.createUser("wh-iap-sub-ug", await hashPassword("pw123456"));
  const t2 = (await auth.issueTokens(u2)).accessToken;
  const r2 = await postStoreVerify(t2);
  assert.equal(r2.status, 200);
  assert.equal(r2.json.purchase, null);
  assert.equal(db.getSubscriptionBySubscriptionId("sub-vfy-ug-1"), null);
  mockVerifyBody = null;
});

test("fix: verify 旧平台（无 subscription 字段）⇒ 回落现状，不阻塞购买", async () => {
  mockVerifyBody = { goodsId: "plus_monthly", goodsType: "subscription", orderType: "subscription", storeTransactionId: "tx-legacy-1", purchase: "purchased" };
  const user = db.createUser("wh-iap-sub-legacy", await hashPassword("pw123456"));
  const token = (await auth.issueTokens(user)).accessToken;
  const r = await postStoreVerify(token);
  assert.equal(r.status, 200);
  assert.equal(r.json.purchase, "purchased");
  // 权益不落（等 webhook）
  assert.equal(db.getSubscriptionBySubscriptionId("tx-legacy-1"), null);
  assert.notEqual(db.getUserById(user.id)!.planStatus, "subscribed");
  mockVerifyBody = null;
});
