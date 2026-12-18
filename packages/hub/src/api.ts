/**
 * api.ts — 层 1 hub 对外 API（契约见 req R5，错误统一 {error:{code,message}}）。
 *
 * 认证：`Authorization: Bearer <access>` 或 Cookie `rdsh_hub_session`（HttpOnly）。
 * 无开放注册端点（账号由 `rdsh-hub user add` 创建，防 bot/垃圾注入）。
 */
import { randomInt, randomUUID } from "node:crypto";
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HubConfig, PlanSpec, WechatLoginConfig, AppleLoginConfig } from "./config.ts";
import type { GeoLookup } from "./geo.ts";
import { BILLING_DEFAULTS } from "./config.ts";
import { RELAY_BYTES_PER_CREDIT, RELAY_OVERDRAFT_FLOOR_POINTS, isRelayFreeUser, relayFreePolicy, LLM_INPUT_MODALITIES, type HubDb, type UserRow, type UsageDayRow, type HostRow, type OrderRow, type SubscriptionRow, type LlmModelInputSource, type LlmModelRow } from "./db.ts";
import type { HubAuth } from "./auth.ts";
import { createLoginLimiter, hashPassword, verifyPassword, ADMIN_TTL_MS, RECENT_TOTP_WINDOW_MS, ACCESS_TTL_MS, REFRESH_TTL_MS } from "./auth.ts";
import type { TunnelRegistry, TunnelTimings } from "./tunnel.ts";
import type { UsageAccumulator } from "./relay-usage.ts";
import type { PresenceDirectory } from "./presence.ts";
import type { HubStore } from "./store.ts";
import { defaultDisplayName, effectiveDisplayName, effectiveName, sanitizeExternalName, validateDisplayName } from "./display-name.ts";
import type { Pool } from "pg";
import type { HubMetrics } from "./metrics.ts";
import type { EventHub } from "./events.ts";
import { randomToken, sha256 } from "./jwt.ts";
import { createEmailSender } from "./email/index.ts";
import type { EmailCodeTemplate, EmailSender } from "./email/index.ts";
import { createSmsSender } from "./sms/index.ts";
import type { SmsSender } from "./sms/index.ts";
import { getWechatOpenid } from "./billing/wechat-oauth.ts";
import { UnicPayClient, verifyWebhookSignature } from "./billing/unicpay.ts";
import { creditRecharge, creditRefund, creditProductById, grantSubscriptionBonus, carryOverUserBonus, clearUserBonus, CREDITS_MICRO_PER_CREDIT } from "./credits.ts";
import type { CreditProduct } from "./credits.ts";
import { exchangeWechatLoginCode, wechatLoginUrl } from "./wechat-login.ts";
import { verifyAppleIdToken, exchangeAppleCode, revokeAppleToken, makeAppleClientSecret, loadApplePrivateKey, encryptToken, decryptToken } from "./apple-login.ts";
import { createChallenge, verifyChallenge } from "./captcha.ts";
import { verifyCaptchaParam } from "./captcha/aliyun.ts";
import { DailyWindowLimiter } from "./ratelimit.ts";
import { clearHostCookie, rootDomain } from "./server.ts";
import { AdminError } from "./admin.ts";
import { handleNodeRegister, handleNodeHeartbeat, handleNodeHosts, handleNodeSync, handleNodeLeave, handleNodeAssign, authenticateNode, hostOf } from "./nodes.ts";
import { isRegion } from "./regions.ts";
import { allocationConfig, effectiveHostRegion, effectiveNodeRegion } from "./allocation.ts";
import { handleInternalApi } from "./internal-llm.ts";
import { handleInternalVoice } from "./internal-voice.ts";
import { handleVoiceConfig, handleVoiceSession } from "./voice-session.ts";
import { handleInternalHosts } from "./internal-hosts.ts";
import { handleAccountLlm } from "./account-llm.ts";
import { decryptUpstreamKey, encryptUpstreamKey, loadKek } from "./crypto-upstream-keys.ts";
import { currentKekVersion, kekDir } from "./llm-upstream-keys.ts";
import { providerExists, providerSpec, UPSTREAM_PROVIDERS } from "./upstream-providers.ts";
import { familyMismatch, parseParams } from "./service-families.ts";
import type { HostCookieSigner } from "./hostcookie.ts";
import type { AdminCtx, AdminCreateUserInput } from "./admin.ts";
import * as admin from "./admin.ts";
import { lastBackupAt } from "./backup.ts";
import QRCode from "qrcode";

export const SESSION_COOKIE = "rdsh_hub_session";
/** 续期凭证 cookie（HttpOnly；`Path=/api/auth` 使其只出现在续期/登出/改密请求，普通页面与中继不携带）。 */
export const REFRESH_COOKIE = "rdsh_hub_refresh";
/** Account-level plan statuses (writable values of `users.plan_status`; the `GET /api/admin/users` filter additionally accepts `"none"` for NULL). */
const PLAN_STATUS_VALUES: ReadonlySet<string> = new Set(["internal", "subscribed", "grace", "trial", "free"]);
/** 可信设备 cookie（30 天免 TOTP；签名含 ver，改密即失效）。 */
export const TRUSTED_COOKIE = "rdsh_trusted";
export const OPENID_COOKIE = "rdsh_openid";
export const ADMIN_COOKIE = "rdsh_admin_session";
/** 版本单一来源：package.json（发布时与包版本一致，避免硬编码漏同步）。 */
const HUB_VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const JOIN_TOKEN_DEFAULT_TTL = 30 * 24 * 3600; // join token 默认 30 天（秒）
const JOIN_TOKEN_MAX_TTL = 365 * 24 * 3600; // join token 上限 1 年（秒）
const REGISTER_RATE_LIMIT = { max: 10, windowMs: 60 * 1000 }; // register 未认证端点：10 次/分钟/IP
const WECHAT_STATE_TTL_MS = 10 * 60 * 1000; // 微信登录 state：一次性、10 分钟
const WECHAT_TRIAL_LIMIT = { max: 3, windowMs: 24 * 3600 * 1000 }; // 同 IP 自动建号上限（R8）

export interface HubRuntime {
  /** 隧道心跳时序（测试注入；缺省见 PROTOCOL.md） */
  tunnelTimings?: TunnelTimings;
  config: HubConfig;
  db?: HubDb;
  /** PG 连接池（仅 PG 模式；多实例 advisory lock / 实例发现用）。 */
  pgPool?: Pool;
  /** hub.json 路径（U5 的 relay.builtin 写文件用；缺省 → 不可写）。 */
  configPath?: string;
  store: HubStore;
  /** DB 大小来源（PG 由 serve 注入 pg_database_size；SQLite 走 runtime.db 文件 size）。 */
  dbSize?: () => Promise<number>;
  auth: HubAuth;
  tunnels: TunnelRegistry;
  events: EventHub;
  usage: UsageAccumulator;
  presence: PresenceDirectory;
  metrics: HubMetrics;
  /** host cookie 的 Ed25519 签名器（R17；迁移票据签发）。 */
  hostCookieSigner?: HostCookieSigner;
  /** 每节点 N2 心跳序号水位（70 A4 增量心跳；进程内存，hub 重启归零）。 */
  nodeSeqs?: Map<string, number>;
  /** 74: IP → country code (unavailable → inference fails over to the default region). */
  geo?: GeoLookup;
  /** 用户缓存条目数（70 U6 健康指标；SQLite 模式无缓存 → undefined）。 */
  userCacheSize?: () => number;
}

export interface AuthResult {
  userId: number;
  name: string;
  /** 门户会话签发时的最近 2FA 验证时间（毫秒）；无 2FA 验证的会话为 undefined */
  totpVerifiedAt?: number;
}

/** 认证：Authorization: Bearer 或 Cookie。 */
export function authenticate(req: IncomingMessage, runtime: HubRuntime): AuthResult | null {
  const read = (v: { user: { id: number; name: string }; claims: { totpVerifiedAt?: number } } | null): AuthResult | null =>
    v === null ? null : { userId: v.user.id, name: v.user.name, ...(v.claims.totpVerifiedAt !== undefined ? { totpVerifiedAt: v.claims.totpVerifiedAt } : {}) };
  const header = req.headers.authorization;
  if (typeof header === "string" && header.startsWith("Bearer ")) {
    return read(runtime.auth.verifyAccess(header.slice(7).trim()));
  }
  const cookies = parseCookies(req.headers.cookie);
  const session = cookies[SESSION_COOKIE];
  if (typeof session === "string" && session.length > 0) {
    return read(runtime.auth.verifyAccess(session));
  }
  return null;
}

/** 当前配置里的点数充值档位（缺省空数组 = 不卖点数）。 */
function creditProductsOf(runtime: HubRuntime): readonly CreditProduct[] {
  return runtime.config.billing?.credits ?? [];
}

function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof header !== "string") return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

/** 客户端真实 IP（behindProxy 时取 XFF，仅连接来自回环时信任 —— 防伪造）。 */
export function clientIp(req: IncomingMessage, runtime: HubRuntime): string {
  const remote = req.socket.remoteAddress ?? "unknown";
  if (runtime.config.behindProxy && (remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1")) {
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.length > 0) {
      return xff.split(",")[0]!.trim();
    }
  }
  return remote;
}

/** 管理面会话认证：读 rdsh_admin_session cookie → verifyAdminAccess（独立短效会话）。 */
export function authenticateAdmin(req: IncomingMessage, runtime: HubRuntime): { userId: number; name: string; role: string } | null {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[ADMIN_COOKIE];
  if (typeof token !== "string" || token.length === 0) return null;
  const v = runtime.auth.verifyAdminAccess(token);
  return v === null ? null : { userId: v.user.id, name: v.user.name, role: v.user.role };
}

/** admin 服务层错误 → HTTP 状态映射。 */
function writeAdminError(res: ServerResponse, err: unknown): void {
  if (err instanceof AdminError) {
    const status = err.code === "FORBIDDEN" ? 403 : err.code === "NOT_FOUND" ? 404 : err.code === "CONFLICT" ? 409 : 400;
    writeError(res, status, err.code, err.message);
    return;
  }
  writeError(res, 500, "INTERNAL", "internal error");
}

/** 读必需 reason 字段（危险操作必填）。 */
/** 分页 limit：默认 50，上限 200（防超大页拖垮序列化）。 */
function clampLimit(raw: string | null): number {
  const n = parseInt(raw ?? "", 10);
  if (!Number.isFinite(n) || n < 1) return 50;
  return Math.min(n, 200);
}

/** 入网令牌默认名：当前年月日时分秒（YYYYMMDDHHmmss），名称留空时使用。 */
function defaultRelayTokenName(now = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

/** admin 面用户视图：仅暴露展示/运营所需字段，绝不外泄 passwordHash / totpSecret / ver / failedAttempts。
 * lockedUntil 可暴露（feature 16：admin 需知锁定状态与到期；失败次数不可见，防爆破反馈）。 */
/** 登录/验证/第三方登录响应里的 user（id / name / 有效展示名）。 */
function accountUserView(u: UserRow): { id: number; name: string; displayName: string } {
  return { id: u.id, name: u.name, displayName: effectiveDisplayName(u) };
}

function adminUserView(u: UserRow): Record<string, unknown> {
  return {
    id: u.id,
    name: u.name,
    displayName: effectiveDisplayName(u),
    email: u.email,
    phone: u.phone,
    role: u.role,
    accountStatus: u.accountStatus,
    planStatus: u.planStatus,
    planExpiresAt: u.planExpiresAt,
    createdAt: u.createdAt,
    emailVerified: u.emailVerified === 1,
    phoneVerified: u.phoneVerified === 1,
    lastLoginAt: u.lastLoginAt,
    locked: u.lockedUntil !== null && u.lockedUntil > Date.now(),
    lockedUntil: u.lockedUntil,
  };
}

function requireReason(body: Record<string, unknown> | null): string | null {  return body !== null && typeof body.reason === "string" && body.reason.trim() !== "" ? body.reason.trim() : null;
}

function adminSessionCookie(token: string): string {
  return `${ADMIN_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.floor(ADMIN_TTL_MS / 1000)}`;
}

/** 管理面 API：/api/admin/*（守卫链：admin 会话 → role → 服务层 RBAC + 审计）。 */
export async function handleAdminApi(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://rdsh.local");
  const path = url.pathname;
  const method = req.method ?? "GET";
  if (!path.startsWith("/api/admin/")) return false;

  // 登录：正常会话 + TOTP → 签发 admin 短会话（强制 2FA，req R2；可信设备可免输动态码）
  if (path === "/api/admin/login" && method === "POST") {
    const auth = authenticate(req, runtime);
    if (auth === null) {
      writeError(res, 401, "UNAUTHORIZED", "sign in required");
      return true;
    }
    const body = await readJsonBody(req);
    const totp = typeof body?.totp === "string" ? body.totp : "";
    // 免二次输入条件：可信设备（30 天 cookie）或门户会话 30 分钟内验证过 2FA
    const cookies = parseCookies(req.headers.cookie);
    const trusted = cookies[TRUSTED_COOKIE];
    const trustedUid = typeof trusted === "string" && trusted.length > 0 ? runtime.auth.verifyTrustedDevice(trusted) : null;
    const recentTotp = auth.totpVerifiedAt !== undefined && Date.now() - auth.totpVerifiedAt < RECENT_TOTP_WINDOW_MS;
    const token = runtime.auth.issueAdminSession(auth.userId, totp, trustedUid === auth.userId, recentTotp);
    if (token === null) {
      writeError(res, 403, "TOTP_REQUIRED", "admin console requires 2FA enabled and a valid TOTP code");
      return true;
    }
    res.writeHead(200, { "content-type": "application/json", "set-cookie": adminSessionCookie(token) });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }
  if (path === "/api/admin/logout" && method === "POST") {
    res.writeHead(200, { "content-type": "application/json", "set-cookie": `${ADMIN_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }

  // 其余端点：admin 会话守卫
  const auth = authenticateAdmin(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "admin session required");
    return true;
  }
  const ctx: AdminCtx = { actorId: auth.userId, role: auth.role, ip: clientIp(req, runtime) };
  const store = runtime.store;

  // ---- 读端点（readonly 可读） ----
  if (path === "/api/admin/metrics" && method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(runtime.metrics.snapshot(runtime.usage.stats(), runtime.presence)));
    return true;
  }
  // 产品分析（57-retention-analytics，Phase 1 + Phase 2）
  if (path === "/api/admin/analytics" && method === "GET") {
    res.writeHead(200, { "content-type": "application/json" });
    const subscriptionPlanIds = new Set((runtime.config.billing?.plans ?? []).map((p) => p.id));
    const [phase1, events] = await Promise.all([admin.computeAnalytics(store, subscriptionPlanIds), admin.computeEventAnalytics(store)]);
    res.end(JSON.stringify({ ...phase1, events }));
    return true;
  }
  if (path === "/api/admin/me" && method === "GET") {
    res.end(JSON.stringify({ userId: auth.userId, name: auth.name, role: auth.role }));
    return true;
  }
  if (path === "/api/admin/credits" && method === "GET") {
    const userIdParam = url.searchParams.get("userId");
    const userId = Number(userIdParam);
    if (!Number.isInteger(userId) || userId <= 0) {
      writeError(res, 400, "BAD_REQUEST", "invalid userId");
      return true;
    }
    res.end(JSON.stringify({ balances: await store.getCreditBalances(userId), ledger: await store.listCreditLedger(userId) }));
    return true;
  }
  if (path === "/api/admin/dashboard" && method === "GET") {
    const users = await store.listUsers();
    const hosts = await store.listAllHosts();
    const online = hosts.filter((h) => isHostOnline(h, runtime)).length;
    let dbSize = -1;
    try {
      if (runtime.dbSize !== undefined) dbSize = await runtime.dbSize();
      else if (runtime.db !== undefined && runtime.db.path !== ":memory:") dbSize = statSync(runtime.db.path).size;
    } catch {
      /* 忽略 */
    }
    res.end(
      JSON.stringify({
        totalUsers: users.length,
        totalHosts: hosts.length,
        onlineHosts: online,
        tunnelCount: runtime.tunnels.list().length,
        subscribed: users.filter((u) => u.planStatus === "subscribed").length,
        dbSize,
        uptimeSeconds: Math.floor(process.uptime()),
        version: HUB_VERSION,
      }),
    );
    return true;
  }
  if (path === "/api/admin/usage" && method === "GET") {
    const userIdRaw = url.searchParams.get("userId");
    const userId = userIdRaw === null ? NaN : parseInt(userIdRaw, 10);
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    if (!Number.isInteger(userId) || userId <= 0 || typeof from !== "string" || typeof to !== "string" || !isDateString(from) || !isDateString(to) || from > to) {
      writeError(res, 400, "BAD_REQUEST", "invalid userId/from/to");
      return true;
    }
    if (Date.parse(to) - Date.parse(from) > 366 * 86400_000) {
      writeError(res, 400, "BAD_REQUEST", "range too large (max 366 days)");
      return true;
    }
    const days = await store.listUsageDaily(userId, from, to);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ days: days.map(usageDayView) }));
    return true;
  }
  if (path === "/api/admin/users" && method === "GET") {
    const q = url.searchParams.get("q") ?? undefined;
    const role = url.searchParams.get("role") ?? undefined;
    const status = url.searchParams.get("status") ?? undefined;
    const planRaw = url.searchParams.get("planStatus");
    const planStatus = planRaw === null || planRaw === "" ? undefined : planRaw;
    if (planStatus !== undefined && planStatus !== "none" && !PLAN_STATUS_VALUES.has(planStatus)) {
      writeError(res, 400, "BAD_REQUEST", "invalid planStatus");
      return true;
    }
    const parseMs = (raw: string | null): number | undefined => {
      if (raw === null || raw === "") return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    };
    const lastLoginFrom = parseMs(url.searchParams.get("lastLoginFrom"));
    const lastLoginTo = parseMs(url.searchParams.get("lastLoginTo"));
    const limit = clampLimit(url.searchParams.get("limit"));
    const offset = Math.max(0, parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
    const { rows, total } = await store.listUsersPage({ q, role, status, planStatus, lastLoginFrom, lastLoginTo, limit, offset });
    // 主机数仍一次 GROUP BY 聚合（索引），避免对每个用户子查询
    const hostCounts = new Map<number, number>();
    for (const row of await store.countHostsByOwner()) hostCounts.set(row.ownerId, row.count);
    const users = rows.map((u) => ({ ...adminUserView(u), hostCount: hostCounts.get(u.id) ?? 0 }));
    res.end(JSON.stringify({ users, total }));
    return true;
  }
  // 建号（feature 16）：identifier = name / 邮箱 / +86 手机；角色按 D3；mustChange 默认 true；到期可空（E1）
  if (path === "/api/admin/users" && method === "POST") {
    const body = await readJsonBody(req);
    try {
      if (body === null || typeof body.identifier !== "string" || typeof body.password !== "string") {
        writeError(res, 400, "BAD_REQUEST", "identifier/password required");
        return true;
      }
      const roleRaw = body.role;
      if (roleRaw !== undefined && (typeof roleRaw !== "string" || !["user", "readonly", "operator", "admin"].includes(roleRaw))) {
        writeError(res, 400, "BAD_REQUEST", "invalid role");
        return true;
      }
      const role = typeof roleRaw === "string" ? roleRaw : "user";
      // 试用到期：trialDays（新，服务端算到期）与 expiresAtMs（遗留，直接到期）二选一；都不给 → 永久无限
      if (body.trialDays !== undefined && typeof body.trialDays !== "number") {
        writeError(res, 400, "BAD_REQUEST", "trialDays must be an integer in [1, 3650]");
        return true;
      }
      if (typeof body.trialDays === "number" && typeof body.expiresAtMs === "number") {
        writeError(res, 400, "BAD_REQUEST", "trialDays and expiresAtMs are mutually exclusive");
        return true;
      }
      let expiresAtMs: number | null = null;
      if (typeof body.trialDays === "number") {
        if (!Number.isInteger(body.trialDays) || body.trialDays < 1 || body.trialDays > 3650) {
          writeError(res, 400, "BAD_REQUEST", "trialDays must be an integer in [1, 3650]");
          return true;
        }
        expiresAtMs = Date.now() + body.trialDays * 24 * 3600 * 1000;
      } else if (typeof body.expiresAtMs === "number") {
        expiresAtMs = body.expiresAtMs;
      }
      const input: AdminCreateUserInput = {
        identifier: body.identifier,
        password: body.password,
        role: role as AdminCreateUserInput["role"],
        mustChange: body.mustChange !== false,
        expiresAtMs,
      };
      const created = await admin.createUser(store, ctx, input, requireReason(body) ?? "no reason");
      res.end(JSON.stringify({ ok: true, user: adminUserView(created) }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }
  if (path === "/api/admin/hosts" && method === "GET") {
    const q = url.searchParams.get("q") ?? undefined;
    const e2eeRaw = url.searchParams.get("e2ee");
    const e2ee = e2eeRaw === "yes" || e2eeRaw === "no" ? e2eeRaw : undefined;
    const parseMs = (raw: string | null): number | undefined => {
      if (raw === null || raw === "") return undefined;
      const n = Number(raw);
      return Number.isFinite(n) ? n : undefined;
    };
    const createdFrom = parseMs(url.searchParams.get("createdFrom"));
    const createdTo = parseMs(url.searchParams.get("createdTo"));
    const onlineRaw = url.searchParams.get("online");
    const onlineFilter = onlineRaw === "online" ? true : onlineRaw === "offline" ? false : undefined;
    const regionRaw = url.searchParams.get("region") ?? "";
    if (regionRaw !== "" && !isRegion(regionRaw)) {
      writeError(res, 400, "BAD_REQUEST", "invalid region");
      return true;
    }
    const regionFilter = regionRaw !== "" ? regionRaw : undefined;
    const limit = clampLimit(url.searchParams.get("limit"));
    const offset = Math.max(0, parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
    const nodesById = new Map((await store.listNodes()).map((n) => [n.id, n] as const));
    // online 混了 DB 列（node 分配的主机）+ 运行时 tunnel 状态 → 不能纯 SQL 过滤：
    // fetch all rows matching the SQL filters, then filter by online/region, then paginate in memory (admin list is bounded).
    if (onlineFilter !== undefined || regionFilter !== undefined) {
      const defaultRegion = allocationConfig(runtime.config).defaultRegion;
      const rawRows = (await store.listHostsPage({ q, e2ee, createdFrom, createdTo, limit: 1_000_000, offset: 0 })).rows;
      const filteredRows = regionFilter !== undefined
        ? rawRows.filter((h) => effectiveHostRegion(h.region, defaultRegion) === regionFilter)
        : rawRows;
      const all = filteredRows.map((h) => adminHostView(h, runtime, nodesById));
      const matched = onlineFilter !== undefined ? all.filter((h) => h.online === onlineFilter) : all;
      res.end(JSON.stringify({ hosts: matched.slice(offset, offset + limit), total: matched.length }));
      return true;
    }
    const { rows, total } = await store.listHostsPage({ q, e2ee, createdFrom, createdTo, limit, offset });
    const hosts = rows.map((h) => adminHostView(h, runtime, nodesById));
    res.end(JSON.stringify({ hosts, total }));
    return true;
  }
  if (path === "/api/admin/orders" && method === "GET") {
    const q = url.searchParams.get("q") ?? undefined;
    const planId = url.searchParams.get("planId") ?? undefined;
    const status = url.searchParams.get("status") ?? undefined;
    const limit = clampLimit(url.searchParams.get("limit"));
    const offset = Math.max(0, parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
    const { rows, total } = await admin.listOrders(store, { q, planId, status, limit, offset });
    res.end(JSON.stringify({ orders: rows, total }));
    return true;
  }
  if (path === "/api/admin/payments" && method === "GET") {
    res.end(JSON.stringify({ payments: await admin.listPayments(store) }));
    return true;
  }
  if (path === "/api/admin/audit" && method === "GET") {
    const userId = url.searchParams.get("userId");
    const event = url.searchParams.get("event") ?? undefined;
    const since = url.searchParams.get("since");
    const source = url.searchParams.get("source") ?? undefined;
    const limit = clampLimit(url.searchParams.get("limit"));
    const offset = Math.max(0, parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
    const { rows, total } = await admin.listAuditPage(store, {
      userId: userId !== null && userId !== "" ? Number(userId) : undefined,
      event,
      since: since !== null && since !== "" ? Number(since) : undefined,
      source,
    }, limit, offset);
    res.end(JSON.stringify({ events: rows, total }));
    return true;
  }
  if (path === "/api/admin/audit.csv" && method === "GET") {
    const rows = await admin.listAudit(store);
    const lines = ["id,created_at,user_id,event,source,detail"];
    for (const r of rows) {
      lines.push([r.id, r.createdAt, r.userId ?? "", r.event, r.source, r.detailJson.replace(/"/g, '""')].map((c) => `"${c}"`).join(","));
    }
    res.writeHead(200, { "content-type": "text/csv; charset=utf-8" });
    res.end(lines.join("\n"));
    return true;
  }
  if (path === "/api/admin/health" && method === "GET") {
    const hosts = await store.listAllHosts();
    const online = hosts.filter((h) => isHostOnline(h, runtime)).length;
    let dbSize = -1;
    try {
      if (runtime.dbSize !== undefined) dbSize = await runtime.dbSize();
      else if (runtime.db !== undefined && runtime.db.path !== ":memory:") dbSize = statSync(runtime.db.path).size;
    } catch {
      /* 忽略 */
    }
    const backupDir = runtime.config.backup?.dir;
    // 70 U6：容量指标分项（events 订阅 / 用户缓存 / 用量 / N2 心跳 / relay 连接）。
    const nodes = await store.listNodes();
    let relayConnections = 0;
    for (const n of nodes) relayConnections += n.connections;
    // 74: host-region × node-region host counts (to verify US hosts actually land on US nodes).
    const allocCfg = allocationConfig(runtime.config);
    const nodesForAssign = new Map(nodes.map((n) => [n.id, n] as const));
    const assignmentCounts = new Map<string, number>();
    for (const h of await store.listAllHosts()) {
      const hostRegion = effectiveHostRegion(h.region, allocCfg.defaultRegion);
      const nodeRegion = h.nodeId !== null && nodesForAssign.has(h.nodeId) ? effectiveNodeRegion(nodesForAssign.get(h.nodeId)!.region) : "none";
      const key = `${hostRegion}:${nodeRegion}`;
      assignmentCounts.set(key, (assignmentCounts.get(key) ?? 0) + 1);
    }
    const relayAssignment = [...assignmentCounts.entries()].map(([key, count]) => {
      const [hostRegion, nodeRegion] = key.split(":");
      return { hostRegion, nodeRegion, count };
    });
    const usageStats = runtime.usage.stats();
    res.end(
      JSON.stringify({
        uptimeSeconds: Math.floor(process.uptime()),
        tunnelCount: runtime.tunnels.list().length,
        onlineHosts: online,
        dbSize,
        version: HUB_VERSION,
        lastBackupAt: backupDir !== undefined ? lastBackupAt(backupDir) : null,
        events: { subscriptions: runtime.events.size() },
        userCache: { size: runtime.userCacheSize?.() ?? -1 },
        usage: { flushRows: usageStats.lastFlushRows, flushMs: usageStats.lastFlushMs, dirty: usageStats.dirty },
        n2: { lastBodyBytes: runtime.metrics.gaugeValue("node.heartbeat.lastBodyBytes") },
        relay: { nodes: nodes.length, connections: relayConnections },
        relayAllocation: {
          defaultRegion: allocCfg.defaultRegion,
          fallbackRegions: allocCfg.fallbackRegions,
          fallback: runtime.metrics.counterValue("relay.assign.fallback"),
          unknown: runtime.metrics.counterValue("relay.assign.unknown"),
          assignment: relayAssignment,
        },
      }),
    );
    return true;
  }
  if (path === "/api/admin/config" && method === "GET") {
    const c = runtime.config;
    res.end(
      JSON.stringify({
        registration: c.registration ?? "closed",
        emailEnabled: c.email !== undefined,
        smsEnabled: c.sms !== undefined,
        captchaProvider: c.captcha?.provider ?? "arithmetic",
        e2eeMode: c.e2ee?.mode ?? "optional",
        plans: c.billing?.plans ?? [],
        site: c.site ?? {},
      }),
    );
    return true;
  }
  if (path === "/api/admin/admins" && method === "GET") {
    const admins = (await store.listUsers()).filter((u) => u.role !== "user").map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role }));
    res.end(JSON.stringify({ admins }));
    return true;
  }

  // ---- 用户详情（账号 + 配额 + 订阅/订单/支付 + 审计）----
  const userDetail = /^\/api\/admin\/users\/([^/]+)$/.exec(path);
  if (userDetail !== null && method === "GET") {
    const id = Number(decodeURIComponent(userDetail[1]!));
    const user = await admin.getUser(store, id);
    if (user === null) {
      writeError(res, 404, "NOT_FOUND", "user not found");
      return true;
    }
    const hostCount = (await store.listHostsByOwner(id)).length;
    res.end(JSON.stringify({
      user: adminUserView(user),
      hostCount,
      quota: await hostQuota(runtime, user),
      subscriptions: await store.listSubscriptionsByUser(id),
      orders: await store.listOrdersByUser(id),
      payments: await store.listPaymentsByUser(id),
      audit: await admin.listAudit(store, { userId: id }),
    }));
    return true;
  }

  // ---- 写端点（服务层 RBAC + 审计） ----
  const userAction = /^\/api\/admin\/users\/([^/]+)\/(ban|unban|reset-password|unlock|reset-2fa|plan|grant-trial|grant-subscription|set-role|set-display-name|delete)$/.exec(path);
  if (userAction !== null && method === "POST") {
    const id = Number(decodeURIComponent(userAction[1]!));
    const action = userAction[2]!;
    const body = await readJsonBody(req);
    try {
      if (action === "ban") await admin.banUser(store, ctx, id, requireReason(body) ?? "no reason");
      else if (action === "unban") await admin.unbanUser(store, ctx, id, requireReason(body) ?? "no reason");
      else if (action === "unlock") await admin.unlockUser(store, ctx, id, requireReason(body) ?? "no reason");
      else if (action === "reset-2fa") await admin.resetUser2fa(store, ctx, id, requireReason(body) ?? "no reason");
      else if (action === "delete") await admin.deleteUser(store, ctx, id, requireReason(body) ?? "no reason");
      else if (action === "reset-password") {
        if (body === null || typeof body.password !== "string" || body.password.length < 8) {
          writeError(res, 400, "BAD_REQUEST", "password must be >= 8 chars");
          return true;
        }
        await admin.resetUserPassword(store, ctx, id, body.password, requireReason(body) ?? "no reason");
      } else if (action === "plan") {
        // 专属账号用显式 internal；null 不再作为可设置值（要清空计费就显式传 free）。
        const raw = body === null ? undefined : body.planStatus;
        if (typeof raw !== "string" || raw === "null" || raw === "") {
          writeError(res, 400, "BAD_REQUEST", "planStatus must be internal|trial|subscribed|grace|free");
          return true;
        }
        if (!PLAN_STATUS_VALUES.has(raw)) {
          writeError(res, 400, "BAD_REQUEST", `invalid planStatus '${raw}'`);
          return true;
        }
        const planStatus = raw;
        const expiresAtMs = body === null ? null : typeof body.expiresAtMs === "number" ? body.expiresAtMs : null;
        await admin.adjustPlan(store, ctx, id, planStatus, expiresAtMs, requireReason(body) ?? "no reason");
      } else if (action === "grant-trial") {
        const days = body === null ? undefined : body.days;
        if (typeof days !== "number" || !Number.isInteger(days)) {
          writeError(res, 400, "BAD_REQUEST", "days must be an integer in [1, 3650]");
          return true;
        }
        await admin.grantTrial(store, ctx, id, days, requireReason(body) ?? "no reason");
      } else if (action === "grant-subscription") {
        if (body === null || typeof body.planId !== "string") {
          writeError(res, 400, "BAD_REQUEST", "planId required");
          return true;
        }
        if (!(runtime.config.billing?.plans ?? []).some((p) => p.id === body.planId)) {
          writeError(res, 400, "BAD_REQUEST", `unknown planId '${body.planId}'`);
          return true;
        }
        const grantPlan = (runtime.config.billing?.plans ?? []).find((p) => p.id === body.planId);
        if (body.days !== undefined && typeof body.days !== "number") {
          writeError(res, 400, "BAD_REQUEST", "days must be an integer");
          return true;
        }
        if (body.expiresAtMs !== undefined && typeof body.expiresAtMs !== "number") {
          writeError(res, 400, "BAD_REQUEST", "expiresAtMs must be a number");
          return true;
        }
        if (body.amountCny !== undefined && typeof body.amountCny !== "number") {
          writeError(res, 400, "BAD_REQUEST", "amountCny must be a number");
          return true;
        }
        await admin.grantSubscription(
          store,
          ctx,
          {
            userId: id,
            planId: body.planId,
            ...(typeof body.days === "number" ? { days: body.days } : {}),
            ...(typeof body.expiresAtMs === "number" ? { expiresAtMs: body.expiresAtMs } : {}),
            ...(typeof body.amountCny === "number" ? { amountCny: body.amountCny } : {}),
            ...(grantPlan?.bonusCredits !== undefined && grantPlan.bonusCredits > 0 ? { bonusCredits: grantPlan.bonusCredits } : {}),
          },
          requireReason(body) ?? "no reason",
        );
      } else if (action === "set-role") {
        if (body === null || typeof body.role !== "string") {
          writeError(res, 400, "BAD_REQUEST", "role required");
          return true;
        }
        await admin.setUserRole(store, ctx, id, body.role, requireReason(body) ?? "no reason");
      } else if (action === "set-display-name") {
        if (body === null || typeof body.displayName !== "string") {
          writeError(res, 400, "BAD_REQUEST", "displayName required");
          return true;
        }
        const reason = requireReason(body);
        if (reason === null) {
          writeError(res, 400, "BAD_REQUEST", "reason required");
          return true;
        }
        await admin.setDisplayName(store, ctx, id, body.displayName, reason);
      }
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }

  const hostRevoke = /^\/api\/admin\/hosts\/([^/]+)\/revoke$/.exec(path);
  if (hostRevoke !== null && method === "POST") {
    const hostId = decodeURIComponent(hostRevoke[1]!);
    const body = await readJsonBody(req);
    try {
      const conn = runtime.tunnels.get(hostId);
      if (conn !== null) conn.terminate(); // 即时断隧道（req R6）
      await admin.revokeHost(store, ctx, hostId, requireReason(body) ?? "no reason");
      await revokeHostInMultiInstance(runtime, hostId); // 71 B5：多实例写吊销表（单实例 no-op）
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }

  // 74: host region override (R4) — region=null clears the override and restores auto inference.
  const hostRegionRoute = /^\/api\/admin\/hosts\/([^/]+)\/region$/.exec(path);
  if (hostRegionRoute !== null && method === "POST") {
    const hostId = decodeURIComponent(hostRegionRoute[1]!);
    const body = await readJsonBody(req);
    if (body === null || body.region === undefined) {
      writeError(res, 400, "BAD_REQUEST", "region required (string or null)");
      return true;
    }
    const rawRegion = body.region;
    if (rawRegion !== null && (typeof rawRegion !== "string" || !isRegion(rawRegion))) {
      writeError(res, 400, "BAD_REQUEST", "invalid region");
      return true;
    }
    try {
      await admin.setHostRegionOverride(store, ctx, hostId, rawRegion as string | null, requireReason(body) ?? "no reason");
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }

  // 74: reassign hosts (R12) — set pending-migration markers in bulk (next N5 round sends migrateTo).
  if (path === "/api/admin/hosts/reassign" && method === "POST") {
    const body = await readJsonBody(req);
    const hostIds = Array.isArray(body?.hostIds) ? body.hostIds.filter((x): x is string => typeof x === "string" && x !== "") : [];
    if (hostIds.length === 0) {
      writeError(res, 400, "BAD_REQUEST", "hostIds required");
      return true;
    }
    try {
      const out = await admin.requestHostReassign(store, ctx, hostIds, requireReason(body) ?? "no reason");
      res.end(JSON.stringify({ ok: true, queued: out.queued }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }
  const hostReassign = /^\/api\/admin\/hosts\/([^/]+)\/reassign$/.exec(path);
  if (hostReassign !== null && method === "POST") {
    const hostId = decodeURIComponent(hostReassign[1]!);
    const body = await readJsonBody(req);
    if (await store.getHostById(hostId) === null) {
      writeError(res, 404, "NOT_FOUND", "host not found");
      return true;
    }
    try {
      const out = await admin.requestHostReassign(store, ctx, [hostId], requireReason(body) ?? "no reason");
      res.end(JSON.stringify({ ok: true, queued: out.queued }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }

  // ---- 集群（71 U5）：实例列表 + relay.builtin 开关 ----
  if (path === "/api/admin/cluster" && method === "GET") {
    const instances = await runtime.store.listHubInstances(Date.now() - 90_000);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ instances, relayBuiltin: runtime.config.relay?.builtin !== false }));
    return true;
  }
  if (path === "/api/admin/cluster/relay-builtin" && method === "POST") {
    const body = await readJsonBody(req);
    if (body === null || typeof body.builtin !== "boolean") {
      writeError(res, 400, "BAD_REQUEST", "builtin (boolean) required");
      return true;
    }
    const cp = runtime.configPath;
    if (cp === undefined) {
      writeError(res, 503, "CONFIG_PATH_UNKNOWN", "config path unavailable (sqlite/tests)");
      return true;
    }
    try {
      const raw = JSON.parse(readFileSync(cp, "utf8")) as Record<string, unknown>;
      const relay = (typeof raw.relay === "object" && raw.relay !== null ? raw.relay : {}) as Record<string, unknown>;
      raw.relay = { ...relay, builtin: body.builtin };
      const tmp = `${cp}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
      renameSync(tmp, cp);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, builtin: body.builtin, restartRequired: true }));
    } catch (err) {
      writeError(res, 500, "CONFIG_WRITE_FAILED", err instanceof Error ? err.message : "write failed");
    }
    return true;
  }

  // 74: hot-reload the GeoIP db (deployment downloads a new .mmdb and atomically replaces it, then calls this endpoint).
  if (path === "/api/admin/geoip/reload" && method === "POST") {
    if (ctx.role !== "operator" && ctx.role !== "admin") {
      writeError(res, 403, "FORBIDDEN", "role cannot perform this action");
      return true;
    }
    if (runtime.geo === undefined) {
      writeError(res, 400, "BAD_REQUEST", "geoip is not configured");
      return true;
    }
    try {
      await runtime.geo.reload();
      await store.recordAudit(null, "geoip.reload", {}, ctx.ip, Date.now(), { source: "admin", actorUserId: ctx.actorId });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }

  // ---- 中继节点（30-relay-node，R29–R34）----
  if (path === "/api/admin/nodes" && method === "GET") {
    const limit = clampLimit(url.searchParams.get("limit"));
    const offset = Math.max(0, parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
    const { rows, total } = await admin.listNodesPage(store, limit, offset);
    const nodes = await Promise.all(rows.map(async (n) => ({ ...n, hostCount: (await store.listHostsByNode(n.id)).length, bandwidth: await store.nodeBandwidth(n.id) })));
    res.end(JSON.stringify({ nodes, total }));
    return true;
  }
  if (path === "/api/admin/nodes" && method === "POST") {
    const body = await readJsonBody(req);
    const name = typeof body?.name === "string" ? body.name.slice(0, 64) : "";
    const advertiseUrl = typeof body?.advertiseUrl === "string" ? body.advertiseUrl.slice(0, 256) : "";
    if (name === "" || advertiseUrl === "") {
      writeError(res, 400, "BAD_REQUEST", "name + advertiseUrl required");
      return true;
    }
    const region = typeof body?.region === "string" ? body.region : "";
    if (!isRegion(region)) {
      writeError(res, 400, "BAD_REQUEST", "valid region required");
      return true;
    }
    const urlErr = nodeAdvertiseUrlError(advertiseUrl, runtime);
    if (urlErr !== null) {
      writeError(res, 400, "BAD_REQUEST", urlErr);
      return true;
    }
    try {
      const out = await admin.createNodeToken(store, ctx, { name, advertiseUrl, capacity: Number(body?.capacity ?? 0), weight: Number(body?.weight ?? 100), region });
      res.end(JSON.stringify(out));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }
  const nodeDetail = /^\/api\/admin\/nodes\/([^/]+)$/.exec(path);
  if (nodeDetail !== null && method === "GET") {
    const nodeId = decodeURIComponent(nodeDetail[1]!);
    const node = await store.getNodeById(nodeId);
    if (node === null) {
      writeError(res, 404, "NOT_FOUND", "node not found");
      return true;
    }
    const hosts = (await store.listHostsByNode(nodeId)).map((h) => ({ id: h.id, name: h.name, ownerId: h.ownerId, online: isHostOnline(h, runtime) }));
    res.end(JSON.stringify({ node: { ...node, hostCount: hosts.length, bandwidth: await store.nodeBandwidth(nodeId) }, hosts }));
    return true;
  }
  const nodeRevoke = /^\/api\/admin\/nodes\/([^/]+)\/revoke$/.exec(path);
  if (nodeRevoke !== null && method === "POST") {
    const nodeId = decodeURIComponent(nodeRevoke[1]!);
    const body = await readJsonBody(req);
    try {
      await admin.revokeNode(store, ctx, nodeId, requireReason(body) ?? "no reason");
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }
  const nodeRename = /^\/api\/admin\/nodes\/([^/]+)\/rename$/.exec(path);
  if (nodeRename !== null && method === "POST") {
    const nodeId = decodeURIComponent(nodeRename[1]!);
    const body = await readJsonBody(req);
    if (typeof body?.name !== "string" || body.name.trim() === "") {
      writeError(res, 400, "BAD_REQUEST", "name required");
      return true;
    }
    try {
      await admin.renameNode(store, ctx, nodeId, body.name.slice(0, 64), requireReason(body) ?? "no reason");
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }

  // 74: set the node placement region (R1/R20; may be set together with enable).
  const nodeRegion = /^\/api\/admin\/nodes\/([^/]+)\/region$/.exec(path);
  if (nodeRegion !== null && method === "POST") {
    const nodeId = decodeURIComponent(nodeRegion[1]!);
    const body = await readJsonBody(req);
    const region = typeof body?.region === "string" ? body.region : "";
    if (!isRegion(region)) {
      writeError(res, 400, "BAD_REQUEST", "valid region required");
      return true;
    }
    const node = await store.getNodeById(nodeId);
    if (node === null) {
      writeError(res, 404, "NOT_FOUND", "node not found");
      return true;
    }
    const urlErr = nodeAdvertiseUrlError(node.advertiseUrl, runtime);
    if (urlErr !== null) {
      writeError(res, 400, "BAD_REQUEST", urlErr);
      return true;
    }
    try {
      await admin.setNodeRegion(store, ctx, nodeId, region, requireReason(body) ?? "no reason");
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }

  const nodeToggle = /^\/api\/admin\/nodes\/([^/]+)\/(enable|disable)$/.exec(path);
  if (nodeToggle !== null && method === "POST") {
    const nodeId = decodeURIComponent(nodeToggle[1]!);
    const enable = nodeToggle[2] === "enable";
    const body = await readJsonBody(req);
    try {
      if (enable) {
        const region = typeof body?.region === "string" ? body.region : undefined;
        if (region !== undefined && !isRegion(region)) {
          writeError(res, 400, "BAD_REQUEST", "invalid region");
          return true;
        }
        const node = await store.getNodeById(nodeId);
        if (node !== null) {
          const urlErr = nodeAdvertiseUrlError(node.advertiseUrl, runtime);
          if (urlErr !== null) {
            writeError(res, 400, "BAD_REQUEST", urlErr);
            return true;
          }
        }
        await admin.enableNode(store, ctx, nodeId, requireReason(body) ?? "no reason", region);
      } else {
        await admin.disableNode(store, ctx, nodeId, requireReason(body) ?? "no reason");
      }
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }

  if (path === "/api/admin/join-tokens" && method === "GET") {
    res.end(JSON.stringify({ tokens: await admin.listRelayJoinTokens(store, ctx) }));
    return true;
  }
  if (path === "/api/admin/join-tokens" && method === "POST") {
    const body = await readJsonBody(req);
    const rawName = typeof body?.name === "string" ? body.name.trim().slice(0, 64) : "";
    // 名称可空：自动用「当前年月日时分秒」拼默认名（YYYYMMDDHHmmss）。
    const name = rawName !== "" ? rawName : defaultRelayTokenName();
    try {
      res.end(JSON.stringify(await admin.createRelayJoinToken(store, ctx, { name })));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }
  const joinTokenRevoke = /^\/api\/admin\/join-tokens\/([^/]+)\/revoke$/.exec(path);
  if (joinTokenRevoke !== null && method === "POST") {
    const id = decodeURIComponent(joinTokenRevoke[1]!);
    const body = await readJsonBody(req);
    try {
      await admin.revokeRelayJoinToken(store, ctx, id, requireReason(body) ?? "no reason");
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }
  const joinTokenPlaintext = /^\/api\/admin\/join-tokens\/([^/]+)\/token$/.exec(path);
  if (joinTokenPlaintext !== null && method === "GET") {
    const id = decodeURIComponent(joinTokenPlaintext[1]!);
    try {
      res.end(JSON.stringify({ token: await admin.getRelayJoinTokenPlaintext(store, ctx, id) }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }
  const joinTokenEvents = /^\/api\/admin\/join-tokens\/([^/]+)\/events$/.exec(path);
  if (joinTokenEvents !== null && method === "GET") {
    const id = decodeURIComponent(joinTokenEvents[1]!);
    res.end(JSON.stringify({ events: await admin.listRelayJoinTokenEvents(store, id) }));
    return true;
  }
  const joinTokenRename = /^\/api\/admin\/join-tokens\/([^/]+)\/rename$/.exec(path);
  if (joinTokenRename !== null && method === "POST") {
    const id = decodeURIComponent(joinTokenRename[1]!);
    const body = await readJsonBody(req);
    const name = typeof body?.name === "string" ? body.name : "";
    try {
      await admin.renameRelayJoinToken(store, ctx, id, name, requireReason(body) ?? "rename");
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }

  const orderRefund = /^\/api\/admin\/orders\/([^/]+)\/refund$/.exec(path);
  if (orderRefund !== null && method === "POST") {
    const orderId = decodeURIComponent(orderRefund[1]!);
    const body = await readJsonBody(req);
    try {
      await admin.refundOrder(store, ctx, orderId, requireReason(body) ?? "no reason");
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }

  if (path === "/api/admin/credit" && method === "POST") {
    const body = await readJsonBody(req);
    try {
      if (body === null || typeof body.userId !== "number" || typeof body.planId !== "string" || typeof body.amountCny !== "number") {
        writeError(res, 400, "BAD_REQUEST", "userId/planId/amountCny required");
        return true;
      }
      if (!(runtime.config.billing?.plans ?? []).some((p) => p.id === body.planId)) {
        writeError(res, 400, "BAD_REQUEST", `unknown planId '${body.planId}'`);
        return true;
      }
      const creditPlan = (runtime.config.billing?.plans ?? []).find((p) => p.id === body.planId);
      if (body.days !== undefined && typeof body.days !== "number") {
        writeError(res, 400, "BAD_REQUEST", "days must be an integer");
        return true;
      }
      if (body.expiresAtMs !== undefined && typeof body.expiresAtMs !== "number") {
        writeError(res, 400, "BAD_REQUEST", "expiresAtMs must be a number");
        return true;
      }
      if (typeof body.days !== "number" && typeof body.expiresAtMs !== "number") {
        writeError(res, 400, "BAD_REQUEST", "days or expiresAtMs required");
        return true;
      }
      const expiresAtMs = typeof body.days === "number" ? Date.now() + body.days * 24 * 3600 * 1000 : body.expiresAtMs!;
      const orderId = await admin.creditOrder(store, ctx, { userId: body.userId, planId: body.planId, amountCny: body.amountCny, expiresAtMs, ...(creditPlan?.bonusCredits !== undefined && creditPlan.bonusCredits > 0 ? { bonusCredits: creditPlan.bonusCredits } : {}) }, requireReason(body) ?? "no reason");
      res.end(JSON.stringify({ ok: true, orderId }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }

  const adminAction = /^\/api\/admin\/admins\/([^/]+)\/(role|remove)$/.exec(path);
  if (adminAction !== null && method === "POST") {
    const id = Number(decodeURIComponent(adminAction[1]!));
    const action = adminAction[2]!;
    const body = await readJsonBody(req);
    try {
      if (action === "role") {
        if (body === null || typeof body.role !== "string") {
          writeError(res, 400, "BAD_REQUEST", "role required");
          return true;
        }
        await admin.setUserRole(store, ctx, id, body.role, requireReason(body) ?? "no reason");
      } else {
        await admin.removeAdmin(store, ctx, id, requireReason(body) ?? "no reason");
      }
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }

  // ---- 51：LLM 模型目录 / 上游 key 池 / Router 审批 ----
  const isWrite = auth.role === "admin" || auth.role === "operator";
  const auditAdmin = async (event: string, detail: unknown): Promise<void> => {
    await store.recordAudit(null, event, detail, clientIp(req, runtime), Date.now(), { source: "admin", actorUserId: auth.userId });
  };

  if (path === "/api/admin/llm/models" && method === "GET") {
    const models = (await store.listLlmModels()).map(adminModel);
    res.end(JSON.stringify({ models }));
    return true;
  }
  if (path === "/api/admin/llm/models" && method === "POST") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const body = await readJsonBody(req);
    const id = typeof body?.id === "string" ? body.id.trim() : "";
    const displayName = typeof body?.displayName === "string" ? body.displayName.trim() : "";
    const provider = typeof body?.provider === "string" && body.provider.trim() !== "" ? body.provider.trim() : "deepseek";
    const upstreamModel = typeof body?.upstreamModel === "string" && body.upstreamModel.trim() !== "" ? body.upstreamModel.trim() : id;
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || displayName === "") { writeError(res, 400, "BAD_REQUEST", "id + displayName required"); return true; }
    const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
    // A created model may declare its capabilities up front; `null` ≡ omit (fresh rows
    // start as upstream-sourced unknown anyway).
    let inputFields: { inputModalities?: string | null; inputSource?: LlmModelInputSource } = {};
    if (body?.input !== undefined && body.input !== null) {
      const normalized = normalizeInput(body.input);
      if (!normalized.ok) { writeError(res, 400, "BAD_REQUEST", normalized.message); return true; }
      inputFields = { inputModalities: normalized.modalities, inputSource: "manual" };
    }
    try {
      const row = await store.createLlmModel({
        id, displayName, provider, upstreamModel,
        inputPriceMicro: num(body?.inputPriceMicro), outputPriceMicro: num(body?.outputPriceMicro),
        cacheReadPriceMicro: num(body?.cacheReadPriceMicro), cacheWritePriceMicro: num(body?.cacheWritePriceMicro),
        contextWindow: num(body?.contextWindow), maxTokens: num(body?.maxTokens), sortOrder: num(body?.sortOrder),
        ...inputFields,
      });
      await auditAdmin("llm.model.create", { id: row.id });
      res.end(JSON.stringify({ model: adminModel(row) }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }
  const modelEdit = /^\/api\/admin\/llm\/models\/([^/]+)$/.exec(path);
  if (modelEdit !== null && method === "PUT") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const id = decodeURIComponent(modelEdit[1]!);
    const body = await readJsonBody(req);
    const str = (k: string): string | undefined => (typeof body?.[k] === "string" && (body[k] as string).trim() !== "" ? (body[k] as string).trim() : undefined);
    const num = (k: string): number | undefined => (typeof body?.[k] === "number" && Number.isFinite(body[k] as number) ? (body[k] as number) : undefined);
    const bool = (k: string): boolean | undefined => (typeof body?.[k] === "boolean" ? (body[k] as boolean) : undefined);
    // `input` is authoritative when present: an array is a manual override, `null`
    // hands the model back to upstream sync, and an omitted field leaves it alone.
    let inputPatch: { inputModalities?: string | null; inputSource?: LlmModelInputSource; inputSyncedAt?: number | null } = {};
    if (body?.input !== undefined) {
      if (body.input === null) {
        inputPatch = { inputModalities: null, inputSource: "upstream", inputSyncedAt: null };
      } else {
        const normalized = normalizeInput(body.input);
        if (!normalized.ok) { writeError(res, 400, "BAD_REQUEST", normalized.message); return true; }
        inputPatch = { inputModalities: normalized.modalities, inputSource: "manual" };
      }
    }
    const row = await store.updateLlmModel(id, {
      displayName: str("displayName"), provider: str("provider"), upstreamModel: str("upstreamModel"),
      inputPriceMicro: num("inputPriceMicro"), outputPriceMicro: num("outputPriceMicro"),
      cacheReadPriceMicro: num("cacheReadPriceMicro"), cacheWritePriceMicro: num("cacheWritePriceMicro"),
      contextWindow: num("contextWindow"), maxTokens: num("maxTokens"), enabled: bool("enabled"), sortOrder: num("sortOrder"),
      nameSource: typeof body?.nameSource === "string" && (body.nameSource === "upstream" || body.nameSource === "manual") ? body.nameSource : undefined,
      ...inputPatch,
    });
    if (row === null) { writeError(res, 404, "NOT_FOUND", "model not found"); return true; }
    await auditAdmin("llm.model.update", { id });
    res.end(JSON.stringify({ model: adminModel(row) }));
    return true;
  }
  if (modelEdit !== null && method === "DELETE") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const ok = await store.deleteLlmModel(decodeURIComponent(modelEdit[1]!));
    if (!ok) { writeError(res, 404, "NOT_FOUND", "model not found"); return true; }
    await auditAdmin("llm.model.delete", { id: decodeURIComponent(modelEdit[1]!) });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }

  if (path === "/api/admin/llm/upstream-providers" && method === "GET") {
    res.end(JSON.stringify({ providers: UPSTREAM_PROVIDERS }));
    return true;
  }
  if (path === "/api/admin/llm/upstream-provider-configs" && method === "GET") {
    const rows = await store.listVoiceProviderConfigs();
    res.end(JSON.stringify({ configs: rows }));
    return true;
  }
  const pcfgEdit = /^\/api\/admin\/llm\/upstream-provider-configs\/([^/]+)$/.exec(path);
  if (pcfgEdit !== null && method === "PUT") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const provider = decodeURIComponent(pcfgEdit[1]!);
    if (!providerExists(provider)) { writeError(res, 400, "BAD_REQUEST", "unknown provider"); return true; }
    const body = await readJsonBody(req);
    const params = typeof body?.params === "string" && body.params.trim() !== ""
      ? body.params.trim()
      : (typeof body?.params === "object" && body.params !== null && !Array.isArray(body.params) ? JSON.stringify(body.params) : "");
    if (params === "") { writeError(res, 400, "BAD_REQUEST", "params required"); return true; }
    try { JSON.parse(params); } catch { writeError(res, 400, "BAD_REQUEST", "params must be valid JSON"); return true; }
    const row = await store.upsertVoiceProviderConfig(provider, params);
    await auditAdmin("llm.upstream-provider-config.upsert", { provider });
    res.end(JSON.stringify({ config: row }));
    return true;
  }

  // ---- 68：多服务提供商（provider_configs / services / service_pool）----
  const asJsonString = (v: unknown): string | null => {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return JSON.stringify(v);
    return null;
  };
  if (path === "/api/admin/provider-configs" && method === "GET") {
    res.end(JSON.stringify({ configs: await store.listProviderConfigs() }));
    return true;
  }
  if (path === "/api/admin/upstream-cost" && method === "GET") {
    const costUrl = new URL(req.url ?? "/", "http://rdsh.local");
    const from = costUrl.searchParams.get("from") ?? undefined;
    const to = costUrl.searchParams.get("to") ?? undefined;
    const provider = costUrl.searchParams.get("provider") ?? undefined;
    const capability = costUrl.searchParams.get("capability") ?? undefined;
    if ((from !== undefined && !isDateString(from)) || (to !== undefined && !isDateString(to)) || (from !== undefined && to !== undefined && from > to)) {
      writeError(res, 400, "BAD_REQUEST", "invalid from/to");
      return true;
    }
    if (capability !== undefined && capability !== "llm" && capability !== "asr" && capability !== "tts") {
      writeError(res, 400, "BAD_REQUEST", "capability must be llm|asr|tts");
      return true;
    }
    const rows: Array<Record<string, unknown>> = [];
    if (capability === undefined || capability === "llm") {
      for (const r of await store.listUpstreamUsageDaily({ from, to, provider })) rows.push({ capability: "llm", ...r });
    }
    if (capability === undefined || capability === "asr" || capability === "tts") {
      for (const r of await store.listVoiceUpstreamUsageDaily({ from, to, provider, kind: capability })) rows.push({ capability: r.kind, ...r });
    }
    const totalCostMicro = rows.reduce((a, r) => a + Number((r as { costMicro?: number }).costMicro ?? 0), 0);
    res.end(JSON.stringify({ rows, totalCostMicro }));
    return true;
  }
  if (path === "/api/admin/upstream-prices" && method === "GET") {
    res.end(JSON.stringify({ prices: await store.listUpstreamPrices() }));
    return true;
  }
  const upstreamPriceEdit = /^\/api\/admin\/upstream-prices\/([^/]+)\/([^/]+)$/.exec(path);
  if (upstreamPriceEdit !== null && method === "PUT") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const provider = decodeURIComponent(upstreamPriceEdit[1]!);
    const upstreamModel = decodeURIComponent(upstreamPriceEdit[2]!);
    if (!providerExists(provider)) { writeError(res, 400, "BAD_REQUEST", "unknown provider"); return true; }
    const body = await readJsonBody(req);
    const unit = typeof body?.unit === "string" ? body.unit.trim() : "";
    if (unit !== "per_mtok" && unit !== "per_second" && unit !== "per_char") { writeError(res, 400, "BAD_REQUEST", "unit must be per_mtok|per_second|per_char"); return true; }
    const rates = asJsonString(body?.rates);
    if (rates === null) { writeError(res, 400, "BAD_REQUEST", "rates required"); return true; }
    let parsed: unknown;
    try { parsed = JSON.parse(rates); } catch { writeError(res, 400, "BAD_REQUEST", "rates must be valid JSON"); return true; }
    // 入表校验：LLM 必须含双窗口，语音必须含对应单价，避免运行时静默回退。
    if (unit === "per_mtok") {
      const o = parsed as Record<string, unknown>;
      const peakOff = typeof o.peak === "object" && typeof o.offPeak === "object";
      const busyIdle = typeof o.busy === "object" && typeof o.idle === "object";
      if (!peakOff && !busyIdle) { writeError(res, 400, "BAD_REQUEST", "per_mtok rates need peak+offPeak or busy+idle"); return true; }
    } else if (unit === "per_second" && typeof (parsed as Record<string, unknown>).perSecond !== "number") {
      writeError(res, 400, "BAD_REQUEST", "per_second rates need numeric perSecond");
      return true;
    } else if (unit === "per_char" && typeof (parsed as Record<string, unknown>).perChar !== "number") {
      writeError(res, 400, "BAD_REQUEST", "per_char rates need numeric perChar");
      return true;
    }
    await store.upsertUpstreamPrice({ provider, upstreamModel, unit, rates });
    await auditAdmin("llm.upstream-price.upsert", { provider, upstreamModel });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }
  const providerCfgEdit = /^\/api\/admin\/provider-configs\/([^/]+)$/.exec(path);
  if (providerCfgEdit !== null && method === "PUT") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const provider = decodeURIComponent(providerCfgEdit[1]!);
    if (provider === "") { writeError(res, 400, "BAD_REQUEST", "provider required"); return true; }
    if (!providerExists(provider)) { writeError(res, 400, "BAD_REQUEST", "unknown provider"); return true; }
    const body = await readJsonBody(req);
    const params = asJsonString(body?.params);
    if (params === null) { writeError(res, 400, "BAD_REQUEST", "params required"); return true; }
    try { JSON.parse(params); } catch { writeError(res, 400, "BAD_REQUEST", "params must be valid JSON"); return true; }
    const row = await store.upsertProviderConfig(provider, params);
    await auditAdmin("llm.provider-config.upsert", { provider });
    res.end(JSON.stringify({ config: row }));
    return true;
  }

  if (path === "/api/admin/services" && method === "GET") {
    res.end(JSON.stringify({ services: await store.listServices() }));
    return true;
  }
  const serviceEdit = /^\/api\/admin\/services\/([^/]+)$/.exec(path);
  if (serviceEdit !== null && method === "PUT") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const service = decodeURIComponent(serviceEdit[1]!);
    const body = await readJsonBody(req);
    const capability = typeof body?.capability === "string" ? body.capability.trim() : "";
    const unit = typeof body?.unit === "string" ? body.unit.trim() : "";
    if (service === "" || !["llm", "asr", "tts", "ocr", "search"].includes(capability) || unit === "") {
      writeError(res, 400, "BAD_REQUEST", "service + capability + unit required"); return true;
    }
    const prices = asJsonString(body?.prices);
    if (prices === null) { writeError(res, 400, "BAD_REQUEST", "prices required"); return true; }
    try { JSON.parse(prices); } catch { writeError(res, 400, "BAD_REQUEST", "prices must be valid JSON"); return true; }
    const params = asJsonString(body?.params);
    const row = await store.upsertService({
      service, capability, unit, prices, params,
      displayName: typeof body?.displayName === "string" && body.displayName.trim() !== "" ? body.displayName.trim() : null,
      enabled: body?.enabled === undefined ? true : body.enabled === true,
    });
    await auditAdmin("llm.service.upsert", { service });
    res.end(JSON.stringify({ service: row }));
    return true;
  }
  if (serviceEdit !== null && method === "DELETE") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const service = decodeURIComponent(serviceEdit[1]!);
    const pool = await store.listServicePoolByService(service);
    if (pool.some((p) => p.enabled)) { writeError(res, 409, "CONFLICT", "service still has enabled pool entries"); return true; }
    for (const p of pool) await store.deleteServicePoolEntry(p.id); // 清理 disabled 孤儿
    const ok = await store.deleteService(service);
    if (!ok) { writeError(res, 404, "NOT_FOUND", "service not found"); return true; }
    await auditAdmin("llm.service.delete", { service });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }

  if (path === "/api/admin/service-pool" && method === "GET") {
    const service = url.searchParams.get("service");
    const rows = service === null ? await store.listServicePool() : await store.listServicePoolByService(service);
    res.end(JSON.stringify({ pool: rows }));
    return true;
  }
  if (path === "/api/admin/service-pool" && method === "POST") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const body = await readJsonBody(req);
    const service = typeof body?.service === "string" ? body.service.trim() : "";
    const provider = typeof body?.provider === "string" ? body.provider.trim() : "";
    if (service === "" || provider === "") { writeError(res, 400, "BAD_REQUEST", "service + provider required"); return true; }
    const svc = await store.getService(service);
    if (svc === null) { writeError(res, 400, "BAD_REQUEST", "unknown service"); return true; }
    const pcfg = await store.getProviderConfig(provider);
    if (pcfg === null) { writeError(res, 400, "BAD_REQUEST", "unknown provider"); return true; }
    if (parseParams(pcfg.params)[svc.capability] === undefined) {
      writeError(res, 400, "BAD_REQUEST", `provider does not support capability ${svc.capability}`);
      return true;
    }
    const upstreamModel = typeof body?.upstreamModel === "string" && body.upstreamModel.trim() !== "" ? body.upstreamModel.trim() : null;
    // R6：同一模型代理的上游必须同模型（family 元数据两侧都有时才校验，旧数据放行）。
    if (familyMismatch(svc.params, pcfg.params, svc.capability, upstreamModel)) {
      writeError(res, 400, "BAD_REQUEST", "model family mismatch between service and upstream");
      return true;
    }
    const params = asJsonString(body?.params);
    const row = await store.upsertServicePoolEntry({
      id: typeof body?.id === "string" && body.id.trim() !== "" ? body.id.trim() : randomUUID(),
      service, provider, upstreamModel, params,
      enabled: body?.enabled === undefined ? true : body.enabled === true,
    });
    await auditAdmin("llm.service-pool.upsert", { service, provider });
    res.end(JSON.stringify({ entry: row }));
    return true;
  }
  const poolEdit = /^\/api\/admin\/service-pool\/([^/]+)$/.exec(path);
  if (poolEdit !== null && method === "DELETE") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const id = decodeURIComponent(poolEdit[1]!);
    const ok = await store.deleteServicePoolEntry(id);
    if (!ok) { writeError(res, 404, "NOT_FOUND", "entry not found"); return true; }
    await auditAdmin("llm.service-pool.delete", { id });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }
  if (path === "/api/admin/llm/upstream-keys" && method === "GET") {
    const rows = await store.listLlmUpstreamKeys();
    res.end(JSON.stringify({ keys: rows.map((k) => ({ id: k.id, provider: k.provider, service: k.service, credentialType: k.credentialType, label: k.label, weight: k.weight, enabled: k.enabled, capabilities: k.capabilities, maxConcurrency: k.maxConcurrency, kekVersion: k.kekVersion, createdAt: k.createdAt, lastAssignedAt: k.lastAssignedAt, revokedAt: k.revokedAt })) }));
    return true;
  }
  if (path === "/api/admin/llm/upstream-keys" && method === "POST") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const body = await readJsonBody(req);
    const label = typeof body?.label === "string" && body.label.trim() !== "" ? body.label.trim() : "key";
    const provider = typeof body?.provider === "string" && body.provider.trim() !== "" ? body.provider.trim() : "deepseek";
    const service = typeof body?.service === "string" && (body.service === "llm" || body.service === "voice") ? body.service : undefined;
    const spec = providerSpec(provider, service);
    if (spec === undefined) { writeError(res, 400, "BAD_REQUEST", "unknown provider or service"); return true; }
    const svc = service ?? spec.service;
    const weight = typeof body?.weight === "number" && Number.isInteger(body.weight) && body.weight > 0 ? body.weight : 1;
    const CAPS = ["llm", "asr", "tts"];
    const capsRaw = Array.isArray(body?.capabilities) ? (body.capabilities as unknown[]).filter((x): x is string => typeof x === "string" && CAPS.includes(x)) : [];
    const capabilities = capsRaw.length > 0 ? JSON.stringify(capsRaw) : null;
    const maxConcurrency = typeof body?.maxConcurrency === "number" && Number.isInteger(body.maxConcurrency) && body.maxConcurrency >= 0 ? body.maxConcurrency : 0;
    // secret：LLM 为 apiKey 字符串；语音为按 schema 校验的字段对象（组装成 JSON 加密）。
    let secretPlain: string;
    if (spec.service === "llm") {
      const apiKey = typeof body?.secret === "string" ? body.secret.trim() : (typeof body?.apiKey === "string" ? body.apiKey.trim() : "");
      if (apiKey === "") { writeError(res, 400, "BAD_REQUEST", "apiKey required"); return true; }
      secretPlain = apiKey;
    } else {
      const obj = body?.secret;
      if (typeof obj !== "object" || obj === null || Array.isArray(obj)) { writeError(res, 400, "BAD_REQUEST", "secret object required for voice"); return true; }
      const secrets: Record<string, string> = {};
      for (const f of spec.fields) {
        const val = (obj as Record<string, unknown>)[f];
        if (typeof val !== "string" || val.trim() === "") { writeError(res, 400, "BAD_REQUEST", `secret field "${f}" required`); return true; }
        secrets[f] = val.trim();
      }
      secretPlain = JSON.stringify(secrets);
    }
    const id = randomUUID();
    try {
      const kekVersion = currentKekVersion(runtime);
      const kek = loadKek(kekDir(runtime), kekVersion);
      const { keyCipher, dekWrapped } = encryptUpstreamKey(secretPlain, kek, kekVersion, id, provider);
      const row = await store.createLlmUpstreamKey({ id, provider, service: svc, credentialType: spec.credentialType, label, keyCipher, dekWrapped, kekVersion, weight, capabilities, maxConcurrency });
      await auditAdmin("llm.upstream-key.create", { id, label, service: svc, provider });
      res.end(JSON.stringify({ key: { id: row.id, provider: row.provider, service: row.service, credentialType: row.credentialType, label: row.label, weight: row.weight, enabled: row.enabled, kekVersion: row.kekVersion, createdAt: row.createdAt } }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }
  const keyEdit = /^\/api\/admin\/llm\/upstream-keys\/([^/]+)$/.exec(path);
  const keyReveal = /^\/api\/admin\/llm\/upstream-keys\/([^/]+)\/reveal$/.exec(path);
  if (keyReveal !== null && method === "GET") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const id = decodeURIComponent(keyReveal[1]!);
    const row = await store.getLlmUpstreamKey(id);
    if (row === null) { writeError(res, 404, "NOT_FOUND", "key not found"); return true; }
    try {
      const kek = loadKek(kekDir(runtime), row.kekVersion);
      const plain = decryptUpstreamKey(row.keyCipher, row.dekWrapped, kek, row.kekVersion, row.id, row.provider);
      await auditAdmin("llm.upstream-key.reveal", { id });
      res.end(JSON.stringify({ secret: plain }));
    } catch (err) {
      writeAdminError(res, err);
    }
    return true;
  }
  if (keyEdit !== null && method === "PUT") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const id = decodeURIComponent(keyEdit[1]!);
    const body = await readJsonBody(req);
    const cur = await store.getLlmUpstreamKey(id);
    if (cur === null) { writeError(res, 404, "NOT_FOUND", "key not found"); return true; }
    const label = typeof body?.label === "string" && body.label.trim() !== "" ? body.label.trim() : undefined;
    const weight = typeof body?.weight === "number" && Number.isInteger(body.weight) && body.weight > 0 ? body.weight : undefined;
    const enabled = typeof body?.enabled === "boolean" ? body.enabled : undefined;
    let keyCipher: string | undefined;
    let dekWrapped: string | undefined;
    if (body?.secret !== undefined) {
      const spec = providerSpec(cur.provider, cur.service as "llm" | "voice");
      let secretPlain: string;
      if (spec === undefined || spec.service === "llm") {
        if (typeof body.secret !== "string" || body.secret.trim() === "") { writeError(res, 400, "BAD_REQUEST", "apiKey required"); return true; }
        secretPlain = body.secret.trim();
      } else {
        const obj = body.secret;
        if (typeof obj !== "object" || obj === null || Array.isArray(obj)) { writeError(res, 400, "BAD_REQUEST", "secret object required for voice"); return true; }
        const secrets: Record<string, string> = {};
        for (const f of spec.fields) {
          const val = (obj as Record<string, unknown>)[f];
          if (typeof val !== "string" || val.trim() === "") { writeError(res, 400, "BAD_REQUEST", `secret field "${f}" required`); return true; }
          secrets[f] = val.trim();
        }
        secretPlain = JSON.stringify(secrets);
      }
      try {
        const kek = loadKek(kekDir(runtime), cur.kekVersion);
        const enc = encryptUpstreamKey(secretPlain, kek, cur.kekVersion, cur.id, cur.provider);
        keyCipher = enc.keyCipher; dekWrapped = enc.dekWrapped;
      } catch (err) {
        writeAdminError(res, err);
        return true;
      }
    }
    const CAPS = ["llm", "asr", "tts"];
    const capsRaw = Array.isArray(body?.capabilities) ? (body.capabilities as unknown[]).filter((x): x is string => typeof x === "string" && CAPS.includes(x)) : [];
    const capabilities = body?.capabilities === undefined
      ? undefined
      : capsRaw.length > 0 ? JSON.stringify(capsRaw) : null;
    const maxConcurrency = typeof body?.maxConcurrency === "number" && Number.isInteger(body.maxConcurrency) && body.maxConcurrency >= 0 ? body.maxConcurrency : undefined;
    const row = await store.updateLlmUpstreamKey(id, { enabled, weight, label, keyCipher, dekWrapped, capabilities, maxConcurrency });
    if (row === null) { writeError(res, 404, "NOT_FOUND", "key not found"); return true; }
    await auditAdmin("llm.upstream-key.update", { id });
    res.end(JSON.stringify({ key: { id: row.id, provider: row.provider, service: row.service, credentialType: row.credentialType, label: row.label, weight: row.weight, enabled: row.enabled, capabilities: row.capabilities, maxConcurrency: row.maxConcurrency, kekVersion: row.kekVersion, createdAt: row.createdAt, revokedAt: row.revokedAt } }));
    return true;
  }
  if (keyEdit !== null && method === "DELETE") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const ok = await store.revokeLlmUpstreamKey(decodeURIComponent(keyEdit[1]!));
    if (!ok) { writeError(res, 404, "NOT_FOUND", "key not found"); return true; }
    await auditAdmin("llm.upstream-key.revoke", { id: decodeURIComponent(keyEdit[1]!) });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }

  if (path === "/api/admin/llm/router-join-tokens" && method === "GET") {
    const rows = await store.listLlmRouterJoinTokens();
    res.end(JSON.stringify({ tokens: rows.map((t) => ({ id: t.id, service: t.service, label: t.label, expiresAt: t.expiresAt, usedAt: t.usedAt, createdAt: t.createdAt })) }));
    return true;
  }
  if (path === "/api/admin/llm/router-join-tokens" && method === "POST") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const body = await readJsonBody(req);
    const label = typeof body?.label === "string" && body.label.trim() !== "" ? body.label.trim() : `router-${Date.now()}`;
    const service = typeof body?.service === "string" && (body.service === "llm" || body.service === "voice") ? body.service : "llm";
    const ttlMs = typeof body?.ttlMs === "number" && body.ttlMs >= 60_000 && body.ttlMs <= 24 * 3600 * 1000 ? body.ttlMs : 600_000;
    const token = `rdsh-join-${randomToken()}`;
    const id = randomUUID();
    await store.createLlmRouterJoinToken(id, label, sha256(token), Date.now() + ttlMs, auth.name, service);
    await auditAdmin("llm.router.join-token.create", { id, label, service });
    res.end(JSON.stringify({ id, token, label, expiresAt: Date.now() + ttlMs }));
    return true;
  }

  if (path === "/api/admin/llm/routers" && method === "GET") {
    const rows = await store.listLlmRouters();
    res.end(JSON.stringify({ routers: rows }));
    return true;
  }
  const routerAction = /^\/api\/admin\/llm\/routers\/([^/]+)\/(approve|enable|disable|delete)$/.exec(path);
  if (routerAction !== null && method === "POST") {
    if (!isWrite) { writeError(res, 403, "FORBIDDEN", "operator or admin required"); return true; }
    const id = decodeURIComponent(routerAction[1]!);
    const action = routerAction[2]!;
    const router = await store.getLlmRouter(id);
    if (router === null) { writeError(res, 404, "NOT_FOUND", "router not found"); return true; }
    if (action === "approve") {
      await store.setLlmRouterStatus(id, "active", auth.name);
    } else if (action === "enable" || action === "disable") {
      await store.setLlmRouterEnabled(id, action === "enable");
    } else {
      // delete：软删（保留行做审计），token 一并吊销
      await store.setLlmRouterStatus(id, "revoked", auth.name);
      await store.revokeServiceToken(router.tokenId);
    }
    await auditAdmin(`llm.router.${action}`, { id });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }

  writeError(res, 404, "NOT_FOUND", "unknown admin endpoint");
  return true;
}

/** 主入口：处理 /api/*（含 /api/auth/*）；返回是否已处理。 */
export async function handleApi(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://rdsh.local");
  if (!url.pathname.startsWith("/api/")) return false;

  const path = url.pathname;
  const method = req.method ?? "GET";

  // ---- 管理面 API（/api/admin/*，独立守卫链） ----
  if (path.startsWith("/api/admin/")) {
    await handleAdminApi(req, res, runtime);
    return true;
  }

  // ---- 内部服务 API（/api/internal/*，服务令牌鉴权） ----
  if (path.startsWith("/api/internal/")) {
    if (await handleInternalApi(req, res, runtime)) return true;
    if (await handleInternalVoice(req, res, runtime)) return true;
    if (await handleInternalHosts(req, res, runtime)) return true;
  }

  // ---- 认证端点 ----
  if (path === "/api/capabilities" && method === "GET") {
    handleCapabilities(req, res, runtime);
    return true;
  }
  if (path === "/api/auth/login" && method === "POST") {
    await handleLogin(req, res, runtime);
    return true;
  }
  if (path === "/api/auth/refresh" && method === "POST") {
    await handleRefresh(req, res, runtime);
    return true;
  }
  if (path === "/api/auth/logout" && method === "POST") {
    await handleLogout(req, res, runtime);
    return true;
  }
  if (path === "/api/auth/password" && method === "POST") {
    await handlePassword(req, res, runtime);
    return true;
  }
  if (path === "/api/auth/register" && method === "POST") {
    await handleAccountRegister(req, res, runtime);
    return true;
  }
  if (path === "/api/auth/register/resend" && method === "POST") {
    await handleAccountResend(req, res, runtime);
    return true;
  }
  if (path === "/api/auth/verify" && method === "POST") {
    await handleAccountVerify(req, res, runtime);
    return true;
  }
  // ---- 微信登录（网站应用 qrconnect/snsapi_login；仅登录，与支付无关） ----
  if (path === "/api/wechat/login/authorize" && method === "GET") {
    await handleWechatLoginAuthorize(req, res, runtime);
    return true;
  }
  if (path === "/api/wechat/login/callback" && method === "GET") {
    await handleWechatLoginCallback(req, res, runtime);
    return true;
  }
  if (path === "/api/wechat/confirm" && method === "POST") {
    await handleWechatConfirm(req, res, runtime);
    return true;
  }
  if (path === "/api/wechat/bind/authorize" && method === "GET") {
    await handleWechatBindAuthorize(req, res, runtime);
    return true;
  }
  if (path === "/api/wechat/bind/callback" && method === "GET") {
    await handleWechatBindCallback(req, res, runtime);
    return true;
  }
  // ---- App 苹果登录（Sign in with Apple，仅 iOS）----
  if (path === "/api/app/apple/login" && method === "POST") {
    await handleAppleLogin(req, res, runtime);
    return true;
  }
  if (path === "/api/app/apple/bind" && method === "POST") {
    await handleAppleBind(req, res, runtime);
    return true;
  }
  // ---- App 微信登录（/api/app/wechat/*，JSON 会话 + scheme 回跳）----
  if (path === "/api/app/wechat/login" && method === "POST") {
    await handleAppWechatLogin(req, res, runtime);
    return true;
  }
  if (path === "/api/app/wechat/confirm" && method === "POST") {
    await handleAppWechatConfirm(req, res, runtime);
    return true;
  }
  if (path === "/api/app/wechat/authorize" && method === "GET") {
    await handleAppWechatAuthorize(req, res, runtime);
    return true;
  }
  if (path === "/api/app/wechat/callback" && method === "GET") {
    await handleAppWechatCallback(req, res, runtime);
    return true;
  }
  if (path === "/api/app/wechat/handoff" && method === "POST") {
    await handleAppWechatHandoff(req, res, runtime);
    return true;
  }
  if (path === "/api/app/wechat/bind" && method === "POST") {
    await handleAppWechatBind(req, res, runtime);
    return true;
  }
  if (path === "/api/app/wechat/bind/init" && method === "POST") {
    await handleAppWechatBindInit(req, res, runtime);
    return true;
  }
  if (path === "/api/app/wechat/bind/authorize" && method === "GET") {
    await handleAppWechatBindAuthorize(req, res, runtime);
    return true;
  }
  if (path === "/api/app/wechat/bind/callback" && method === "GET") {
    await handleAppWechatBindCallback(req, res, runtime);
    return true;
  }
  // ---- M5：2FA / 验证码 / 找回密码 / 邮箱 ----
  if (path === "/api/auth/totp" && method === "POST") {
    await handleTotpLogin(req, res, runtime);
    return true;
  }
  if (path === "/api/captcha/arithmetic" && method === "POST") {
    await handleCaptchaChallenge(req, res, runtime);
    return true;
  }
  if (path === "/api/captcha/config" && method === "GET") {
    const provider = runtime.config.captcha?.provider ?? "arithmetic";
    const sceneId = provider === "aliyun" ? runtime.config.captcha?.aliyun?.sceneId : undefined;
    const prefix = provider === "aliyun" ? runtime.config.captcha?.aliyun?.prefix : undefined;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ provider, sceneId, prefix }));
    return true;
  }
  if (path === "/api/auth/password/reset" && method === "POST") {
    await handleResetRequest(req, res, runtime);
    return true;
  }
  if (path === "/api/auth/password/reset/confirm" && method === "POST") {
    await handleResetConfirm(req, res, runtime);
    return true;
  }
  if (path.startsWith("/api/account/llm/")) {
    const handled = await handleAccountLlm(req, res, runtime);
    if (handled) return true;
  }
  if (await handleVoiceConfig(req, res, runtime)) return true;
  if (await handleVoiceSession(req, res, runtime)) return true;
  if (path === "/api/account/email" && method === "POST") {
    await handleBindEmail(req, res, runtime);
    return true;
  }
  if (path === "/api/account/email/verify" && method === "POST") {
    await handleVerifyEmail(req, res, runtime);
    return true;
  }
  if (path === "/api/account/email/unbind" && method === "POST") {
    await handleUnbindEmail(req, res, runtime);
    return true;
  }
  if (path === "/api/account/phone" && method === "POST") {
    await handleBindPhone(req, res, runtime);
    return true;
  }
  if (path === "/api/account/phone/verify" && method === "POST") {
    await handleVerifyPhone(req, res, runtime);
    return true;
  }
  if (path === "/api/account/phone/unbind" && method === "POST") {
    await handleUnbindPhone(req, res, runtime);
    return true;
  }
  if (path === "/api/account/wechat/unbind" && method === "POST") {
    await handleUnbindWechat(req, res, runtime);
    return true;
  }
  if (path === "/api/account/apple/unbind" && method === "POST") {
    await handleUnbindApple(req, res, runtime);
    return true;
  }
  if (path === "/api/billing/plans" && method === "GET") {
    handleBillingPlans(req, res, runtime);
    return true;
  }
  if (path === "/api/billing/subscription" && method === "GET") {
    await handleSubscription(req, res, runtime);
    return true;
  }
  if (path === "/api/billing/unicpay/initiate" && method === "POST") {
    await handleUnicpayInitiate(req, res, runtime);
    return true;
  }
  if (path === "/api/billing/unicpay/prepay" && method === "POST") {
    await handleUnicpayPrepay(req, res, runtime);
    return true;
  }
  if (path === "/api/billing/unicpay/store/verify" && method === "POST") {
    await handleUnicpayStoreVerify(req, res, runtime);
    return true;
  }
  if (path === "/api/billing/unicpay/webhook" && method === "POST") {
    await handleUnicpayWebhook(req, res, runtime);
    return true;
  }
  if (path === "/api/credits/balance" && method === "GET") {
    await handleCreditsBalance(req, res, runtime);
    return true;
  }
  if (path === "/api/credits/usage" && method === "GET") {
    await handleCreditsUsage(req, res, runtime);
    return true;
  }
  if (path === "/api/credits/spend-daily" && method === "GET") {
    await handleCreditsDailySpend(req, res, runtime);
    return true;
  }
  if (path === "/api/credits/recharge" && method === "POST") {
    await handleCreditsRecharge(req, res, runtime);
    return true;
  }
  if (path === "/api/credits/tiers" && method === "GET") {
    handleCreditsTiers(req, res, runtime);
    return true;
  }
  if (path === "/api/billing/order/check" && method === "POST") {
    await handleBillingOrderCheck(req, res, runtime);
    return true;
  }
  if (path === "/api/wechat/oauth/authorize" && method === "GET") {
    handleWechatOauthAuthorize(req, res, runtime);
    return true;
  }
  if (path === "/api/wechat/oauth/callback" && method === "GET") {
    await handleWechatOauthCallback(req, res, runtime);
    return true;
  }
  if (path === "/api/account" && method === "GET") {
    await handleAccountInfo(req, res, runtime);
    return true;
  }
  if (path === "/api/account" && method === "PATCH") {
    await handleUpdateDisplayName(req, res, runtime);
    return true;
  }
  if (path === "/api/account" && method === "DELETE") {
    await handleDeleteAccount(req, res, runtime);
    return true;
  }
  if (path === "/api/account/2fa/enable" && method === "POST") {
    handleEnable2fa(req, res, runtime);
    return true;
  }
  if (path === "/api/account/2fa/verify" && method === "POST") {
    await handleActivate2fa(req, res, runtime);
    return true;
  }
  if (path === "/api/account/2fa/disable" && method === "POST") {
    await handleDisable2fa(req, res, runtime);
    return true;
  }

  // ---- host 端点 ----
  if (path === "/api/hosts" && method === "GET") {
    await handleListHosts(req, res, runtime);
    return true;
  }
  if (path === "/api/hosts/self-revoke" && method === "POST") {
    await handleSelfRevoke(req, res, runtime);
    return true;
  }
  if (path === "/api/hosts/llm-key" && method === "POST") {
    await handleHostLlmKey(req, res, runtime);
    return true;
  }
  if (path === "/api/hosts/self/meta" && method === "POST") {
    await handleHostMeta(req, res, runtime);
    return true;
  }
  if (path === "/api/hosts/register" && method === "POST") {
    await handleRegister(req, res, runtime);
    return true;
  }
  if (path === "/api/bind-sessions" && method === "POST") {
    await handleCreateBindSession(req, res, runtime);
    return true;
  }
  const bindApproveMatch = /^\/api\/bind-sessions\/([^/]+)\/approve$/.exec(path);
  if (bindApproveMatch !== null && method === "POST") {
    await handleApproveBindSession(req, res, runtime, decodeURIComponent(bindApproveMatch[1]!));
    return true;
  }
  const bindConsumeMatch = /^\/api\/bind-sessions\/([^/]+)\/consume$/.exec(path);
  if (bindConsumeMatch !== null && method === "POST") {
    await handleConsumeBindSession(req, res, runtime, decodeURIComponent(bindConsumeMatch[1]!));
    return true;
  }
  const bindMatch = /^\/api\/bind-sessions\/([^/]+)$/.exec(path);
  if (bindMatch !== null && method === "GET") {
    await handleGetBindSession(req, res, runtime, decodeURIComponent(bindMatch[1]!));
    return true;
  }
  if (path === "/api/hosts/join-token" && method === "POST") {
    await handleCreateJoinToken(req, res, runtime);
    return true;
  }
  if (path === "/api/hosts/join-tokens" && method === "GET") {
    await handleListJoinTokens(req, res, runtime);
    return true;
  }
  // ---- 节点端点（30-relay-node，协议 B 上行）----
  if (path === "/api/nodes/register" && method === "POST") {
    await handleNodeRegister(req, res, runtime);
    return true;
  }
  if (path === "/api/nodes/heartbeat" && method === "POST") {
    await handleNodeHeartbeat(req, res, runtime);
    return true;
  }
  if (path === "/api/nodes/hosts" && method === "POST") {
    await handleNodeHosts(req, res, runtime);
    return true;
  }
  if (path === "/api/nodes/sync" && method === "POST") {
    await handleNodeSync(req, res, runtime);
    return true;
  }
  if (path === "/api/nodes/leave" && method === "POST") {
    await handleNodeLeave(req, res, runtime);
    return true;
  }
  if (path === "/api/nodes/assign" && method === "POST") {
    await handleNodeAssign(req, res, runtime);
    return true;
  }
  if (path === "/api/usage/report" && method === "POST") {
    await handleReportUsage(req, res, runtime);
    return true;
  }
  if (path === "/api/usage" && method === "GET") {
    await handleGetUsage(req, res, runtime);
    return true;
  }
  if (path === "/api/relay/usage/report" && method === "POST") {
    await handleRelayUsageReport(req, res, runtime);
    return true;
  }
  if (path === "/api/usage/host" && method === "GET") {
    await handleGetHostUsage(req, res, runtime);
    return true;
  }
  if (path === "/api/host/usage/report" && method === "POST") {
    await handleHostReportUsage(req, res, runtime);
    return true;
  }
  // 产品分析事件上报（57-retention-analytics，Phase 2）：用户会话鉴权 + 幂等（event_id 去重）
  if (path === "/api/analytics/event" && method === "POST") {
    const auth = authenticate(req, runtime);
    if (auth === null) {
      writeError(res, 401, "UNAUTHORIZED", "sign in required");
      return true;
    }
    const body = await readJsonBodyAny(req);
    if (body === null) {
      writeError(res, 400, "BAD_REQUEST", "invalid body");
      return true;
    }
    const list = Array.isArray(body) ? body : [body];
    // Open schema: any non-empty event name is accepted. The allowlist is gone —
    // this is an analytics ingestion endpoint, and rejecting unknown event names
    // would turn every new feature into a backend deploy. Anti-abuse lives in
    // token auth + event_id idempotency (+ rate limiting), not here.
    const knownEvents = new Set([
      "app_open", "purchase_start", "purchase_complete", "purchase_fail",
      "purchase_cancel", "purchase_pending", "app_review_triggered",
    ]);
    const knownKinds = new Set(["subscription", "credit"]);
    // Warn once per unknown name/kind within a request (avoid log flooding from a buggy client).
    const warnedEvents = new Set<string>();
    const warnedKinds = new Set<string>();
    let count = 0;
    let skipped = 0;
    for (const e of list as Array<Record<string, unknown>>) {
      const event = typeof e?.event === "string" ? e.event : "";
      const deviceId = typeof e?.deviceId === "string" ? e.deviceId : "";
      const tsRaw = e?.ts;
      const ts = typeof tsRaw === "number" && tsRaw > 0 && tsRaw <= Date.now() + 24 * 3600_000 ? tsRaw : Date.now();
      const eventId = typeof e?.eventId === "string" ? e.eventId : "";
      const props = (typeof e?.props === "object" && e.props !== null ? e.props : {}) as Record<string, unknown>;
      // purchase_* events must carry a non-empty `kind` so the funnel can be grouped.
      const isPurchase = event.startsWith("purchase_");
      const kind = typeof props.kind === "string" ? props.kind : "";
      const kindOk = !isPurchase || kind !== "";
      if (event === "" || deviceId === "" || eventId === "" || !kindOk) {
        skipped += 1;
        continue;
      }
      // Unknown event/kind is still recorded; warn only (observability, not a gate).
      if (!knownEvents.has(event) && !warnedEvents.has(event)) {
        console.warn(`[analytics] unknown event name: ${event}`);
        warnedEvents.add(event);
      }
      if (isPurchase && !knownKinds.has(kind) && !warnedKinds.has(kind)) {
        console.warn(`[analytics] unknown kind for ${event}: ${kind}`);
        warnedKinds.add(kind);
      }
      const inserted = await runtime.store.recordAnalyticsEvent({ event, userId: auth.userId, deviceId, ts, props, eventId });
      if (inserted) count += 1;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, count, skipped }));
    return true;
  }
  const joinTokenMatch = /^\/api\/hosts\/join-tokens\/([^/]+)$/.exec(path);
  if (joinTokenMatch !== null && method === "DELETE") {
    await handleRevokeJoinToken(req, res, runtime, decodeURIComponent(joinTokenMatch[1]!));
    return true;
  }
  const shareMatch = /^\/api\/hosts\/([^/]+)\/share(?:\/([^/]+))?$/.exec(path);
  if (shareMatch !== null) {
    const hostId = decodeURIComponent(shareMatch[1]!);
    if (method === "POST") {
      await handleShareHost(req, res, runtime, hostId);
      return true;
    }
    if (method === "GET") {
      await handleListShares(req, res, runtime, hostId);
      return true;
    }
    if (method === "DELETE" && shareMatch[2] !== undefined) {
      await handleRevokeShare(req, res, runtime, hostId, decodeURIComponent(shareMatch[2]));
      return true;
    }
  }
  const hostMatch = /^\/api\/hosts\/([^/]+)$/.exec(path);
  if (hostMatch !== null) {
    const hostId = decodeURIComponent(hostMatch[1]!);
    if (method === "PATCH") {
      await handleRenameHost(req, res, runtime, hostId);
      return true;
    }
    if (method === "DELETE") {
      await handleRevokeHost(req, res, runtime, hostId);
      return true;
    }
  }

  writeError(res, 404, "NOT_FOUND", `no such endpoint: ${method} ${path}`);
  return true;
}

/** 公开客户端能力：注册开关/通道可用性（注册页、找回密码页显隐入口用，未认证）。 */
function handleCapabilities(_req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      registration: runtime.config.registration ?? "closed",
      emailEnabled: runtime.config.email !== undefined,
      smsEnabled: runtime.config.sms !== undefined,
      captchaProvider: runtime.config.captcha?.provider ?? "arithmetic",
      site: runtime.config.site ?? {},
      wechatLoginEnabled: runtime.config.wechatLogin !== undefined,
      appleLoginEnabled: runtime.config.appleLogin !== undefined,
    }),
  );
}

// ---- 微信登录（网站应用 OAuth；仅登录，与支付无关） ----

function wechatLoginConfig(runtime: HubRuntime): WechatLoginConfig | null {
  return runtime.config.wechatLogin ?? null;
}

function wechatLoginError(res: ServerResponse): void {
  writeError(res, 404, "WECHAT_LOGIN_DISABLED", "wechat login is not configured (hub.json wechatLogin)");
}

function wechatAppLoginError(res: ServerResponse): void {
  writeError(res, 404, "WECHAT_LOGIN_DISABLED", "wechat app login is not configured (hub.json wechatAppLogin)");
}

const appWechatLoginLimiter = createLoginLimiter(5, 10 * 60 * 1000); // 同 IP 5 次/10 分钟

/** 当前部署的 App 回跳 scheme（白名单首个；未配置 → null，安全失败）。 */
function appScheme(runtime: HubRuntime): string | null {
  const schemes = runtime.config.appSchemes ?? [];
  return schemes.length > 0 ? schemes[0]! : null;
}

/** 构建 `scheme://oauth/callback?<params>` 回跳；白名单空 → null（不默认放行）。 */
function appRedirect(runtime: HubRuntime, params: Record<string, string>): string | null {
  const scheme = appScheme(runtime);
  if (scheme === null) return null;
  const qs = new URLSearchParams(params).toString();
  return `${scheme}://oauth/callback${qs ? `?${qs}` : ""}`;
}

// ---- App 苹果登录（Sign in with Apple，仅 iOS）----

function appleLoginConfig(runtime: HubRuntime): AppleLoginConfig | null {
  return runtime.config.appleLogin ?? null;
}

function appleLoginError(res: ServerResponse): void {
  writeError(res, 404, "APPLE_LOGIN_DISABLED", "apple login is not configured (hub.json appleLogin)");
}

const appleLoginLimiter = createLoginLimiter(5, 10 * 60 * 1000); // 同 IP 5 次/10 分钟

/**
 * App 苹果登录：验 identityToken（含 nonce 防重放）→ 换 authorizationCode →
 * 仅凭 sub 找号/建号 → 加密存令牌 → 签发会话。
 */
async function handleAppleLogin(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const cfg = appleLoginConfig(runtime);
  if (cfg === null) {
    appleLoginError(res);
    return;
  }
  const ip = clientIp(req, runtime);
  if (appleLoginLimiter.allow(ip) > 0) {
    writeError(res, 429, "RATE_LIMITED", "too many apple login attempts");
    return;
  }
  const body = await readJsonBody(req);
  const identityToken = typeof body?.identity_token === "string" ? body.identity_token : "";
  const nonce = typeof body?.nonce === "string" ? body.nonce : "";
  const code = typeof body?.authorization_code === "string" ? body.authorization_code : "";
  const fullName = typeof body?.full_name === "string" && body.full_name !== "" ? body.full_name : null;
  if (identityToken === "" || nonce === "") {
    writeError(res, 400, "BAD_REQUEST", "identity_token and nonce are required");
    return;
  }

  let privateKeyPem: string;
  try {
    privateKeyPem = await loadApplePrivateKey(cfg.privateKeyPath);
  } catch {
    writeError(res, 503, "APPLE_KEY_ERROR", "failed to load apple private key");
    return;
  }
  const clientSecret = makeAppleClientSecret({
    teamId: cfg.teamId,
    keyId: cfg.keyId,
    clientId: cfg.clientId,
    privateKeyPem,
    nowMs: Date.now(),
  });

  const claims = await verifyAppleIdToken(identityToken, { clientId: cfg.clientId, nonce, nowMs: Date.now(), fetchImpl: fetch });
  if (claims === null) {
    appleLoginLimiter.fail(ip);
    writeError(res, 401, "APPLE_IDENTITY_INVALID", "apple identity token verification failed");
    return;
  }

  // 换 authorizationCode（每次登录都换；refresh_token 仅首次返回）
  let refreshToken: string | null = null;
  let accessToken: string | null = null;
  if (code !== "") {
    const tok = await exchangeAppleCode(code, { clientId: cfg.clientId, clientSecret, fetchImpl: fetch });
    if (tok === null) {
      appleLoginLimiter.fail(ip);
      writeError(res, 401, "APPLE_CODE_FAILED", "failed to exchange apple authorization code");
      return;
    }
    refreshToken = tok.refreshToken;
    accessToken = tok.accessToken;
  }

  // 找号/建号：仅凭 sub（绝不按邮箱并号 → 防账号接管）
  let user = await runtime.store.getUserByAppleSub(claims.sub);
  if (user === null) {
    const name = `apple-${claims.sub.slice(0, 12)}`;
    user = await runtime.store.createAppleUser(name, claims.sub, claims.email, fullName);
    await runtime.store.setDisplayName(user.id, sanitizeExternalName(fullName) ?? defaultDisplayName(user.id));
    user = (await runtime.store.getUserById(user.id)) ?? user;
  } else {
    const email = claims.email ?? user.appleEmail;
    const fn = fullName ?? user.appleFullName;
    await runtime.store.bindApple(user.id, claims.sub, email, fn);
  }

  if (user.accountStatus !== "active") {
    writeError(res, 403, "FORBIDDEN", "account not active");
    return;
  }

  // 加密存令牌
  await runtime.store.storeAppleTokens(
    user.id,
    refreshToken !== null ? encryptToken(refreshToken, cfg.tokenEncKey) : null,
    accessToken !== null ? encryptToken(accessToken, cfg.tokenEncKey) : null,
    Date.now(),
  );

  const tokens = await runtime.auth.issueSession(user.id);
  if (tokens === null) {
    writeError(res, 403, "FORBIDDEN", "account not active");
    return;
  }
  await runtime.store.recordAudit(user.id, "apple.login.ok", {}, ip);
  appleLoginLimiter.clear(ip);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: accountUserView(user) }));
}

/** 已登录用户绑定 Apple：验 identityToken → 越权检测 → 绑 apple_sub（+ 存令牌供删号吊销）。 */
async function handleAppleBind(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const cfg = appleLoginConfig(runtime);
  if (cfg === null) {
    appleLoginError(res);
    return;
  }
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const currentUser = await runtime.store.getUserById(auth.userId);
  if (currentUser === null || currentUser.accountStatus !== "active") {
    writeError(res, 403, "FORBIDDEN", "account not active");
    return;
  }
  const body = await readJsonBody(req);
  const identityToken = typeof body?.identity_token === "string" ? body.identity_token : "";
  const nonce = typeof body?.nonce === "string" ? body.nonce : "";
  const code = typeof body?.authorization_code === "string" ? body.authorization_code : "";
  const fullName = typeof body?.full_name === "string" && body.full_name !== "" ? body.full_name : null;
  if (identityToken === "" || nonce === "") {
    writeError(res, 400, "BAD_REQUEST", "identity_token and nonce are required");
    return;
  }

  let privateKeyPem: string;
  try {
    privateKeyPem = await loadApplePrivateKey(cfg.privateKeyPath);
  } catch {
    writeError(res, 503, "APPLE_KEY_ERROR", "failed to load apple private key");
    return;
  }
  const clientSecret = makeAppleClientSecret({
    teamId: cfg.teamId,
    keyId: cfg.keyId,
    clientId: cfg.clientId,
    privateKeyPem,
    nowMs: Date.now(),
  });

  const claims = await verifyAppleIdToken(identityToken, { clientId: cfg.clientId, nonce, nowMs: Date.now(), fetchImpl: fetch });
  if (claims === null) {
    writeError(res, 401, "APPLE_IDENTITY_INVALID", "apple identity token verification failed");
    return;
  }

  // 越权检测：该 Apple 身份已被别的账号绑定
  const holder = await runtime.store.getUserByAppleSub(claims.sub);
  if (holder !== null && holder.id !== auth.userId) {
    writeError(res, 409, "APPLE_ALREADY_BOUND", "this apple id is already bound to another account");
    return;
  }

  // 换 code 存令牌（尽力而为；供删号吊销，失败不阻断绑定）
  if (code !== "") {
    const tok = await exchangeAppleCode(code, { clientId: cfg.clientId, clientSecret, fetchImpl: fetch });
    if (tok !== null) {
      await runtime.store.storeAppleTokens(
        auth.userId,
        tok.refreshToken !== null ? encryptToken(tok.refreshToken, cfg.tokenEncKey) : null,
        encryptToken(tok.accessToken, cfg.tokenEncKey),
        Date.now(),
      );
    }
  }

  // 绑定：Apple 仅首次授权返回 email/姓名，重绑时用兜底避免清空已有值
  await runtime.store.bindApple(
    auth.userId,
    claims.sub,
    claims.email ?? currentUser.appleEmail,
    fullName ?? currentUser.appleFullName,
  );
  await runtime.store.recordAudit(auth.userId, "apple.bind.ok", {}, clientIp(req, runtime));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

/** 71 B3：微信流程态（4 个内存 Map → `wechat_flows` 表；跨实例）。 */
async function setWechatFlow(
  runtime: HubRuntime,
  token: string,
  kind: string,
  payload: Record<string, unknown>,
  userId: number | null,
  ip: string | null,
  ttlMs: number,
): Promise<void> {
  await runtime.store.setWechatFlow(token, kind, userId, JSON.stringify(payload), ip, Date.now() + ttlMs);
}

/** 原子消费（一次性）：把 payload 与 userId 摊平返回，调用点沿用旧 Map 条目的字段名。 */
async function consumeWechatFlow<T extends Record<string, unknown>>(
  runtime: HubRuntime,
  token: string,
  kind: string,
): Promise<(T & { userId: number | null }) | null> {
  const row = await runtime.store.consumeWechatFlow(token, kind, Date.now());
  if (row === null) return null;
  // 71 B3 加固：payload 脏数据（手动改库 / 未来写 bug）→ 当无效流程态，别让 JSON.parse 抛异常 500 整个请求。
  // 注：原子 consume 已把行删掉——token 已被消费，返回 null 只是让调用方走「invalid state」分支。
  let payload: T;
  try {
    payload = JSON.parse(row.payload) as T;
  } catch {
    return null;
  }
  return { ...payload, userId: row.userId };
}

/** 未认证用户登录：生成一次性 state（含回跳 next）→ 302 到 qrconnect（PC 扫码 / 微信内一键）。 */
async function handleWechatLoginAuthorize(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const wl = wechatLoginConfig(runtime);
  if (wl === null) {
    wechatLoginError(res);
    return;
  }
  const url = new URL(req.url ?? "/", "http://rdsh.local");
  const next = safeRedirect(url.searchParams.get("next")) ?? "/portal/hosts";
  const ip = clientIp(req, runtime);
  const state = randomToken(24);
  await setWechatFlow(runtime, state, "login", { next }, null, ip, WECHAT_STATE_TTL_MS);
  res.writeHead(302, { location: wechatLoginUrl(wl.appid, wl.redirectUri, state) });
  res.end();
}

/** 登录回调：校验 state → code→openid/unionid → 找号/建号 → 发会话 → 302 回首页。 */
async function handleWechatLoginCallback(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const wl = wechatLoginConfig(runtime);
  if (wl === null) {
    wechatLoginError(res);
    return;
  }
  const url = new URL(req.url ?? "/", "http://rdsh.local");
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (typeof code !== "string" || code === "" || typeof state !== "string" || state === "") {
    writeError(res, 400, "BAD_REQUEST", "missing code or state");
    return;
  }
  const ip = clientIp(req, runtime);
  // state = 随机 24 字符 + 一次性 + 10 分钟 TTL（标准 OAuth CSRF 防护）；
  // 不做 IP 绑定——国内宽带/移动 CGNAT 或 IP 轮换下回调 IP 会变，误伤正常登录
  const st = await consumeWechatFlow<{ next?: string }>(runtime, state, "login");
  if (st === null) {
    writeError(res, 400, "BAD_STATE", "invalid or expired state");
    return;
  }

  const id = await exchangeWechatLoginCode(wl.appid, wl.appSecret, code);
  if (id === null) {
    writeError(res, 400, "OAUTH_FAILED", "failed to exchange code for openid");
    return;
  }

  // 找号：unionid 优先（跨应用账号身份），wxweb_openid 兜底（unionid 缺失时）
  let user = id.unionid !== null ? await runtime.store.getUserByWechatUnionid(id.unionid) : null;
  if (user === null) user = await runtime.store.getUserByWxwebOpenid(id.openid);
  if (user !== null) {
    // unionid 命中但本网站 openid 未记（同用户未来另一 AppID 建号后首次网页登录）→ 补绑 openid
    if (user.wxwebOpenid === null) await runtime.store.bindWechat(user.id, id.openid, id.unionid, id.nickname, id.avatar);
    await runtime.store.touchLastLogin(user.id); // feature 16
    await runtime.store.recordAudit(user.id, "wechat.login.ok", {}, ip);
    const tokens = await runtime.auth.issueSession(user.id);
    if (tokens === null) {
      writeError(res, 403, "FORBIDDEN", "account not active");
      return;
    }
    const domain = cookieDomain(req, runtime);
    res.writeHead(302, {
      location: st.next ?? "/portal/hosts",
      "set-cookie": [sessionCookie(tokens.accessToken, domain), refreshCookie(tokens.refreshToken, domain)],
    });
    res.end();
    return;
  }

  // 未找到已绑定账号 → 暂存微信身份，跳登录页让用户确认是否新建（不静默建号）
  const pendingToken = randomToken(24);
  await setWechatFlow(runtime, pendingToken, "pending", { openid: id.openid, unionid: id.unionid, nickname: id.nickname, avatar: id.avatar, app: false }, null, ip, WECHAT_STATE_TTL_MS);
  res.writeHead(302, { location: `/portal/login?wechat-new=${encodeURIComponent(pendingToken)}&next=${encodeURIComponent(st.next ?? "/portal/hosts")}` });
  res.end();
}

/** 确认新建账号：校验待确认 token → 建号 + 试用（同 IP 上限）→ 发会话（JSON，前端导航）。 */
async function handleWechatConfirm(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  if (wechatLoginConfig(runtime) === null) {
    wechatLoginError(res);
    return;
  }
  const body = await readJsonBody(req);
  const token = typeof body?.token === "string" ? body.token : "";
  if (token === "") {
    writeError(res, 400, "BAD_REQUEST", "missing token");
    return;
  }
  const ip = clientIp(req, runtime);
  const pending = await consumeWechatFlow<{ openid: string; unionid: string | null; nickname: string | null; avatar: string | null; app: boolean }>(runtime, token, "pending");
  if (pending === null) {
    writeError(res, 400, "BAD_STATE", "invalid or expired token");
    return;
  }

  // 竞态兜底：确认前该微信已被绑（如另一窗口已建号）→ 直接登录
  const existing = (pending.unionid !== null ? await runtime.store.getUserByWechatUnionid(pending.unionid) : null) ?? await runtime.store.getUserByWxwebOpenid(pending.openid);
  let user = existing;
  if (user === null) {
    // 同 IP 试用上限（R8）
    let lim = wechatTrialRate.get(ip);
    if (lim === undefined || Date.now() - lim.windowStart > WECHAT_TRIAL_LIMIT.windowMs) {
      lim = { count: 0, windowStart: Date.now() };
    }
    if (lim.count >= WECHAT_TRIAL_LIMIT.max) {
      wechatTrialRate.set(ip, lim);
      writeError(res, 429, "RATE_LIMITED", "too many trial accounts from this IP");
      return;
    }
    lim.count += 1;
    wechatTrialRate.set(ip, lim);

    let name = `wx_${pending.unionid ?? pending.openid}`;
    let n = 1;
    while (await runtime.store.getUserByName(name) !== null) {
      name = `wx_${pending.unionid ?? pending.openid}_${n++}`;
    }
    user = await runtime.store.createWechatUser(name, pending.openid, pending.unionid, pending.nickname, pending.avatar);
    await runtime.store.setDisplayName(user.id, sanitizeExternalName(pending.nickname) ?? defaultDisplayName(user.id));
    user = (await runtime.store.getUserById(user.id)) ?? user;
    const trialDays = runtime.config.billing?.trialDays ?? BILLING_DEFAULTS.trialDays;
    const now = Date.now();
    await runtime.store.startTrial(user.id, now, now + trialDays * 24 * 3600 * 1000);
    await runtime.store.recordAudit(user.id, "wechat.login.created", { openid: pending.openid }, ip);
  }
  if (user.accountStatus !== "active") {
    writeError(res, 403, "FORBIDDEN", "account not active");
    return;
  }
  await runtime.store.touchLastLogin(user.id); // feature 16
  const tokens = await runtime.auth.issueSession(user.id);
  if (tokens === null) {
    writeError(res, 403, "FORBIDDEN", "account not active");
    return;
  }
  const domain = cookieDomain(req, runtime);
  res.writeHead(200, { "content-type": "application/json", "set-cookie": [sessionCookie(tokens.accessToken, domain), refreshCookie(tokens.refreshToken, domain)] });
  res.end(JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: accountUserView(user) }));
}

/** 已登录用户绑定微信：state 绑定 userId → 302 到 qrconnect。 */
async function handleWechatBindAuthorize(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const wl = wechatLoginConfig(runtime);
  if (wl === null) {
    wechatLoginError(res);
    return;
  }
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const state = randomToken(24);
  await setWechatFlow(runtime, state, "bind", {}, auth.userId, clientIp(req, runtime), WECHAT_STATE_TTL_MS);
  // 绑定流程回调到 bind/callback（同域名换路径，微信校验的是授权回调域名而非路径）
  const bindUri = new URL(wl.redirectUri);
  bindUri.pathname = "/api/wechat/bind/callback";
  res.writeHead(302, { location: wechatLoginUrl(wl.appid, bindUri.toString(), state) });
  res.end();
}

/** 绑定回调：校验 state（含 userId）→ code→openid → 校验未被占用 → 绑定当前用户 → 302 回设置页。 */
async function handleWechatBindCallback(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const wl = wechatLoginConfig(runtime);
  if (wl === null) {
    wechatLoginError(res);
    return;
  }
  const url = new URL(req.url ?? "/", "http://rdsh.local");
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (typeof code !== "string" || code === "" || typeof state !== "string" || state === "") {
    writeError(res, 400, "BAD_REQUEST", "missing code or state");
    return;
  }
  // 不做 IP 绑定（同登录流程：CGNAT/IP 轮换下会误伤）
  const st = await consumeWechatFlow(runtime, state, "bind");
  if (st === null) {
    writeError(res, 400, "BAD_STATE", "invalid or expired state");
    return;
  }
  const userId = st.userId;
  if (userId === null || !Number.isInteger(userId) || userId <= 0) {
    writeError(res, 400, "BAD_STATE", "invalid state");
    return;
  }
  const id = await exchangeWechatLoginCode(wl.appid, wl.appSecret, code);
  if (id === null) {
    writeError(res, 400, "OAUTH_FAILED", "failed to exchange code for openid");
    return;
  }
  const holder = (id.unionid !== null ? await runtime.store.getUserByWechatUnionid(id.unionid) : null) ?? await runtime.store.getUserByWxwebOpenid(id.openid);
  if (holder !== null && holder.id !== userId) {
    writeError(res, 409, "WECHAT_ALREADY_BOUND", "this wechat is already bound to another account");
    return;
  }
  await runtime.store.bindWechat(userId, id.openid, id.unionid, id.nickname, id.avatar);
  await runtime.store.recordAudit(userId, "wechat.bind.ok", {}, clientIp(req, runtime));
  res.writeHead(302, { location: "/portal/settings/account" });
  res.end();
}

// ---- App 微信登录（/api/app/wechat/*，JSON 会话 + scheme 回跳，复用门户公共逻辑）----

/** SDK 路径：移动应用 code → 找号/建号 → JSON 会话；新用户返回 needConfirm+pendingToken。 */
async function handleAppWechatLogin(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const cfg = runtime.config.wechatAppLogin;
  if (cfg === undefined) {
    wechatAppLoginError(res);
    return;
  }
  const ip = clientIp(req, runtime);
  if (appWechatLoginLimiter.allow(ip) > 0) {
    writeError(res, 429, "RATE_LIMITED", "too many wechat login attempts");
    return;
  }
  const body = await readJsonBody(req);
  const code = typeof body?.code === "string" ? body.code : "";
  if (code === "") {
    writeError(res, 400, "BAD_REQUEST", "missing code");
    return;
  }
  const id = await exchangeWechatLoginCode(cfg.appid, cfg.appSecret, code);
  if (id === null) {
    appWechatLoginLimiter.fail(ip);
    writeError(res, 400, "OAUTH_FAILED", "failed to exchange code for openid");
    return;
  }
  let user = id.unionid !== null ? await runtime.store.getUserByWechatUnionid(id.unionid) : null;
  if (user === null) user = await runtime.store.getUserByWxappOpenid(id.openid);
  if (user !== null) {
    if (user.wxappOpenid === null) await runtime.store.bindWechatApp(user.id, id.openid, id.unionid, id.nickname, id.avatar);
    if (user.accountStatus !== "active") {
      writeError(res, 403, "FORBIDDEN", "account not active");
      return;
    }
    await runtime.store.touchLastLogin(user.id);
    await runtime.store.recordAudit(user.id, "wechat.app.login.ok", {}, ip);
    const tokens = await runtime.auth.issueSession(user.id);
    if (tokens === null) {
      writeError(res, 403, "FORBIDDEN", "account not active");
      return;
    }
    appWechatLoginLimiter.clear(ip);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: accountUserView(user) }));
    return;
  }
  // 新用户 → 不静默建号，返回 pendingToken 由 App 确认
  const pendingToken = randomToken(24);
  await setWechatFlow(runtime, pendingToken, "pending", { openid: id.openid, unionid: id.unionid, nickname: id.nickname, avatar: id.avatar, app: true }, null, ip, WECHAT_STATE_TTL_MS);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ needConfirm: true, pendingToken }));
}

/** 确认新建账号（App 两条路径共用）：校验 pendingToken → 建号 + 试用（同 IP 上限）→ JSON 会话。 */
async function handleAppWechatConfirm(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  if (runtime.config.wechatAppLogin === undefined && wechatLoginConfig(runtime) === null) {
    wechatAppLoginError(res);
    return;
  }
  const body = await readJsonBody(req);
  const token = typeof body?.pendingToken === "string" ? body.pendingToken : "";
  if (token === "") {
    writeError(res, 400, "BAD_REQUEST", "missing pendingToken");
    return;
  }
  const ip = clientIp(req, runtime);
  const pending = await consumeWechatFlow<{ openid: string; unionid: string | null; nickname: string | null; avatar: string | null; app: boolean }>(runtime, token, "pending");
  if (pending === null) {
    writeError(res, 400, "BAD_STATE", "invalid or expired token");
    return;
  }
  const existing = (pending.unionid !== null ? await runtime.store.getUserByWechatUnionid(pending.unionid) : null) ?? (pending.app ? await runtime.store.getUserByWxappOpenid(pending.openid) : await runtime.store.getUserByWxwebOpenid(pending.openid));
  let user = existing;
  if (user === null) {
    let lim = wechatTrialRate.get(ip);
    if (lim === undefined || Date.now() - lim.windowStart > WECHAT_TRIAL_LIMIT.windowMs) {
      lim = { count: 0, windowStart: Date.now() };
    }
    if (lim.count >= WECHAT_TRIAL_LIMIT.max) {
      wechatTrialRate.set(ip, lim);
      writeError(res, 429, "RATE_LIMITED", "too many trial accounts from this IP");
      return;
    }
    lim.count += 1;
    wechatTrialRate.set(ip, lim);
    let name = `wx_${pending.unionid ?? pending.openid}`;
    let n = 1;
    while (await runtime.store.getUserByName(name) !== null) name = `wx_${pending.unionid ?? pending.openid}_${n++}`;
    user = pending.app
      ? await runtime.store.createWechatAppUser(name, pending.openid, pending.unionid, pending.nickname, pending.avatar)
      : await runtime.store.createWechatUser(name, pending.openid, pending.unionid, pending.nickname, pending.avatar);
    await runtime.store.setDisplayName(user.id, sanitizeExternalName(pending.nickname) ?? defaultDisplayName(user.id));
    user = (await runtime.store.getUserById(user.id)) ?? user;
    const trialDays = runtime.config.billing?.trialDays ?? BILLING_DEFAULTS.trialDays;
    const now = Date.now();
    await runtime.store.startTrial(user.id, now, now + trialDays * 24 * 3600 * 1000);
    await runtime.store.recordAudit(user.id, "wechat.app.login.created", { openid: pending.openid }, ip);
  }
  if (user.accountStatus !== "active") {
    writeError(res, 403, "FORBIDDEN", "account not active");
    return;
  }
  await runtime.store.touchLastLogin(user.id);
  const tokens = await runtime.auth.issueSession(user.id);
  if (tokens === null) {
    writeError(res, 403, "FORBIDDEN", "account not active");
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: accountUserView(user) }));
}

/** 扫码路径第 1 步：302 到 qrconnect（网站应用），回调 /api/app/wechat/callback。 */
async function handleAppWechatAuthorize(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const wl = wechatLoginConfig(runtime);
  if (wl === null) {
    wechatLoginError(res);
    return;
  }
  const state = randomToken(24);
  await setWechatFlow(runtime, state, "app-login", {}, null, clientIp(req, runtime), WECHAT_STATE_TTL_MS);
  const cb = new URL(wl.redirectUri);
  cb.pathname = "/api/app/wechat/callback";
  cb.search = "";
  cb.hash = "";
  res.writeHead(302, { location: wechatLoginUrl(wl.appid, cb.toString(), state) });
  res.end();
}

/** 扫码路径第 2 步：微信回调 → 302 回 App（handoff 一次性码 / 新用户带 needConfirm）。 */
async function handleAppWechatCallback(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const wl = wechatLoginConfig(runtime);
  const redirect = (params: Record<string, string>): void => {
    const target = appRedirect(runtime, params);
    if (target === null) {
      writeError(res, 503, "APP_REDIRECT_DISABLED", "no app scheme configured (hub.json appSchemes)");
      return;
    }
    res.writeHead(302, { location: target });
    res.end();
  };
  if (wl === null) {
    wechatLoginError(res);
    return;
  }
  const url = new URL(req.url ?? "/", "http://rdsh.local");
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (typeof code !== "string" || code === "" || typeof state !== "string" || state === "") {
    redirect({ error: "BAD_REQUEST" });
    return;
  }
  const st = await consumeWechatFlow(runtime, state, "app-login");
  if (st === null) {
    redirect({ error: "BAD_STATE" });
    return;
  }
  const ip = clientIp(req, runtime);
  const id = await exchangeWechatLoginCode(wl.appid, wl.appSecret, code);
  if (id === null) {
    redirect({ error: "OAUTH_FAILED" });
    return;
  }
  // 扫码路径用网站应用 openid（wxweb）
  let user = id.unionid !== null ? await runtime.store.getUserByWechatUnionid(id.unionid) : null;
  if (user === null) user = await runtime.store.getUserByWxwebOpenid(id.openid);
  if (user !== null) {
    if (user.wxwebOpenid === null) await runtime.store.bindWechat(user.id, id.openid, id.unionid, id.nickname, id.avatar);
    if (user.accountStatus !== "active") {
      redirect({ error: "FORBIDDEN" });
      return;
    }
    await runtime.store.touchLastLogin(user.id);
    await runtime.store.recordAudit(user.id, "wechat.app.login.ok", {}, ip);
    const handoff = randomToken(24);
    await setWechatFlow(runtime, handoff, "handoff", {}, user.id, ip, 60 * 1000);
    redirect({ handoff });
    return;
  }
  const pendingToken = randomToken(24);
  await setWechatFlow(runtime, pendingToken, "pending", { openid: id.openid, unionid: id.unionid, nickname: id.nickname, avatar: id.avatar, app: false }, null, ip, WECHAT_STATE_TTL_MS);
  redirect({ needConfirm: "1", pending: pendingToken });
}

/** 扫码路径第 3 步：App 用 handoff 一次性码换 JSON 会话。 */
async function handleAppWechatHandoff(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const body = await readJsonBody(req);
  const handoff = typeof body?.handoff === "string" ? body.handoff : "";
  if (handoff === "") {
    writeError(res, 400, "BAD_REQUEST", "missing handoff");
    return;
  }
  const h = await consumeWechatFlow(runtime, handoff, "handoff");
  if (h === null || h.userId === null) {
    writeError(res, 400, "BAD_STATE", "invalid or expired handoff");
    return;
  }
  const tokens = await runtime.auth.issueSession(h.userId);
  if (tokens === null) {
    writeError(res, 403, "FORBIDDEN", "account not active");
    return;
  }
  const user = await runtime.store.getUserById(h.userId);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: user === null ? { id: h.userId, name: "" } : accountUserView(user) }));
}

/** SDK 绑定：已登录 + 移动应用 code → 越权检测 → 绑定 wxapp_openid。 */
async function handleAppWechatBind(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const cfg = runtime.config.wechatAppLogin;
  if (cfg === undefined) {
    wechatAppLoginError(res);
    return;
  }
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  const code = typeof body?.code === "string" ? body.code : "";
  if (code === "") {
    writeError(res, 400, "BAD_REQUEST", "missing code");
    return;
  }
  const id = await exchangeWechatLoginCode(cfg.appid, cfg.appSecret, code);
  if (id === null) {
    writeError(res, 400, "OAUTH_FAILED", "failed to exchange code for openid");
    return;
  }
  const holder = (id.unionid !== null ? await runtime.store.getUserByWechatUnionid(id.unionid) : null) ?? await runtime.store.getUserByWxappOpenid(id.openid);
  if (holder !== null && holder.id !== auth.userId) {
    writeError(res, 409, "WECHAT_ALREADY_BOUND", "this wechat is already bound to another account");
    return;
  }
  await runtime.store.bindWechatApp(auth.userId, id.openid, id.unionid, id.nickname, id.avatar);
  await runtime.store.recordAudit(auth.userId, "wechat.app.bind.ok", {}, clientIp(req, runtime));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

/** 扫码绑定第 0 步：已登录用户换取短时 bind token（浏览器不带会话，用它交接身份）。 */
async function handleAppWechatBindInit(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const bindToken = randomToken(24);
  await setWechatFlow(runtime, bindToken, "bind_token", {}, auth.userId, null, WECHAT_STATE_TTL_MS);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ bindToken }));
}

/** 扫码绑定第 1 步：校验 bind token → 302 qrconnect（网站应用），回调 bind/callback。 */
async function handleAppWechatBindAuthorize(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const wl = wechatLoginConfig(runtime);
  if (wl === null) {
    wechatLoginError(res);
    return;
  }
  const url = new URL(req.url ?? "/", "http://rdsh.local");
  const bindToken = url.searchParams.get("bindToken");
  if (bindToken === null) {
    writeError(res, 400, "BAD_STATE", "invalid or expired bind token");
    return;
  }
  const bt = await consumeWechatFlow(runtime, bindToken, "bind_token");
  if (bt === null) {
    writeError(res, 400, "BAD_STATE", "invalid or expired bind token");
    return;
  }
  const state = randomToken(24);
  await setWechatFlow(runtime, state, "app-bind", {}, bt.userId, clientIp(req, runtime), WECHAT_STATE_TTL_MS);
  const cb = new URL(wl.redirectUri);
  cb.pathname = "/api/app/wechat/bind/callback";
  cb.search = "";
  cb.hash = "";
  res.writeHead(302, { location: wechatLoginUrl(wl.appid, cb.toString(), state) });
  res.end();
}

/** 扫码绑定第 2 步：微信回调 → 越权检测 → 绑定 wxweb_openid → 302 回 App。 */
async function handleAppWechatBindCallback(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const wl = wechatLoginConfig(runtime);
  const redirect = (params: Record<string, string>): void => {
    const target = appRedirect(runtime, params);
    if (target === null) {
      writeError(res, 503, "APP_REDIRECT_DISABLED", "no app scheme configured (hub.json appSchemes)");
      return;
    }
    res.writeHead(302, { location: target });
    res.end();
  };
  if (wl === null) {
    wechatLoginError(res);
    return;
  }
  const url = new URL(req.url ?? "/", "http://rdsh.local");
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (typeof code !== "string" || code === "" || typeof state !== "string" || state === "") {
    redirect({ error: "BAD_REQUEST" });
    return;
  }
  const st = await consumeWechatFlow(runtime, state, "app-bind");
  if (st === null) {
    redirect({ error: "BAD_STATE" });
    return;
  }
  const userId = st.userId;
  if (userId === null || !Number.isInteger(userId) || userId <= 0) {
    redirect({ error: "BAD_STATE" });
    return;
  }
  const id = await exchangeWechatLoginCode(wl.appid, wl.appSecret, code);
  if (id === null) {
    redirect({ error: "OAUTH_FAILED" });
    return;
  }
  const holder = (id.unionid !== null ? await runtime.store.getUserByWechatUnionid(id.unionid) : null) ?? await runtime.store.getUserByWxwebOpenid(id.openid);
  if (holder !== null && holder.id !== userId) {
    redirect({ error: "WECHAT_ALREADY_BOUND" });
    return;
  }
  await runtime.store.bindWechat(userId, id.openid, id.unionid, id.nickname, id.avatar);
  await runtime.store.recordAudit(userId, "wechat.app.bind.ok", {}, clientIp(req, runtime));
  redirect({ ok: "1" });
}

async function handleLogin(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const ip = clientIp(req, runtime);
  let limiter = loginLimiters.get(ip);
  if (limiter === undefined) {
    limiter = createLoginLimiter();
    loginLimiters.set(ip, limiter);
  }
  const lockedMs = limiter.allow(ip);
  if (lockedMs > 0) {
    writeError(res, 429, "RATE_LIMITED", "too many attempts", lockedMs);
    return;
  }
  const body = await readJsonBody(req);
  const identifier = typeof body?.identifier === "string" ? body.identifier.trim() : typeof body?.name === "string" ? body.name.trim() : "";
  if (body === null || identifier.length === 0 || typeof body.password !== "string") {
    writeError(res, 400, "BAD_REQUEST", "invalid body");
    return;
  }
  const loginName = (await resolveLoginName(runtime.store, identifier)) ?? identifier;
  const result = await runtime.auth.login(loginName, body.password);
  switch (result.kind) {
    case "locked":
      limiter.clear(ip);
      await runtime.store.recordAudit(null, "login.locked", { name: identifier }, ip);
      writeError(res, 423, "ACCOUNT_LOCKED", "account locked due to too many failures", result.lockedUntil - Date.now());
      return;
    case "bad-credentials": {
      const locked = limiter.fail(ip);
      await runtime.store.recordAudit(null, "login.failed", { name: identifier }, ip);
      if (locked > 0) {
        writeError(res, 429, "RATE_LIMITED", "too many attempts", locked);
        return;
      }
      writeError(res, 401, "BAD_CREDENTIALS", "invalid username or password");
      return;
    }
    case "requires-totp": {
      // 可信设备（30 天免 TOTP cookie）：签名含 ver（改密即失效），同账号才放行
      const cookies = parseCookies(req.headers.cookie);
      const trusted = cookies[TRUSTED_COOKIE];
      if (typeof trusted === "string" && trusted.length > 0) {
        const uid = runtime.auth.verifyTrustedDevice(trusted);
        const user = await runtime.store.getUserByName(loginName);
        if (uid !== null && user !== null && uid === user.id) {
          limiter.clear(ip);
          const tokens = await runtime.auth.issueTokens(user, true); // 可信设备 = 已验证过 2FA
          await runtime.store.touchLastLogin(user.id); // feature 16
          await runtime.store.recordAudit(user.id, "login.ok", { name: user.name, trustedDevice: true }, ip);
          const domain = cookieDomain(req, runtime);
          res.writeHead(200, {
            "content-type": "application/json",
            "set-cookie": [sessionCookie(tokens.accessToken, domain), refreshCookie(tokens.refreshToken, domain), trustedDeviceCookie(runtime.auth.signTrustedDevice(user.id))],
          });
          res.end(
            JSON.stringify({
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken,
              mustChangePassword: user.mustChange === 1,
              user: accountUserView(user),
            }),
          );
          return;
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ requiresTotp: true, pendingToken: result.pendingToken, name: result.name }));
      return;
    }
    case "ok": {
      limiter.clear(ip);
      const user = await runtime.store.getUserByName(loginName);
      await runtime.store.recordAudit(user?.id ?? null, "login.ok", {}, ip);
      const domain = cookieDomain(req, runtime);
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": [sessionCookie(result.tokens.accessToken, domain), refreshCookie(result.tokens.refreshToken, domain)],
      });
      res.end(
        JSON.stringify({
          accessToken: result.tokens.accessToken,
          refreshToken: result.tokens.refreshToken,
          mustChangePassword: result.mustChangePassword,
          user: user === null ? { id: undefined, name: undefined } : accountUserView(user),
        }),
      );
      return;
    }
  }
}

/** register：双通道注册（email/+86 phone）→ 建 pending 用户 → 发验证码。 */
async function handleAccountRegister(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  if (runtime.config.registration !== "open") {
    writeError(res, 404, "REGISTRATION_DISABLED", "registration is disabled");
    return;
  }
  const ip = clientIp(req, runtime);
  const now = Date.now();
  const hit = accountRegisterRate.get(ip);
  if (hit !== undefined && now - hit.windowStart < REGISTER_RATE_LIMIT.windowMs) {
    if (hit.count >= REGISTER_RATE_LIMIT.max) {
      writeError(res, 429, "RATE_LIMITED", "too many register requests");
      return;
    }
    hit.count += 1;
  } else {
    accountRegisterRate.set(ip, { count: 1, windowStart: now });
  }
  // 全局总量闸（资源保护，MVP/试用服务器）：总量硬顶 + 每日滚动 24h 上限
  if (runtime.config.registrationMaxUsers !== undefined && await runtime.store.countUsers() >= runtime.config.registrationMaxUsers) {
    writeError(res, 429, "REGISTRATION_LIMIT_REACHED", "registration capacity reached");
    return;
  }
  if (runtime.config.registrationDailyLimit !== undefined && await runtime.store.countUsersCreatedSince(now - 24 * 3600 * 1000) >= runtime.config.registrationDailyLimit) {
    writeError(res, 429, "REGISTRATION_DAILY_LIMIT", "daily registration limit reached");
    return;
  }
  const body = await readJsonBody(req);
  if (!(await verifyCaptchaBody(runtime, body, { route: "auth.register", ip, userAgent: userAgentOf(req) }))) {
    writeError(res, 400, "BAD_CAPTCHA", "captcha failed");
    return;
  }
  const channel = body?.channel;
  const password = typeof body?.password === "string" ? body.password : "";
  const rawId = typeof body?.identifier === "string" ? body.identifier : "";
  if (password.length < 8) {
    writeError(res, 400, "BAD_REQUEST", "password must be >= 8 chars");
    return;
  }
  let identifier: string | null;
  if (channel === "email") identifier = normalizeEmailStr(rawId);
  else if (channel === "phone") identifier = normalizeCnPhone(rawId);
  else {
    writeError(res, 400, "BAD_REQUEST", "channel must be email|phone");
    return;
  }
  if (identifier === null) {
    writeError(res, 400, "BAD_REQUEST", channel === "email" ? "invalid email" : "invalid phone (+86, 11 digits)");
    return;
  }

  const existing = await runtime.store.getUserByName(identifier) ?? (channel === "email" ? await runtime.store.getUserByEmail(identifier) : await runtime.store.getUserByPhone(identifier));
  if (existing !== null && existing.accountStatus === "active") {
    writeError(res, 409, "ALREADY_EXISTS", "identifier already registered");
    return;
  }
  let user = existing;
  if (user === null) {
    user = await runtime.store.createUser(identifier, await hashPassword(password));
    await runtime.store.setAccountStatus(user.id, "pending");
    if (channel === "email") await runtime.store.setEmail(user.id, identifier);
    else await runtime.store.setPhone(user.id, identifier);
    await runtime.store.setDisplayName(user.id, defaultDisplayName(user.id, bodyLang(body)));
  }

  const r =
    channel === "email"
      ? await sendEmailCode(runtime, { purpose: "verify", email: identifier, userId: user.id, ip, lang: bodyLang(body) })
      : await sendSmsCode(runtime, { purpose: "verify", phone: identifier, userId: user.id, ip });
  if (r === "disabled") writeError(res, 400, channel === "email" ? "EMAIL_DISABLED" : "SMS_DISABLED", "verification service not configured");
  else if (r === "limited" || r === "resend") writeError(res, 429, "RATE_LIMITED", r === "resend" ? "resend too soon" : "too many requests");
  else if (r === "error") writeError(res, 500, "SEND_FAILED", "failed to send code");
  else {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  }
}

/** register/resend：重发验证码（未认证 + 限流）。 */
async function handleAccountResend(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  if (runtime.config.registration !== "open") {
    writeError(res, 404, "REGISTRATION_DISABLED", "registration is disabled");
    return;
  }
  const ip = clientIp(req, runtime);
  const body = await readJsonBody(req);
  if (!(await verifyCaptchaBody(runtime, body, { route: "auth.register.resend", ip, userAgent: userAgentOf(req) }))) {
    writeError(res, 400, "BAD_CAPTCHA", "captcha failed");
    return;
  }
  const channel = body?.channel;
  const rawId = typeof body?.identifier === "string" ? body.identifier : "";
  let identifier: string | null;
  if (channel === "email") identifier = normalizeEmailStr(rawId);
  else if (channel === "phone") identifier = normalizeCnPhone(rawId);
  else {
    writeError(res, 400, "BAD_REQUEST", "channel must be email|phone");
    return;
  }
  if (identifier === null) {
    writeError(res, 400, "BAD_REQUEST", "invalid identifier");
    return;
  }
  const user = await runtime.store.getUserByName(identifier) ?? (channel === "email" ? await runtime.store.getUserByEmail(identifier) : await runtime.store.getUserByPhone(identifier));
  if (user === null || user.accountStatus === "active") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true })); // 统一响应（防枚举）
    return;
  }
  const r =
    channel === "email"
      ? await sendEmailCode(runtime, { purpose: "verify", email: identifier, userId: user.id, ip, lang: bodyLang(body) })
      : await sendSmsCode(runtime, { purpose: "verify", phone: identifier, userId: user.id, ip });
  if (r === "disabled") writeError(res, 400, channel === "email" ? "EMAIL_DISABLED" : "SMS_DISABLED", "verification service not configured");
  else if (r === "limited" || r === "resend") writeError(res, 429, "RATE_LIMITED", r === "resend" ? "resend too soon" : "too many requests");
  else {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  }
}

/** verify：验证码激活 → active + trial + 自动登录。 */
async function handleAccountVerify(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const body = await readJsonBody(req);
  const channel = body?.channel;
  const rawId = typeof body?.identifier === "string" ? body.identifier : "";
  const code = typeof body?.code === "string" ? body.code : "";
  let identifier: string | null;
  if (channel === "email") identifier = normalizeEmailStr(rawId);
  else if (channel === "phone") identifier = normalizeCnPhone(rawId);
  else {
    writeError(res, 400, "BAD_REQUEST", "channel must be email|phone");
    return;
  }
  if (identifier === null) {
    writeError(res, 400, "BAD_REQUEST", "invalid identifier");
    return;
  }
  const user = await runtime.store.getUserByName(identifier) ?? (channel === "email" ? await runtime.store.getUserByEmail(identifier) : await runtime.store.getUserByPhone(identifier));
  if (user === null) {
    writeError(res, 400, "BAD_CODE", "invalid or expired code"); // 防枚举
    return;
  }
  const ok = channel === "email" ? await verifyEmailCode(runtime.store, identifier, "verify", code) : await verifySmsCode(runtime.store, identifier, "verify", code);
  if (!ok) {
    writeError(res, 400, "BAD_CODE", "invalid or expired code");
    return;
  }
  if (user.accountStatus === "pending") {
    await runtime.store.setAccountStatus(user.id, "active");
    if (channel === "email") await runtime.store.setEmailVerified(user.id);
    else await runtime.store.setPhoneVerified(user.id);
    const trialDays = runtime.config.billing?.trialDays ?? BILLING_DEFAULTS.trialDays;
    const now = Date.now();
    await runtime.store.startTrial(user.id, now, now + trialDays * 24 * 3600 * 1000);
    await runtime.store.recordAudit(user.id, "register.verified", { channel }, clientIp(req, runtime));
  }
  const tokens = await runtime.auth.issueSession(user.id);
  if (tokens === null) {
    writeError(res, 403, "FORBIDDEN", "account not active");
    return;
  }
  const domain = cookieDomain(req, runtime);
  res.writeHead(200, { "content-type": "application/json", "set-cookie": [sessionCookie(tokens.accessToken, domain), refreshCookie(tokens.refreshToken, domain)] });
  res.end(JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: accountUserView(user) }));
}

async function handleRefresh(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const body = await readJsonBody(req);
  const cookies = parseCookies(req.headers.cookie);
  // 优先从 HttpOnly 续期 cookie 取令牌；body 作兼容回退（旧 portal 仍以 body 传）。
  const token = cookies[REFRESH_COOKIE] ?? (body !== null && typeof body.refreshToken === "string" ? body.refreshToken : null);
  if (token === null) {
    // 无令牌 = 未登录：门户 401 → 静默续期 → 这里 401 → 判 invalid → 跳登录。
    // （若返回 400，门户会把 !ok 当作 transient「网络错误」，而不是跳登录。）
    writeError(res, 401, "MISSING_REFRESH", "missing refresh token");
    return;
  }
  const outcome = await runtime.auth.refresh(token);
  runtime.metrics.inc(`refresh.${outcome.kind}`); // refresh.ok / refresh.grace / refresh.invalid
  const meta = { ip: clientIp(req, runtime), userAgent: userAgentOf(req), clientId: clientIdOf(req) };
  if (outcome.kind === "invalid") {
    const suspected = outcome.reason === "grace-expired";
    if (suspected) runtime.metrics.inc("refresh.suspectedReuse");
    logRefresh(meta, { outcome: "invalid", reason: outcome.reason, userId: outcome.userId, token, suspectedReuse: suspected });
    writeError(res, 401, "INVALID_REFRESH", "refresh token invalid or revoked");
    return;
  }
  if (outcome.kind === "grace") {
    logRefresh(meta, { outcome: "grace", userId: outcome.userId, token });
  }
  const domain = cookieDomain(req, runtime);
  res.writeHead(200, {
    "content-type": "application/json",
    "set-cookie": [sessionCookie(outcome.tokens.accessToken, domain), refreshCookie(outcome.tokens.refreshToken, domain)],
  });
  res.end(JSON.stringify(outcome.tokens));
}

async function handleLogout(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const body = await readJsonBody(req);
  const cookies = parseCookies(req.headers.cookie);
  // 优先从 HttpOnly 续期 cookie 取令牌吊销；body 作兼容回退。
  const token = cookies[REFRESH_COOKIE] ?? (body !== null && typeof body.refreshToken === "string" ? body.refreshToken : null);
  if (token !== null) await runtime.auth.logout(token);
  // 清除访问令牌 cookie + 续期 cookie（httpOnly，客户端无法自行删除）+ host 转发 cookie：
  // 否则登出后 access JWT（1h）仍可认证 /api/*，根路径仍会直接转发进 host。
  const domain = cookieDomain(req, runtime);
  res.writeHead(204, {
    "set-cookie": [clearSessionCookie(domain), clearRefreshCookie(domain), clearHostCookie(domain)],
  });
  res.end();
}

async function handlePassword(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  if (
    body === null ||
    typeof body.currentPassword !== "string" ||
    typeof body.newPassword !== "string" ||
    body.newPassword.length < 8
  ) {
    writeError(res, 400, "BAD_REQUEST", "invalid body (newPassword must be >= 8 chars)");
    return;
  }
  const ok = await runtime.auth.changePassword(auth.userId, body.currentPassword, body.newPassword);
  if (!ok) {
    writeError(res, 400, "BAD_CREDENTIALS", "current password incorrect");
    return;
  }
  // 改密已吊销全部会话（ver+1 + revokeAllRefresh）；这里顺手清掉会话/续期 cookie，避免死 cookie 残留。
  const domain = cookieDomain(req, runtime);
  res.writeHead(200, {
    "content-type": "application/json",
    "set-cookie": [clearSessionCookie(domain), clearRefreshCookie(domain)],
  });
  res.end(JSON.stringify({ ok: true, message: "password updated; all sessions revoked" }));
}

/** 管理面 host 视图：剔除仅供内部匹配的 `deviceId`（不对外暴露）。 */
function adminHostView(h: HostRow, runtime: HubRuntime, nodes?: Map<string, { name: string; advertiseUrl: string }>): Record<string, unknown> {
  const { deviceId: _deviceId, ...rest } = h;
  const node = h.nodeId !== null ? nodes?.get(h.nodeId) : undefined;
  return { ...rest, online: isHostOnline(h, runtime), nodeName: node?.name ?? null, nodeAdvertiseUrl: node?.advertiseUrl ?? null };
}

/** 74/R16: the node advertise URL must be under the host-cookie root domain (pass when the root is unconfigured). */
export function nodeAdvertiseUrlError(advertiseUrl: string, runtime: HubRuntime): string | null {
  const root = runtime.config.hostCookieDomain;
  if (root === undefined || root === "") return null;
  const base = root.startsWith(".") ? root.slice(1) : root;
  const host = hostOf(advertiseUrl);
  if (host === "" || (host !== base && !host.endsWith(`.${base}`))) return `advertiseUrl must be under cookie domain ${root}`;
  return null;
}

/** 主机在线：节点路由用内存 presence（N2 心跳/N4）；hub 路由（无节点）用 TunnelRegistry。 */
function isHostOnline(h: HostRow, runtime: HubRuntime): boolean {
  return h.nodeId !== null ? runtime.presence.isOnline(h.id) : runtime.tunnels.isOnline(h.id);
}

/** 主机自报的启动状态：starting = 网关已起、dsh 未就绪；ready = 可服务。 */
export type HostStatus = "starting" | "ready";
const HOST_STATUSES = new Set<string>(["starting", "ready"]);

/** 状态超过这个时间未刷新就丢弃：避免网关异常退出后永远显示「启动中」。 */
const HOST_STATUS_TTL_MS = 5 * 60 * 1000;

export function hostStatusOf(host: { status: string | null; statusAt: number | null }): HostStatus | null {
  if (host.status === null || host.statusAt === null) return null;
  if (!HOST_STATUSES.has(host.status)) return null;
  if (Date.now() - host.statusAt > HOST_STATUS_TTL_MS) return null;
  return host.status as HostStatus;
}

async function handleListHosts(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const hosts = await runtime.store.listHostsForUser(auth.userId);
  const out = await Promise.all(hosts.map(async (h) => {
    const node = h.nodeId !== null && h.nodeId !== undefined ? await runtime.store.getNodeById(h.nodeId) : null;
    return {
      id: h.id,
      name: h.name,
      // 节点路由用 N4 上报的 online；hub 路由（无节点）用 TunnelRegistry
      online: isHostOnline(h, runtime),
      status: hostStatusOf(h),
      createdAt: h.createdAt,
      role: h.ownerId === auth.userId ? "owner" : "member",
      e2eePublicKey: h.e2eePublicKey,
      // 63-bind-agent-box：设备类型与自报版本（未上报均为 null）
      deviceKind: h.deviceKind,
      versions: h.versionsJson != null ? safeJson(h.versionsJson) : null,
      // R9：客户端据此直连节点（凭据不变）；hub 内置 relay（node=null）配置了 defaultRelayUrl 时返回该 URL
      nodeUrl: node !== null ? node.advertiseUrl : (runtime.config.defaultRelayUrl ?? null),
    };
  }));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ hosts: out }));
}

// ---- 用量统计（11-usage-analytics）----

/** gateway（`rdsh host`）以 host token 上报一天的中转/直连字节（归到 host owner；语音字段留 0，由 App 另报）。 */
async function handleHostReportUsage(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const body = await readJsonBody(req);
  if (body === null || typeof body.token !== "string" || body.token.length < 16) {
    writeError(res, 400, "BAD_REQUEST", "invalid body (token required)");
    return;
  }
  const host = await runtime.store.findHostByTokenHash(sha256(body.token));
  if (host === null) {
    writeError(res, 401, "UNAUTHORIZED", "host token not found");
    return;
  }
  const day = parseUsageDay(body);
  if (day === null) {
    writeError(res, 400, "BAD_REQUEST", "invalid usage report");
    return;
  }
  const instanceId = typeof body.instanceId === "string" ? body.instanceId : "";
  await runtime.usage.reportHostUsage(host.ownerId, host.id, instanceId, day);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

async function handleCreditsBalance(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const balances = await runtime.store.getCreditBalances(auth.userId);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    purchased: balances.purchased,
    bonusCarried: balances.bonusCarried,
    bonusCurrent: balances.bonusCurrent,
    total: balances.total,
  }));
}

/** 31-relay-billing：中转消耗查询（累计 + 按日序列，微单位）。 */
async function handleCreditsUsage(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const url = new URL(req.url ?? "/", "http://rdsh.local");
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (typeof from !== "string" || typeof to !== "string" || !isDateString(from) || !isDateString(to) || from > to) {
    writeError(res, 400, "BAD_REQUEST", "invalid from/to (YYYY-MM-DD)");
    return;
  }
  if (Date.parse(to) - Date.parse(from) > 366 * 86400_000) {
    writeError(res, 400, "BAD_REQUEST", "range too large (max 366 days)");
    return;
  }
  const c = await runtime.store.listRelayConsumption(auth.userId, from, to);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ totalMicro: c.totalMicro, days: c.days.map((d) => ({ date: d.date, micro: d.micro })) }));
}

/** 每日总点数消耗（relay + LLM + voice 三表按天聚合，微单位）。 */
async function handleCreditsDailySpend(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const url = new URL(req.url ?? "/", "http://rdsh.local");
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (typeof from !== "string" || typeof to !== "string" || !isDateString(from) || !isDateString(to) || from > to) {
    writeError(res, 400, "BAD_REQUEST", "invalid from/to (YYYY-MM-DD)");
    return;
  }
  if (Date.parse(to) - Date.parse(from) > 366 * 86400_000) {
    writeError(res, 400, "BAD_REQUEST", "range too large (max 366 days)");
    return;
  }
  const c = await runtime.store.listDailySpend(auth.userId, from, to);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ totalMicro: c.totalMicro, days: c.days }));
}

/** 点数充值档位（公开，与 `/api/billing/plans` 同理 —— 档位与价格属公开营销信息）。 */
function handleCreditsTiers(_req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ tiers: runtime.config.billing?.credits ?? [] }));
}

/** 34-payment-order-check：主动查单 + 幂等补发（App「已完成支付」按钮的后端）。
 *
 * 已支付 ⇒ `{status:"paid"}`；未支付 ⇒ `{status:"pending"}`；closed/refunded 原样返回；
 * 不存在/非本人 ⇒ 404（不泄露他人订单是否存在）。补发复用 webhook 的 deliverUnicpayPaidOrder（同幂等键）。
 */
async function handleBillingOrderCheck(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  if (body === null) {
    writeError(res, 400, "BAD_REQUEST", "invalid JSON");
    return;
  }
  const appOrderId = typeof body.appOrderId === "string" ? body.appOrderId : "";
  if (appOrderId === "") {
    writeError(res, 400, "BAD_REQUEST", "appOrderId required");
    return;
  }
  const ip = clientIp(req, runtime);
  const order = await runtime.store.getOrder(appOrderId);
  if (order === null || order.userId !== auth.userId) {
    writeError(res, 404, "NOT_FOUND", "order not found");
    return;
  }
  await runtime.store.recordAudit(auth.userId, "billing.order_check", { appOrderId, status: order.status }, ip);

  if (order.status === "paid") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "paid", delivered: true }));
    return;
  }
  if (order.status !== "created") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: order.status, delivered: false }));
    return;
  }

  // 未支付订单：主动向平台查单（需要发起时落库的 ticket；旧订单无 ticket 则不可查）。
  if (order.ticket === null) {
    writeError(res, 502, "UPSTREAM_ERROR", "order has no ticket (created before the check feature)");
    return;
  }
  const client = getUnicpayClient(runtime);
  if (client === null) {
    writeError(res, 404, "NOT_CONFIGURED", "unicpay not configured");
    return;
  }
  const platform = await client.getOrder(order.ticket);
  if (platform.status !== 200 || typeof platform.data !== "object" || platform.data === null) {
    writeUnicpayUpstreamError(res, platform.status, platform.data, "UPSTREAM_ERROR");
    return;
  }
  const po = platform.data as Record<string, unknown>;
  if (po.status !== "paid") {
    // 如实透传平台终态（created/paying/pending/closed/expired…），不谎报 pending。
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: po.status, delivered: false }));
    return;
  }

  // 平台已支付：幂等补发（与 webhook 同一段、同一幂等键 unicpay:<paymentId>）。
  // 平台查单 amount 与 webhook body.amount 同为「分」（最小单位整数），直接与 order.amountCny*100 比对。
  const amountMinor = typeof po.amount === "number" ? po.amount : null;
  const channel = typeof po.channel === "string" ? po.channel : "";
  const result = await deliverUnicpayPaidOrder(runtime, order, order.paymentId ?? "", amountMinor, "", channel, ip, JSON.stringify(po));
  if (!result.ok && result.reason === "amount_mismatch") {
    writeError(res, 502, "AMOUNT_MISMATCH", "platform amount does not match the order");
    return;
  }
  if (!result.ok) {
    // not_created：并发 webhook 已入账（或订单刚被改状态）—— 重读以拿到最新状态。
    const fresh = await runtime.store.getOrder(appOrderId);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: fresh?.status ?? order.status, delivered: fresh?.status === "paid" }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ status: "paid", delivered: true }));
}

/** 点数充值下单（unicpay consumable）：选档 → 下单 → 返回支付参数。 */
async function handleCreditsRecharge(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const client = getUnicpayClient(runtime);
  if (client === null) {
    writeError(res, 404, "NOT_CONFIGURED", "unicpay not configured");
    return;
  }
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  if (body === null) {
    writeError(res, 400, "BAD_REQUEST", "invalid JSON");
    return;
  }
  const goodsId = typeof body.goodsId === "string" ? body.goodsId : "";
  const product = creditProductById(creditProductsOf(runtime), goodsId);
  if (product === undefined) {
    writeError(res, 400, "BAD_REQUEST", "unknown goodsId");
    return;
  }
  const sceneRaw = typeof body.scene === "string" ? body.scene : "native";
  if (sceneRaw !== "app" && sceneRaw !== "native" && sceneRaw !== "miniapp" && sceneRaw !== "alipay") {
    writeError(res, 400, "BAD_REQUEST", "unknown scene");
    return;
  }
  const scene = sceneRaw as "app" | "native" | "miniapp" | "alipay";
  const appOrderId = randomUUID().replaceAll("-", "");
  await runtime.store.createOrder(appOrderId, auth.userId, product.id, product.priceCny);

  const initiated = await client.initiate({
    scene,
    appOrderId,
    goodsId: product.id,
    orderType: "payment",
    userId: String(auth.userId),
  });
  if (initiated.status !== 200) {
    writeUnicpayUpstreamError(res, initiated.status, initiated.data, "UPSTREAM_ERROR");
    return;
  }
  const initiatedData = initiated.data as Record<string, unknown>;
  const ticketRaw = initiatedData.ticket;
  const ticket = typeof ticketRaw === "string" ? ticketRaw : "";
  if (ticket === "") {
    writeError(res, 502, "UPSTREAM_ERROR", "unicpay initiate returned no ticket");
    return;
  }
  // 34-payment-order-check：落库查单凭据（ticket 查单、paymentId 作补发幂等键，与 webhook 一致）。
  // paymentId 必须与 webhook 严格同源（平台 paymentId）；缺失时不落库、直接报错，绝不回落 appOrderId（否则幂等键分叉）。
  const paymentIdRaw = initiatedData.paymentId;
  if (typeof paymentIdRaw !== "string" || paymentIdRaw === "") {
    writeError(res, 502, "UPSTREAM_ERROR", "unicpay initiate returned no paymentId");
    return;
  }
  await runtime.store.setOrderUnicpayRefs(appOrderId, ticket, paymentIdRaw);
  const prepaid = await client.prepay(ticket);
  if (prepaid.status !== 200) {
    writeUnicpayUpstreamError(res, prepaid.status, prepaid.data, "UPSTREAM_ERROR");
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ appOrderId, payParams: prepaid.data }));
}

async function handleReportUsage(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  const day = parseUsageDay(body);
  if (day === null) {
    writeError(res, 400, "BAD_REQUEST", "invalid usage report");
    return;
  }
  await runtime.store.upsertUsageDaily(auth.userId, day);
  // 31-relay-billing：响应顺带返回总余额（微单位，与 GET /api/credits/balance 的 total 一致）。
  const balances = await runtime.store.getCreditBalances(auth.userId);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, creditsBalance: balances.total }));
}

async function handleGetUsage(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const url = new URL(req.url ?? "/", "http://rdsh.local");
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (typeof from !== "string" || typeof to !== "string" || !isDateString(from) || !isDateString(to) || from > to) {
    writeError(res, 400, "BAD_REQUEST", "invalid from/to (YYYY-MM-DD)");
    return;
  }
  if (Date.parse(to) - Date.parse(from) > 366 * 86400_000) {
    writeError(res, 400, "BAD_REQUEST", "range too large (max 366 days)");
    return;
  }
  const days = await runtime.store.listUsageDaily(auth.userId, from, to);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ days: days.map(usageDayView) }));
}

async function handleGetHostUsage(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const url = new URL(req.url ?? "/", "http://rdsh.local");
  const hostId = url.searchParams.get("hostId");
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  if (typeof hostId !== "string" || hostId.length === 0 || typeof from !== "string" || typeof to !== "string" || !isDateString(from) || !isDateString(to) || from > to) {
    writeError(res, 400, "BAD_REQUEST", "invalid hostId/from/to");
    return;
  }
  if (Date.parse(to) - Date.parse(from) > 366 * 86400_000) {
    writeError(res, 400, "BAD_REQUEST", "range too large (max 366 days)");
    return;
  }
  const host = await runtime.store.getHostById(hostId);
  if (host === null) {
    writeError(res, 404, "NOT_FOUND", "host not found");
    return;
  }
  const isMember = host.ownerId === auth.userId || await runtime.store.getShare(hostId, auth.userId) !== null;
  if (!isMember) {
    writeError(res, 403, "FORBIDDEN", "not a member of this host");
    return;
  }
  const days = await runtime.store.listUsageDailyByHost(hostId, from, to);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ days: days.map(usageDayView) }));
}

async function handleRelayUsageReport(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  // 鉴权：每节点 token（Bearer，30 协议 B）。共享 reportToken 已移除（31-relay-billing 收敛为单一 per-node token）。
  if ((await authenticateNode(req, runtime)) === null) {
    writeError(res, 401, "UNAUTHORIZED", "invalid node token");
    return;
  }
  const body = await readJsonBody(req);
  const rows = parseRelayUsageRows(body);
  if (rows === null) {
    writeError(res, 400, "BAD_REQUEST", "invalid relay usage report");
    return;
  }
  const bytesPerCredit = runtime.config.billing?.relay?.bytesPerCredit ?? RELAY_BYTES_PER_CREDIT;
  const overdraftFloor = runtime.config.billing?.relay?.overdraftFloor ?? RELAY_OVERDRAFT_FLOOR_POINTS;
  const policy = relayFreePolicy(runtime.config.billing);
  const freeCache = new Map<number, boolean>();
  for (const r of rows) {
    // 31-relay-billing：先扣减（按累计值增量、幂等），再写展示计量；两条链路并行互不影响。
    // 免计费（试用/专属）用户跳过扣点，但用量照常统计；水位仍推进避免追溯扣费。
    let free = freeCache.get(r.userId);
    if (free === undefined) {
      const user = await runtime.store.getUserById(r.userId);
      free = user !== null && isRelayFreeUser(user, policy);
      freeCache.set(r.userId, free);
    }
    await runtime.store.chargeRelayBytes(r.userId, r.hostId, r.instanceId, r.date, r.relayBytesUp, r.relayBytesDown, bytesPerCredit, free, overdraftFloor);
    await runtime.store.upsertUsageDaily(
      r.userId,
      { date: r.date, relaySeconds: r.relaySeconds, relayBytesUp: r.relayBytesUp, relayBytesDown: r.relayBytesDown, directBytesUp: 0, directBytesDown: 0, cloudAsrSeconds: 0, localAsrSeconds: 0, cloudTtsChars: 0, localTtsChars: 0, sessions: r.sessions },
      { hostId: r.hostId, instanceId: r.instanceId, source: "relay" },
    );
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, applied: rows.length }));
}

function parseRelayUsageRows(body: Record<string, unknown> | null): Array<{ date: string; userId: number; hostId: string; relayBytesUp: number; relayBytesDown: number; relaySeconds: number; sessions: number; instanceId: string }> | null {
  if (body === null) return null;
  const instanceId = typeof body.instanceId === "string" ? body.instanceId : "";
  const rows = body.rows;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 10000) return null;
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 && Math.floor(v) === v ? v : null);
  const out: Array<{ date: string; userId: number; hostId: string; relayBytesUp: number; relayBytesDown: number; relaySeconds: number; sessions: number; instanceId: string }> = [];
  for (const raw of rows) {
    if (typeof raw !== "object" || raw === null) return null;
    const row = raw as Record<string, unknown>;
    const date = row.date;
    const userId = row.userId;
    const hostId = row.hostId;
    const relayBytesUp = num(row.relayBytesUp);
    const relayBytesDown = num(row.relayBytesDown);
    const relaySeconds = num(row.relaySeconds);
    const sessions = num(row.sessions);
    if (typeof date !== "string" || !isDateString(date) || typeof userId !== "number" || !Number.isInteger(userId) || userId <= 0 || typeof hostId !== "string" || hostId.length === 0 || relayBytesUp === null || relayBytesDown === null || relaySeconds === null || sessions === null) {
      return null;
    }
    out.push({ date, userId, hostId, relayBytesUp, relayBytesDown, relaySeconds, sessions, instanceId });
  }
  return out;
}

function isDateString(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function parseUsageDay(body: Record<string, unknown> | null): { date: string; relaySeconds: number; relayBytesUp: number; relayBytesDown: number; directBytesUp: number; directBytesDown: number; cloudAsrSeconds: number; localAsrSeconds: number; cloudTtsChars: number; localTtsChars: number; sessions: number } | null {
  if (body === null) return null;
  const date = body.date;
  if (typeof date !== "string" || !isDateString(date)) return null;
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 && Math.floor(v) === v ? v : null);
  const relaySeconds = num(body.relaySeconds);
  const relayBytesUp = num(body.relayBytesUp);
  const relayBytesDown = num(body.relayBytesDown);
  const directBytesUp = num(body.directBytesUp);
  const directBytesDown = num(body.directBytesDown);
  const cloudAsrSeconds = num(body.cloudAsrSeconds);
  const localAsrSeconds = num(body.localAsrSeconds);
  // 32-tts-usage：朗读字符数为可选（缺省 0）——旧客户端不上报也照常受理（向后兼容）。
  // 「上报了却非法（负数/非整数）」则与必填字段一致地判 400，不静默归 0。
  const cloudTtsChars = body.cloudTtsChars === undefined ? 0 : num(body.cloudTtsChars);
  const localTtsChars = body.localTtsChars === undefined ? 0 : num(body.localTtsChars);
  const sessions = num(body.sessions);
  if (relaySeconds === null || relayBytesUp === null || relayBytesDown === null || directBytesUp === null || directBytesDown === null || cloudAsrSeconds === null || localAsrSeconds === null || sessions === null || cloudTtsChars === null || localTtsChars === null) {
    return null;
  }
  return { date, relaySeconds, relayBytesUp, relayBytesDown, directBytesUp, directBytesDown, cloudAsrSeconds, localAsrSeconds, cloudTtsChars, localTtsChars, sessions };
}

function usageDayView(d: UsageDayRow) {
  return {
    date: d.date,
    relaySeconds: d.relaySeconds,
    relayBytesUp: d.relayBytesUp,
    relayBytesDown: d.relayBytesDown,
    directBytesUp: d.directBytesUp,
    directBytesDown: d.directBytesDown,
    cloudAsrSeconds: d.cloudAsrSeconds,
    localAsrSeconds: d.localAsrSeconds,
    cloudTtsChars: d.cloudTtsChars,
    localTtsChars: d.localTtsChars,
    sessions: d.sessions,
  };
}

const loginLimiters = new Map<string, ReturnType<typeof createLoginLimiter>>();
const SELF_REVOKE_RATE_LIMIT = { max: 10, windowMs: 60 * 1000 }; // 未认证端点：10 次/分钟/IP
const selfRevokeRate = new Map<string, { count: number; windowStart: number }>();
const registerRate = new Map<string, { count: number; windowStart: number }>();
const accountRegisterRate = new Map<string, { count: number; windowStart: number }>();
const wechatTrialRate = new Map<string, { count: number; windowStart: number }>();
/** 共享添加失败限流（按用户）：10 次失败锁 10 分钟，防批量探测邮箱 / 手机号是否注册。 */
const shareAddFailLimiter = createLoginLimiter(10, 10 * 60 * 1000);

async function handleRenameHost(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime, hostId: string): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const host = await runtime.store.getHostById(hostId);
  if (host === null || host.ownerId !== auth.userId) {
    writeError(res, 403, "FORBIDDEN", "host not owned by you");
    return;
  }
  const body = await readJsonBody(req);
  if (body === null || typeof body.name !== "string" || body.name.length === 0 || body.name.length > 64) {
    writeError(res, 400, "BAD_REQUEST", "invalid name (1-64 chars)");
    return;
  }
  await runtime.store.renameHost(hostId, body.name);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, name: body.name }));
}

async function handleRevokeHost(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime, hostId: string): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const host = await runtime.store.getHostById(hostId);
  if (host === null || host.ownerId !== auth.userId) {
    writeError(res, 403, "FORBIDDEN", "host not owned by you");
    return;
  }
  await revokeHost(runtime, hostId, auth.userId);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, revoked: hostId }));
}

/** 71 B5：多实例（relay.builtin=false）下 hub 不持隧道——踢主机写吊销表（relay 经 N5 ≤30s 断开）。
 * 返回 true 表示已按多实例处理（无本地隧道可踢；offline 事件由 N2 广播派生，避免重复推送）。 */
async function revokeHostInMultiInstance(runtime: HubRuntime, hostId: string): Promise<boolean> {
  if (runtime.config.relay?.builtin !== false) return false;
  await runtime.store.revokeHost(hostId, Date.now());
  return true;
}

/** 删除 host + 断隧道 + 摘注册表 + 推送 offline（用户吊销 / host 自吊销共用）。 */
async function revokeHost(runtime: HubRuntime, hostId: string, ownerId: number): Promise<void> {
  // 用户解绑/删除 → 标记 user：同一设备重绑时可复活这一行（hostId 稳定）。
  await runtime.store.revokeHostRecord(hostId, undefined, "user");
  await runtime.store.revokeLlmKeysByHost(hostId);
  if (await revokeHostInMultiInstance(runtime, hostId)) return; // 多实例：offline 由 N2 广播派生
  const conn = runtime.tunnels.get(hostId);
  if (conn !== null) conn.terminate();
  runtime.tunnels.unregister(hostId);
  runtime.events.pushToUser(ownerId, { type: "host.offline", hostId });
}

/** host 自吊销：持自己的 host token 注销（未认证端点，IP 限流）。`rdsh leave` 调用。 */
async function handleSelfRevoke(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const ip = clientIp(req, runtime);
  const now = Date.now();
  const hit = selfRevokeRate.get(ip);
  if (hit !== undefined && now - hit.windowStart < SELF_REVOKE_RATE_LIMIT.windowMs) {
    if (hit.count >= SELF_REVOKE_RATE_LIMIT.max) {
      writeError(res, 429, "RATE_LIMITED", "too many self-revoke requests");
      return;
    }
    hit.count += 1;
  } else {
    selfRevokeRate.set(ip, { count: 1, windowStart: now });
  }
  const body = await readJsonBody(req);
  if (body === null || typeof body.token !== "string" || body.token.length < 16) {
    writeError(res, 400, "BAD_REQUEST", "invalid body (token required)");
    return;
  }
  const host = await runtime.store.findHostByTokenHash(sha256(body.token));
  if (host === null) {
    writeError(res, 401, "UNAUTHORIZED", "host token not found");
    return;
  }
  await revokeHost(runtime, host.id, host.ownerId);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, revoked: host.id }));
}

/** 绑定会话有效期（毫秒）。二维码一次性短码，行业惯例 5 分钟。 */
const BIND_SESSION_TTL_MS = 5 * 60 * 1000;

/** 创建绑定会话（未认证，限流）：插件面板「扫码接入」调用。返回一次性 consumeToken + 二维码 data URI。 */
async function handleCreateBindSession(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const ip = clientIp(req, runtime);
  const now = Date.now();
  const hit = registerRate.get(ip);
  if (hit !== undefined && now - hit.windowStart < REGISTER_RATE_LIMIT.windowMs) {
    if (hit.count >= REGISTER_RATE_LIMIT.max) {
      writeError(res, 429, "RATE_LIMITED", "too many bind-session requests");
      return;
    }
    hit.count += 1;
  } else {
    registerRate.set(ip, { count: 1, windowStart: now });
  }
  const body = await readJsonBody(req);
  const name = typeof body?.name === "string" && body.name.length > 0 ? body.name.slice(0, 64) : null;
  const e2eePublicKey = typeof body?.e2eePublicKey === "string" && body.e2eePublicKey.length > 0 ? body.e2eePublicKey.slice(0, 256) : null;
  const id = randomUUID();
  const consumeToken = randomToken();
  const expiresAt = now + BIND_SESSION_TTL_MS;
  await runtime.store.createBindSession(id, sha256(consumeToken), e2eePublicKey, name, expiresAt);
  await runtime.store.recordAudit(null, "bind.session.create", { bindId: id, name }, ip, now);
  let qrDataUri: string | null = null;
  try {
    qrDataUri = await QRCode.toDataURL(`rdsh://bind?code=${id}`);
  } catch {
    qrDataUri = null; // 面板可回退为展示明文 rdsh://bind?code=...
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ bindId: id, consumeToken, expiresAt, qrDataUri }));
}

/** 查询绑定会话状态（未认证；面板轮询）。过期为懒判定。 */
async function handleGetBindSession(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime, id: string): Promise<void> {
  const session = await runtime.store.getBindSession(id);
  if (session === null) {
    writeError(res, 404, "NOT_FOUND", "bind session not found");
    return;
  }
  const status = session.status === "pending" && session.expiresAt <= Date.now() ? "expired" : session.status;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ status }));
}

/** 批准绑定会话（登录态）：把会话归属到当前账号并置 approved。重复批准幂等。 */
async function handleApproveBindSession(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime, id: string): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const session = await runtime.store.getBindSession(id);
  if (session === null) {
    writeError(res, 404, "NOT_FOUND", "bind session not found");
    return;
  }
  if (session.status === "consumed") {
    writeError(res, 409, "CONSUMED", "bind session already consumed");
    return;
  }
  if (session.status === "approved") {
    // 已批准：同一账号重复扫幂等返回；他人扫应明确拒绝（否则会误以为绑定成功）
    if (session.ownerId === auth.userId) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ name: session.name }));
      return;
    }
    writeError(res, 409, "CONFLICT", "bind session already approved by another account");
    return;
  }
  if (session.expiresAt <= Date.now()) {
    writeError(res, 410, "EXPIRED", "bind session expired");
    return;
  }
  const user = await runtime.store.getUserById(auth.userId);
  if (user !== null) {
    const quota = await hostQuota(runtime, user);
    if (quota !== null && (await runtime.store.listHostsByOwner(user.id)).length >= quota) {
      writeError(res, 403, "QUOTA_EXCEEDED", "host quota exceeded for current plan");
      return;
    }
  }
  if (!await runtime.store.approveBindSession(id, auth.userId)) {
    writeError(res, 409, "CONFLICT", "bind session state changed");
    return;
  }
  await runtime.store.recordAudit(auth.userId, "bind.session.approve", { bindId: id, name: session.name }, clientIp(req, runtime), Date.now());
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ name: session.name }));
}

/** 领取（消费）：面板凭 consumeToken 换取 host token，会话置 consumed。 */
async function handleConsumeBindSession(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime, id: string): Promise<void> {
  const body = await readJsonBody(req);
  if (body === null || typeof body.consumeToken !== "string" || body.consumeToken.length < 16) {
    writeError(res, 400, "BAD_REQUEST", "consumeToken required");
    return;
  }
  const session = await runtime.store.getBindSessionByConsumeTokenHash(sha256(body.consumeToken));
  if (session === null || session.id !== id) {
    writeError(res, 401, "UNAUTHORIZED", "invalid consume token");
    return;
  }
  if (session.status === "consumed") {
    writeError(res, 409, "CONSUMED", "bind session already consumed");
    return;
  }
  if (session.status !== "approved" || session.expiresAt <= Date.now()) {
    writeError(res, 409, "NOT_APPROVED", "bind session not approved or expired");
    return;
  }
  const hostId = randomUUID();
  const hostToken = randomToken();
  const ownerId = session.ownerId as number;
  await runtime.store.createHost(hostId, ownerId, session.name ?? `host-${hostId.slice(0, 8)}`, sha256(hostToken), session.e2eePublicKey ?? undefined);
  await runtime.store.consumeBindSession(id);
  await runtime.store.recordAudit(ownerId, "bind.session.consume", { bindId: id, hostId, name: session.name }, clientIp(req, runtime), Date.now());
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ hostId, hostToken, hostCookiePubKey: runtime.config.hostCookiePubKey ?? "" }));
}

/** 创建用户级 join token（需登录）：{label?, ttlSeconds?} → 返回明文一次，服务端只存 SHA-256。 */
async function handleCreateJoinToken(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  const label = typeof body?.label === "string" && body.label.length > 0 ? body.label.slice(0, 64) : null;
  let ttlSeconds = JOIN_TOKEN_DEFAULT_TTL;
  if (body?.ttlSeconds !== undefined) {
    if (!Number.isInteger(body.ttlSeconds) || (body.ttlSeconds as number) <= 0 || (body.ttlSeconds as number) > JOIN_TOKEN_MAX_TTL) {
      writeError(res, 400, "BAD_REQUEST", `ttlSeconds must be 1..${JOIN_TOKEN_MAX_TTL}`);
      return;
    }
    ttlSeconds = body.ttlSeconds as number;
  }
  const id = randomUUID();
  const token = randomToken();
  const expiresAt = Date.now() + ttlSeconds * 1000;
  await runtime.store.createJoinToken(id, label, auth.userId, sha256(token), expiresAt);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id, token, expiresAt }));
}

/** join token 列表（需登录，仅 owner）。 */
async function handleListJoinTokens(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const tokens = (await runtime.store.listJoinTokens(auth.userId)).map((t) => ({
    id: t.id,
    label: t.label,
    fingerprint: `${t.tokenHash.slice(0, 6)}…${t.tokenHash.slice(-4)}`,
    createdAt: t.createdAt,
    expiresAt: t.expiresAt,
    revoked: t.revoked === 1,
  }));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ tokens }));
}

/** 吊销 join token（需登录，仅 owner）→ 只阻止未来注册，已注册主机不受影响。 */
async function handleRevokeJoinToken(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime, id: string): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const token = await runtime.store.getJoinTokenById(id);
  if (token === null || token.ownerId !== auth.userId) {
    writeError(res, 403, "FORBIDDEN", "not owned by you");
    return;
  }
  await runtime.store.revokeJoinToken(id);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, revoked: id }));
}

/** 52-auto-provision-router：网关以 host token 领取该 host 的 LLM key + baseURL + 模型目录。 */
/** 主机上报类型与版本（63-bind-agent-box）。host token 认证；覆盖写；缺省字段不改。 */
const DEVICE_KINDS = new Set(["desktop", "cli", "box", "unknown"]);
const HOST_VERSIONS_MAX_BYTES = 4096;

async function handleHostMeta(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const body = await readJsonBody(req);
  if (body === null || typeof body.token !== "string" || body.token.length < 16) {
    writeError(res, 400, "BAD_REQUEST", "host token required");
    return;
  }
  const host = await runtime.store.findHostByTokenHash(sha256(body.token));
  if (host === null) {
    writeError(res, 401, "UNAUTHORIZED", "invalid host token");
    return;
  }
  let deviceKind: string | null = null;
  if (body.deviceKind !== undefined && body.deviceKind !== null) {
    if (typeof body.deviceKind !== "string" || !DEVICE_KINDS.has(body.deviceKind)) {
      writeError(res, 400, "BAD_REQUEST", `deviceKind must be one of ${[...DEVICE_KINDS].join("|")}`);
      return;
    }
    deviceKind = body.deviceKind;
  }
  let status: HostStatus | null = null;
  if (body.status !== undefined && body.status !== null) {
    if (typeof body.status !== "string" || !HOST_STATUSES.has(body.status)) {
      writeError(res, 400, "BAD_REQUEST", "status must be starting|ready");
      return;
    }
    status = body.status as HostStatus;
  }
  let versionsJson: string | null = null;
  if (body.versions !== undefined && body.versions !== null) {
    if (typeof body.versions !== "object" || Array.isArray(body.versions)) {
      writeError(res, 400, "BAD_REQUEST", "versions must be an object");
      return;
    }
    const serialized = JSON.stringify(body.versions);
    if (Buffer.byteLength(serialized, "utf8") > HOST_VERSIONS_MAX_BYTES) {
      writeError(res, 400, "BAD_REQUEST", `versions must be <= ${HOST_VERSIONS_MAX_BYTES} bytes`);
      return;
    }
    versionsJson = serialized;
  }
  if (deviceKind !== null || versionsJson !== null) {
    await runtime.store.setHostMeta(host.id, deviceKind, versionsJson);
  }
  if (status !== null) {
    // 71 D3：落库跨实例；「值变了才写」去重——同值重复上报不写 DB（防刷）。
    if (hostStatusOf(host) !== status) {
      await runtime.store.setHostStatus(host.id, status, Date.now());
    }
  }
  const updated = await runtime.store.getHostById(host.id);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    ok: true,
    deviceKind: updated?.deviceKind ?? null,
    versions: updated?.versionsJson != null ? safeJson(updated.versionsJson) : null,
    status: hostStatusOf(updated ?? host),
  }));
}

/** 解析存库的 versions JSON；脏数据不炸接口，退化为 null。 */
function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/** Input modalities a model entry may declare. Kept here too: the API is the validation boundary. */
const INPUT_MODALITIES: ReadonlySet<string> = new Set(LLM_INPUT_MODALITIES);

/** Validate the admin `input` field and normalize it to the stored CSV. */
function normalizeInput(value: unknown): { ok: true; modalities: string } | { ok: false; message: string } {
  if (!Array.isArray(value)) return { ok: false, message: "input must be null or an array of modalities" };
  const cleaned: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !INPUT_MODALITIES.has(item)) {
      return { ok: false, message: 'input may only contain "text" and "image"' };
    }
    if (!cleaned.includes(item)) cleaned.push(item);
  }
  return { ok: true, modalities: cleaned.join(",") };
}

/** Admin projection: the wire carries `input` (a modalities array), never the stored CSV. */
function adminModel(model: LlmModelRow): Omit<LlmModelRow, "inputModalities"> & { input: string[] | null } {
  const { inputModalities, ...rest } = model;
  return { ...rest, input: declaredInput(inputModalities) };
}

/**
 * The stored CSV as a modality array, or `null` when the catalog has no
 * declaration (unknown). The stored form distinguishes `""` — a declaration that
 * the model takes none of the known modalities — from unknown; callers that put
 * this on the wire treat an empty result as "say nothing" (see handleHostLlmKey).
 */
function declaredInput(modalities: string | null): string[] | null {
  return modalities === null ? null : modalities.split(",").filter((modality) => modality !== "");
}

async function handleHostLlmKey(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const body = await readJsonBody(req);
  if (body === null || typeof body.token !== "string" || body.token.length < 16) {
    writeError(res, 400, "BAD_REQUEST", "host token required");
    return;
  }
  const host = await runtime.store.findHostByTokenHash(sha256(body.token));
  if (host === null) {
    writeError(res, 401, "UNAUTHORIZED", "host token not found");
    return;
  }
  const owner = await runtime.store.getUserById(host.ownerId);
  if (owner === null || owner.accountStatus !== "active") {
    writeError(res, 403, "FORBIDDEN", "owner account inactive");
    return;
  }
  // 重签：吊销旧 host key（若存在），再签新（hash-only，旧明文不可重发）。
  await runtime.store.deleteLlmKeysByHost(host.id);
  const token = `sk-${randomToken()}`;
  await runtime.store.createLlmKey({
    id: randomUUID(),
    userId: host.ownerId,
    agentId: null,
    hostId: host.id,
    tokenHash: sha256(token),
    name: `host-${host.name}`,
    tokenHead4: token.slice(3, 7),
    tokenTail4: token.slice(-4),
  });
  // baseURL 取活跃 LLM Router 上报的地址（同类型多条时取最新；就近/负载均衡分配见 53）。
  const active = await runtime.store.getActiveRouter("llm");
  const baseURL = active?.publicBaseUrl ?? "";
  const models = (await runtime.store.listLlmModels({ enabledOnly: true })).map((m) => {
    const input = declaredInput(m.inputModalities);
    return {
      id: m.id,
      displayName: m.displayName,
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
      effortLevels: m.effortLevels,
      effortDefault: m.effortDefault,
      // Unknown and "declares none of the known modalities" both stay off the wire:
      // writing an empty array would make DSH treat it as an explicit negative.
      ...input === null || input.length === 0 ? {} : { input },
    };
  });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ key: token, baseURL, models }));
}

/** register：gateway 持 join token 注册（未认证 + IP 限流）→ 建 host → 返回 host token。 */
async function handleRegister(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const ip = clientIp(req, runtime);
  const now = Date.now();
  const hit = registerRate.get(ip);
  if (hit !== undefined && now - hit.windowStart < REGISTER_RATE_LIMIT.windowMs) {
    if (hit.count >= REGISTER_RATE_LIMIT.max) {
      writeError(res, 429, "RATE_LIMITED", "too many register requests");
      return;
    }
    hit.count += 1;
  } else {
    registerRate.set(ip, { count: 1, windowStart: now });
  }
  const body = await readJsonBody(req);
  if (body === null || typeof body.token !== "string" || body.token.length < 16) {
    writeError(res, 400, "BAD_REQUEST", "invalid body (token required)");
    return;
  }
  const name = typeof body.name === "string" && body.name.length > 0 ? body.name.slice(0, 64) : undefined;
  const hash = sha256(body.token);

  // 1) 已是 host token → 幂等返回（兼容旧 --token <hostToken>）
  const existing = await runtime.store.findHostByTokenHash(hash);
  if (existing !== null) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ hostId: existing.id, hostToken: body.token, hostCookiePubKey: runtime.config.hostCookiePubKey ?? "" }));
    return;
  }
  // 2) join token → 校验 + 建 host（账号配额检查点，SaaS）
  const jt = await runtime.store.getJoinTokenByHash(hash);
  if (jt === null || jt.revoked === 1 || jt.expiresAt <= now) {
    writeError(res, 401, "UNAUTHORIZED", "join token invalid, expired, or revoked");
    return;
  }
  const e2eePublicKey = typeof body.e2eePublicKey === "string" && body.e2eePublicKey.length > 0 ? body.e2eePublicKey.slice(0, 256) : undefined;
  const deviceId = typeof body.deviceId === "string" && isValidDeviceId(body.deviceId) ? body.deviceId : undefined;

  // 2.5) 同一设备重绑：复用它的旧记录（**含已吊销**），轮换 token，保留 hostId/name/共享。
  //      配额检查放在这里之后：复用不新增主机，不应被配额挡住。
  if (deviceId !== undefined) {
    const prior = await runtime.store.findHostByOwnerDeviceId(jt.ownerId, deviceId);
    if (prior !== null) {
      const rotated = randomToken();
      // reissue 返回 false = 该行在 find 与 update 之间被删（管理员硬删）→ 退回新建，
      // 否则会发出一个指向已不存在主机的 token。
      if (await runtime.store.reissueHostToken(prior.id, sha256(rotated), e2eePublicKey)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ hostId: prior.id, hostToken: rotated, hostCookiePubKey: runtime.config.hostCookiePubKey ?? "" }));
        return;
      }
    }
  }

  const owner = await runtime.store.getUserById(jt.ownerId);
  if (owner !== null) {
    const quota = await hostQuota(runtime, owner);
    if (quota !== null && (await runtime.store.listHostsByOwner(owner.id)).length >= quota) {
      writeError(res, 403, "QUOTA_EXCEEDED", "host quota exceeded for current plan");
      return;
    }
  }
  const hostId = randomUUID();
  const hostToken = randomToken();
  try {
    await runtime.store.createHost(
      hostId,
      jt.ownerId,
      name ?? `host-${hostId.slice(0, 8)}`,
      sha256(hostToken),
      e2eePublicKey,
      undefined,
      deviceId,
    );
  } catch (err) {
    // 并发首绑（同机插件 + CLI 同时首 join）会同时撞上 (owner_id, device_id) 唯一索引：
    // 一方 create 成功、另一方抛唯一冲突 → 转为复用，避免静默留下两行。
    const code = (err as { code?: string }).code ?? "";
    if (deviceId !== undefined && (code === "23505" || code.startsWith("SQLITE_CONSTRAINT"))) {
      const prior = await runtime.store.findHostByOwnerDeviceId(jt.ownerId, deviceId);
      if (prior !== null) {
        const rotated = randomToken();
        if (await runtime.store.reissueHostToken(prior.id, sha256(rotated), e2eePublicKey)) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ hostId: prior.id, hostToken: rotated, hostCookiePubKey: runtime.config.hostCookiePubKey ?? "" }));
          return;
        }
      }
    }
    throw err;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ hostId, hostToken, hostCookiePubKey: runtime.config.hostCookiePubKey ?? "" }));
}

/** 设备标识（rdsh 安装期生成，base64url 16–128 字符）；非法值一律忽略。 */
function isValidDeviceId(value: string): boolean {
  return value.length >= 16 && value.length <= 128 && /^[A-Za-z0-9_-]+$/.test(value);
}

function sessionCookie(accessToken: string, domain?: string): string {
  const d = domain !== undefined && domain !== "" ? `; Domain=${domain}` : "";
  return `${SESSION_COOKIE}=${accessToken}; HttpOnly; SameSite=Lax; Path=/${d}; Max-Age=${ACCESS_TTL_MS / 1000}`;
}

/** 续期凭证 cookie：`Max-Age` 由 `REFRESH_TTL_MS` 换算（禁止写死，避免与常量漂移）。 */
function refreshCookie(refreshToken: string, domain?: string): string {
  const d = domain !== undefined && domain !== "" ? `; Domain=${domain}` : "";
  return `${REFRESH_COOKIE}=${refreshToken}; HttpOnly; SameSite=Lax; Path=/api/auth${d}; Max-Age=${Math.floor(REFRESH_TTL_MS / 1000)}`;
}

/** 清续期凭证 cookie（登出/改密用）。 */
function clearRefreshCookie(domain?: string): string {
  const d = domain !== undefined && domain !== "" ? `; Domain=${domain}` : "";
  return `${REFRESH_COOKIE}=; HttpOnly; SameSite=Lax; Path=/api/auth${d}; Max-Age=0`;
}

/** 清会话 cookie（登出/改密用）。 */
function clearSessionCookie(domain?: string): string {
  const d = domain !== undefined && domain !== "" ? `; Domain=${domain}` : "";
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/${d}; Max-Age=0`;
}

/** 会话/续期 cookie 的 Domain：显式配置 `hostCookieDomain` 优先，否则从请求 Host 自动计算根域。 */
function cookieDomain(req: IncomingMessage, runtime: HubRuntime): string {
  return runtime.config.hostCookieDomain ?? rootDomain(req.headers.host);
}

function trustedDeviceCookie(token: string): string {
  return `${TRUSTED_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}`;
}

// ---- M5：邮件/验证码/2FA/共享 ----

const PIN_TTL_MS = 10 * 60 * 1000;
const RESEND_WINDOW_MS = 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;
const UNBIND_LOCK_MS = 24 * 3600 * 1000;

const emailSenders = new WeakMap<HubRuntime, EmailSender | null>();
function getEmailSender(runtime: HubRuntime): EmailSender | null {
  if (!emailSenders.has(runtime)) emailSenders.set(runtime, createEmailSender(runtime.config.email));
  return emailSenders.get(runtime)!;
}

const emailLimiters = new WeakMap<HubRuntime, { recipient: DailyWindowLimiter; ip: DailyWindowLimiter; user: DailyWindowLimiter; global: DailyWindowLimiter }>();
function getEmailLimiters(runtime: HubRuntime) {
  let l = emailLimiters.get(runtime);
  if (l === undefined) {
    const sec = runtime.config.security ?? { emailDailyLimit: 5, globalEmailDailyLimit: 200, loginLockThreshold: 10, loginLockMinutes: 15, auditRetentionDays: 90 };
    l = {
      recipient: new DailyWindowLimiter(sec.emailDailyLimit),
      ip: new DailyWindowLimiter(3),
      user: new DailyWindowLimiter(5),
      global: new DailyWindowLimiter(sec.globalEmailDailyLimit),
    };
    emailLimiters.set(runtime, l);
  }
  return l;
}

// ---- 08-saas：SmsSender 抽象 + 短信限流 ----

const SMS_PER_PHONE_DAILY = 3; // 每手机号每日 ≤3 条（比 email 更严，短信有成本）
const smsSenders = new WeakMap<HubRuntime, SmsSender | null>();
function getSmsSender(runtime: HubRuntime): SmsSender | null {
  if (!smsSenders.has(runtime)) smsSenders.set(runtime, createSmsSender(runtime.config.sms));
  return smsSenders.get(runtime)!;
}

const smsLimiters = new WeakMap<HubRuntime, { phone: DailyWindowLimiter; ip: DailyWindowLimiter; global: DailyWindowLimiter }>();
function getSmsLimiters(runtime: HubRuntime) {
  let l = smsLimiters.get(runtime);
  if (l === undefined) {
    l = { phone: new DailyWindowLimiter(SMS_PER_PHONE_DAILY), ip: new DailyWindowLimiter(5), global: new DailyWindowLimiter(200) };
    smsLimiters.set(runtime, l);
  }
  return l;
}

/** 内置验证码邮件模板（未配置 email.codeTemplates 时兜底）。占位符 {code}/{brand}。 */
const DEFAULT_EMAIL_CODE_TEMPLATES: Record<"verify" | "reset", EmailCodeTemplate> = {
  verify: {
    subject: { zh: "{brand} 验证码", en: "{brand} verification code" },
    text: { zh: "【{brand}】您的验证码是 {code}（10 分钟内有效）。", en: "[{brand}] Your verification code is {code} (valid 10 minutes)." },
  },
  reset: {
    subject: { zh: "{brand} 重置码", en: "{brand} password reset" },
    text: { zh: "【{brand}】您的重置码是 {code}（10 分钟内有效）。", en: "[{brand}] Your password reset code is {code} (valid 10 minutes)." },
  },
};

/** 按用户语言渲染验证码邮件主题/正文（lang="zh" → 中文，其余 → 英文兜底）。 */
export function renderEmailCode(runtime: HubRuntime, purpose: "verify" | "reset", lang: string | undefined, code: string): { subject: string; text: string } {
  const zh = lang === "zh";
  const tpl = runtime.config.email?.codeTemplates?.[purpose] ?? DEFAULT_EMAIL_CODE_TEMPLATES[purpose];
  const brand = zh
    ? (runtime.config.site?.brand?.zh ?? "鲸语通")
    : (runtime.config.site?.brand?.en ?? "WhaleLink");
  const subject = (zh ? tpl.subject.zh : tpl.subject.en).replaceAll("{brand}", brand).replaceAll("{code}", code);
  const text = (zh ? tpl.text.zh : tpl.text.en).replaceAll("{brand}", brand).replaceAll("{code}", code);
  return { subject, text };
}

/** 从请求 body 读语言偏好（"zh" → 中文，其余 → 英文兜底）。 */
function bodyLang(body: Record<string, unknown> | null): string | undefined {
  return typeof body?.lang === "string" ? body.lang : undefined;
}

/** 生成并发送验证码/重置码（含限流 + 审计）。返回状态。 */
async function sendEmailCode(
  runtime: HubRuntime,
  opts: { purpose: "verify" | "reset"; email: string; userId: number; ip: string; lang?: string },
): Promise<"sent" | "disabled" | "limited" | "resend" | "error"> {
  const sender = getEmailSender(runtime);
  if (sender === null) return "disabled";
  const limiters = getEmailLimiters(runtime);
  const last = await runtime.store.getEmailCodeByEmail(opts.email, opts.purpose);
  if (last !== null && last.createdAt > Date.now() - RESEND_WINDOW_MS) return "resend";

  if (opts.purpose === "reset") {
    if (limiters.recipient.used(opts.email) >= 3 || limiters.ip.isLimited(opts.ip) || limiters.global.isLimited("g")) return "limited";
  } else {
    if (limiters.recipient.isLimited(opts.email) || limiters.user.isLimited(String(opts.userId)) || limiters.global.isLimited("g")) return "limited";
  }
  limiters.recipient.count(opts.email);
  if (opts.purpose === "reset") limiters.ip.count(opts.ip);
  else limiters.user.count(String(opts.userId));
  limiters.global.count("g");

  const code = String(randomInt(0, 1000000)).padStart(6, "0");
  const { subject, text } = renderEmailCode(runtime, opts.purpose, opts.lang, code);
  try {
    await sender.send({ to: opts.email, subject, text });
  } catch (err) {
    console.error(`[email] send failed to ${opts.email}:`, err instanceof Error ? err.message : err);
    return "error";
  }
  await runtime.store.createEmailCode(opts.userId, opts.email, opts.purpose, sha256(code), Date.now() + PIN_TTL_MS);
  await runtime.store.recordAudit(opts.userId, `email.${opts.purpose}.sent`, { email: opts.email }, opts.ip);
  return "sent";
}

/** 生成并发送短信验证码（含防轰炸限流 + 审计）。 */
async function sendSmsCode(
  runtime: HubRuntime,
  opts: { purpose: string; phone: string; userId: number; ip: string },
): Promise<"sent" | "disabled" | "limited" | "resend" | "error"> {
  const sender = getSmsSender(runtime);
  if (sender === null) return "disabled";
  const limiters = getSmsLimiters(runtime);
  const last = await runtime.store.getSmsCodeByPhone(opts.phone, opts.purpose);
  if (last !== null && last.createdAt > Date.now() - RESEND_WINDOW_MS) return "resend";
  if (limiters.phone.isLimited(opts.phone) || limiters.ip.isLimited(opts.ip) || limiters.global.isLimited("g")) return "limited";
  limiters.phone.count(opts.phone);
  limiters.ip.count(opts.ip);
  limiters.global.count("g");
  const code = String(randomInt(0, 1000000)).padStart(6, "0");
  try {
    await sender.send({ to: opts.phone, code });
  } catch (err) {
    console.error(`[sms] send failed to ${opts.phone}:`, err instanceof Error ? err.message : err);
    return "error";
  }
  await runtime.store.createSmsCode(opts.userId, opts.phone, opts.purpose, sha256(code), Date.now() + PIN_TTL_MS);
  await runtime.store.recordAudit(opts.userId, `sms.${opts.purpose}.sent`, { phone: opts.phone }, opts.ip);
  return "sent";
}

/** 校验短信验证码（一次性 + 错误计数）。 */
export async function verifySmsCode(store: HubStore, phone: string, purpose: string, code: string): Promise<boolean> {
  const row = await store.getSmsCodeByPhone(phone, purpose);
  if (row === null || row.expiresAt <= Date.now()) return false;
  if (row.attempts >= MAX_CODE_ATTEMPTS) return false;
  await store.incrementSmsCodeAttempts(row.id);
  if (row.codeHash !== sha256(code)) return false;
  await store.deleteSmsCodes(phone);
  return true;
}

/** 校验验证码（一次性 + 错误计数）。 */
export async function verifyEmailCode(store: HubStore, email: string, purpose: string, code: string): Promise<boolean> {
  const row = await store.getEmailCodeByEmail(email, purpose);
  if (row === null || row.expiresAt <= Date.now()) return false;
  if (row.attempts >= MAX_CODE_ATTEMPTS) return false;
  await store.incrementCodeAttempts(row.id);
  if (row.codeHash !== sha256(code)) return false;
  await store.deleteEmailCodes(email);
  return true;
}

function normalEmail(body: Record<string, unknown> | null): string | null {
  if (body === null || typeof body.email !== "string") return null;
  const email = body.email.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !email.includes("@")) return null;
  return email;
}

/** 纯邮箱规范化（注册/登录用）。 */
function normalizeEmailStr(s: string): string | null {
  const email = s.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || !email.includes("@")) return null;
  return email;
}

/** +86 手机号规范化：11 位合法号段 → E.164；否则 null。 */
function normalizeCnPhone(s: string): string | null {
  const p = s.trim();
  if (!/^1[3-9]\d{9}$/.test(p)) return null;
  return `+86${p}`;
}

/** 登录标识符解析：邮箱 → 其 name；手机号 → 其 name；否则视为用户名（自托管兼容）。 */
async function resolveLoginName(store: HubStore, identifier: string): Promise<string | null> {
  const email = normalizeEmailStr(identifier);
  if (email !== null) return (await store.getUserByEmail(email))?.name ?? null;
  const phone = normalizeCnPhone(identifier);
  if (phone !== null) return (await store.getUserByPhone(phone))?.name ?? null;
  return identifier;
}

/** 共享手机号规范化：去空格 / 连字符；支持 11 位或带 +86 前缀 → +86 + 11 位；否则 null。 */
function normalizeSharePhone(s: string): string | null {
  const p = s.trim().replace(/[\s-]/g, "");
  const m = /^(?:\+?86)?(1[3-9]\d{9})$/.exec(p);
  return m === null ? null : `+86${m[1]!}`;
}

/**
 * 共享目标解析：候选集 = name 精确 / email 规范化 / phone 规范化的并集（按用户去重）。
 * 0 个 → not_found；>1 个 → ambiguous；恰好 1 个 → 返回 userId + 规范化后的指定标识。
 */
async function resolveShareTarget(store: HubStore, raw: string): Promise<{ userId: number; viaIdentifier: string } | "not_found" | "ambiguous"> {
  const input = raw.trim();
  if (input === "" || input.length > 254) return "not_found";
  const ids = new Set<number>();
  const add = (u: UserRow | null): void => { if (u !== null) ids.add(u.id); };
  add(await store.getUserByName(input));
  const email = normalizeEmailStr(input);
  if (email !== null) add(await store.getUserByEmail(email));
  const phone = normalizeSharePhone(input);
  if (phone !== null) add(await store.getUserByPhone(phone));
  if (ids.size === 0) return "not_found";
  if (ids.size > 1) return "ambiguous";
  const userId = [...ids][0]!;
  const viaIdentifier = email !== null ? email : phone !== null ? phone : input;
  return { userId, viaIdentifier };
}

/** 括号内有效标识：记录值仍属于该用户则用记录值，否则回退 name（旧记录 via=null 也回退 name）。 */
function computeShareIdentifier(via: string | null, name: string, email: string | null, phone: string | null): string {
  if (via === null) return name;
  const viaEmail = normalizeEmailStr(via);
  if (viaEmail !== null) {
    const curEmail = email === null ? null : normalizeEmailStr(email);
    return curEmail !== null && viaEmail === curEmail ? via : name;
  }
  const viaPhone = normalizeSharePhone(via);
  if (viaPhone !== null) {
    const curPhone = phone === null ? null : normalizeSharePhone(phone);
    return curPhone !== null && viaPhone === curPhone ? via : name;
  }
  return via === name ? via : name;
}

/**
 * 当前「生效」的订阅行（读法唯一真相，2026-11-04 统一三处读点）。
 * 有有效行（expires_at > now 且 status ∉ {expired, revoked}）→ 取最高档（vipTier 降序）、
 * 同档取到期最晚；无有效行（grace 期 / 刚过期瞬间）→ 取最近到期那行（它就是触发 grace 的行）。
 */
export async function getEffectiveSubscription(runtime: HubRuntime, user: UserRow): Promise<SubscriptionRow | null> {
  const subs = await runtime.store.listSubscriptionsByUser(user.id);
  if (subs.length === 0) return null;
  const plans = runtime.config.billing?.plans ?? [];
  const tierOf = (sub: SubscriptionRow): number => plans.find((p) => p.id === sub.planId)?.vipTier ?? 0;
  const now = Date.now();
  const valid = subs.filter((sub) => sub.expiresAt > now && sub.status !== "expired" && sub.status !== "revoked");
  if (valid.length > 0) {
    valid.sort((a, b) => tierOf(b) - tierOf(a) || b.expiresAt - a.expiresAt);
    return valid[0]!;
  }
  subs.sort((a, b) => b.expiresAt - a.expiresAt);
  return subs[0]!;
}

/** 当前账号 host 配额：null = 不限；否则为上限（internal/trial/subscribed/grace/free）。 */
export async function hostQuota(runtime: HubRuntime, user: UserRow): Promise<number | null> {
  const plan = user.planStatus;
  if (plan === "internal") return null; // 专属账号：不限
  const billing = runtime.config.billing;
  if (plan === "trial") return billing?.trialHosts ?? BILLING_DEFAULTS.trialHosts;
  if (plan === "free" || plan === null) return 0; // NULL = 无权限（fail-closed）
  // subscribed / grace：取「生效」订阅（有效行最高档，无有效行取最近到期行）。
  const sub = await getEffectiveSubscription(runtime, user);
  if (sub !== null) {
    return (billing?.plans ?? []).find((p) => p.id === sub.planId)?.hosts ?? 0;
  }
  // 无任何订阅行 → 只可能是"试用源宽限期"（试用从不进 subscriptions 表）。
  return plan === "grace" ? (billing?.trialHosts ?? BILLING_DEFAULTS.trialHosts) : 0;
}

/** 验证码校验（按 provider 分发）：none 跳过；aliyun VerifyCaptcha 验签；arithmetic token+answer。
 *
 * 每次结果都写日志（route/ip/ua + 失败分类 + 阿里云 RequestId）：票据是一次性的，
 * "偶发验证失败"只能靠这些字段区分"阿里云判未过""票据被复用/过期""压根没带票据""调用出错"。
 * 绝不记录票据原文，只记 sha256 指纹，便于把前端拿到的票与后端验签结果对上。 */
async function verifyCaptchaBody(
  runtime: HubRuntime,
  body: Record<string, unknown> | null,
  meta: { route: string; ip: string; userAgent: string },
): Promise<boolean> {
  const provider = runtime.config.captcha?.provider;
  if (provider === "none") return true;
  if (provider === "aliyun") {
    const cfg = runtime.config.captcha?.aliyun;
    const param = body === null ? undefined : body.captchaVerifyParam;
    if (cfg === undefined) {
      logCaptcha(meta, { outcome: "config-missing" });
      return false;
    }
    if (typeof param !== "string" || param.length === 0) {
      logCaptcha(meta, { outcome: "missing-param" });
      return false;
    }
    const r = await verifyCaptchaParam(cfg, param);
    logCaptcha(meta, {
      outcome: r.ok ? "verified" : r.error === null ? "rejected" : "error",
      ticket: param,
      requestId: r.requestId,
      code: r.code,
      error: r.error,
    });
    return r.ok;
  }
  // arithmetic（缺省）：题目 token 一次性（verifyChallenge 命中即删）
  if (body === null || typeof body.captchaToken !== "string" || typeof body.captchaAnswer !== "string") {
    logCaptcha(meta, { outcome: "missing-param" });
    return false;
  }
  const ok = await verifyChallenge(runtime.store, body.captchaToken, body.captchaAnswer);
  logCaptcha(meta, { outcome: ok ? "verified" : "rejected", ticket: body.captchaToken });
  return ok;
}

/** 验证码结果落日志：成功走 stdout、失败走 stderr（journalctl 里可按 `rdsh-hub captcha:` 筛）。 */
function logCaptcha(
  meta: { route: string; ip: string; userAgent: string },
  info: { outcome: string; ticket?: string; requestId?: string | null; code?: string | null; error?: string | null },
): void {
  const parts = [`route=${meta.route}`, `outcome=${info.outcome}`, `ip=${meta.ip}`];
  if (info.ticket !== undefined && info.ticket !== "") parts.push(`ticket=${sha256(info.ticket).slice(0, 8)}/${info.ticket.length}`);
  if (info.code !== undefined && info.code !== null) parts.push(`code=${info.code}`);
  if (info.requestId !== undefined && info.requestId !== null) parts.push(`requestId=${info.requestId}`);
  if (info.error !== undefined && info.error !== null) parts.push(`error=${info.error.replace(/\s+/g, " ").slice(0, 120)}`);
  if (meta.userAgent !== "") parts.push(`ua=${meta.userAgent.slice(0, 60)}`);
  const line = `rdsh-hub captcha: ${parts.join(" ")}`;
  if (info.outcome === "verified") console.log(line);
  else console.warn(line);
}

/** 日志用 UA（长度在 logCaptcha 内截断）。 */
function userAgentOf(req: IncomingMessage): string {
  return String(req.headers["user-agent"] ?? "");
}

/** 客户端实例标识（诊断用，App 每 isolate 一个）。清洗 + 截断，防日志注入。 */
function clientIdOf(req: IncomingMessage): string {
  const cleaned = String(req.headers["x-rdsh-client-id"] ?? "").replace(/[^A-Za-z0-9._-]/g, "").slice(0, 32);
  return cleaned === "" ? "-" : cleaned;
}

/** refresh 结果落日志（journalctl 按 `rdsh-hub refresh:` 筛）。只记 token 的 SHA-256 前 8 位 + 长度，绝不记明文。 */
function logRefresh(
  meta: { ip: string; userAgent: string; clientId: string },
  info: { outcome: "invalid" | "grace"; reason?: string; userId: number | null; token: string; suspectedReuse?: boolean },
): void {
  const parts = [`route=refresh`, `outcome=${info.outcome}`, `ip=${meta.ip}`];
  if (info.reason !== undefined) parts.push(`reason=${info.reason}`);
  parts.push(`userId=${info.userId ?? "-"}`);
  parts.push(`clientId=${meta.clientId}`);
  parts.push(`token=${sha256(info.token).slice(0, 8)}/${info.token.length}`);
  if (info.suspectedReuse !== undefined) parts.push(`suspectedReuse=${info.suspectedReuse}`);
  if (meta.userAgent !== "") parts.push(`ua=${meta.userAgent.slice(0, 60)}`);
  const line = `rdsh-hub refresh: ${parts.join(" ")}`;
  if (info.outcome === "grace") console.log(line);
  else console.warn(line);
}

async function handleTotpLogin(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const body = await readJsonBody(req);
  if (body === null || typeof body.pendingToken !== "string" || typeof body.code !== "string") {
    writeError(res, 400, "BAD_REQUEST", "invalid body");
    return;
  }
  const result = await runtime.auth.verifyTotpLogin(body.pendingToken, body.code);
  if (result === null) {
    writeError(res, 401, "BAD_TOTP", "invalid or expired 2FA code");
    return;
  }
  const domain = cookieDomain(req, runtime);
  const cookies = [sessionCookie(result.tokens.accessToken, domain), refreshCookie(result.tokens.refreshToken, domain)];
  if (body.trustDevice === true) {
    // 用户勾选「记住此设备」→ 签发 30 天可信设备 cookie（同一次 TOTP 验证即信任）
    cookies.push(trustedDeviceCookie(runtime.auth.signTrustedDevice(result.userId)));
  }
  res.writeHead(200, { "content-type": "application/json", "set-cookie": cookies });
  res.end(JSON.stringify({ accessToken: result.tokens.accessToken, refreshToken: result.tokens.refreshToken, mustChangePassword: result.mustChangePassword }));
}

async function handleCaptchaChallenge(_req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const { token, question } = await createChallenge(runtime.store);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ token, question }));
}

async function handleResetRequest(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const ip = clientIp(req, runtime);
  const body = await readJsonBody(req);
  const channel = body?.channel ?? "email";
  let identifier: string | null;
  if (channel === "phone") identifier = normalizeCnPhone(typeof body?.identifier === "string" ? body.identifier : "");
  else identifier = normalizeEmailStr(typeof body?.identifier === "string" ? body.identifier : typeof body?.email === "string" ? body.email : "");
  if (identifier === null) {
    writeError(res, 400, "BAD_REQUEST", channel === "phone" ? "invalid phone (+86, 11 digits)" : "invalid email");
    return;
  }
  if (!(await verifyCaptchaBody(runtime, body, { route: "auth.reset", ip, userAgent: userAgentOf(req) }))) {
    writeError(res, 400, "BAD_CAPTCHA", "captcha failed");
    return;
  }
  if (channel === "phone") {
    const user = await runtime.store.getUserByPhone(identifier);
    if (user !== null && user.phoneVerified === 1) {
      await sendSmsCode(runtime, { purpose: "reset", phone: identifier, userId: user.id, ip });
    }
  } else {
    const user = await runtime.store.getUserByEmail(identifier);
    if (user !== null && user.emailVerified === 1) {
      await sendEmailCode(runtime, { purpose: "reset", email: identifier, userId: user.id, ip, lang: bodyLang(body) });
    }
  }
  // 统一响应（防枚举）：邮箱/手机号是否存在都返回 ok
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

async function handleResetConfirm(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const ip = clientIp(req, runtime);
  const body = await readJsonBody(req);
  const channel = body?.channel ?? "email";
  let identifier: string | null;
  if (channel === "phone") identifier = normalizeCnPhone(typeof body?.identifier === "string" ? body.identifier : "");
  else identifier = normalizeEmailStr(typeof body?.identifier === "string" ? body.identifier : typeof body?.email === "string" ? body.email : "");
  if (identifier === null || body === null || typeof body.code !== "string" || typeof body.newPassword !== "string" || body.newPassword.length < 8) {
    writeError(res, 400, "BAD_REQUEST", "invalid body (newPassword must be >= 8 chars)");
    return;
  }
  const user = channel === "phone" ? await runtime.store.getUserByPhone(identifier) : await runtime.store.getUserByEmail(identifier);
  if (user === null) {
    writeError(res, 400, "BAD_RESET", "invalid or expired reset code");
    return;
  }
  const ok = channel === "phone" ? await verifySmsCode(runtime.store, identifier, "reset", body.code) : await verifyEmailCode(runtime.store, identifier, "reset", body.code);
  if (!ok) {
    writeError(res, 400, "BAD_RESET", "invalid or expired reset code");
    return;
  }
  await runtime.store.setPassword(user.id, await hashPassword(body.newPassword));
  await runtime.store.revokeAllRefreshForUser(user.id, "password_change");
  await runtime.store.recordAudit(user.id, "password.reset", {}, ip);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, message: "password reset; all sessions revoked" }));
}

async function handleBindEmail(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  const email = normalEmail(body);
  if (email === null) {
    writeError(res, 400, "BAD_REQUEST", "invalid email");
    return;
  }
  const recentUnbind = await runtime.store.listAudit({ userId: auth.userId, event: "email.unbind", since: Date.now() - UNBIND_LOCK_MS });
  if (recentUnbind.length > 0) {
    writeError(res, 429, "UNBIND_COOLDOWN", "recently unbound; retry later", UNBIND_LOCK_MS - (Date.now() - recentUnbind[0]!.createdAt));
    return;
  }
  const r = await sendEmailCode(runtime, { purpose: "verify", email, userId: auth.userId, ip: clientIp(req, runtime), lang: bodyLang(body) });
  if (r === "disabled") writeError(res, 400, "EMAIL_DISABLED", "email service not configured");
  else if (r === "limited" || r === "resend") writeError(res, 429, "RATE_LIMITED", r === "resend" ? "resend too soon" : "too many requests");
  else {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  }
}

async function handleVerifyEmail(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  const email = normalEmail(body);
  if (email === null || body === null || typeof body.code !== "string") {
    writeError(res, 400, "BAD_REQUEST", "invalid body");
    return;
  }
  if (!await verifyEmailCode(runtime.store, email, "verify", body.code)) {
    writeError(res, 400, "BAD_CODE", "invalid or expired code");
    return;
  }
  await runtime.store.setEmail(auth.userId, email);
  await runtime.store.setEmailVerified(auth.userId);
  await runtime.store.recordAudit(auth.userId, "email.verified", { email }, clientIp(req, runtime));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

/** 计算「排除某一种方式后」剩余的非密码登录方式数（已验证邮箱/已验证手机/微信/苹果）。
 *  密码不计入（可遗忘）；未验证邮箱/手机不计入（不能用于找回/登录）。 */
export function countOtherLoginMethods(user: UserRow, exclude: "email" | "phone" | "wechat" | "apple"): number {
  let n = 0;
  if (exclude !== "email" && user.email !== null && user.emailVerified === 1) n++;
  if (exclude !== "phone" && user.phone !== null && user.phoneVerified === 1) n++;
  if (exclude !== "wechat" && (user.wxwebOpenid !== null || user.wxappOpenid !== null)) n++;
  if (exclude !== "apple" && user.appleSub !== null) n++;
  return n;
}

async function handleUnbindEmail(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const user = await runtime.store.getUserById(auth.userId);
  if (user !== null && countOtherLoginMethods(user, "email") === 0) {
    writeError(res, 409, "LAST_LOGIN_METHOD", "must keep at least one login method");
    return;
  }
  await runtime.store.clearEmail(auth.userId);
  await runtime.store.recordAudit(auth.userId, "email.unbind", {}, clientIp(req, runtime));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

/** 绑定/换绑手机号：发短信码（sms 关闭 → 不可用）。 */
async function handleBindPhone(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  const phone = normalizeCnPhone(typeof body?.phone === "string" ? body.phone : "");
  if (phone === null) {
    writeError(res, 400, "BAD_REQUEST", "invalid phone (+86, 11 digits)");
    return;
  }
  const taken = await runtime.store.getUserByPhone(phone);
  if (taken !== null && taken.id !== auth.userId) {
    writeError(res, 409, "ALREADY_EXISTS", "phone already bound to another account");
    return;
  }
  const recentUnbind = await runtime.store.listAudit({ userId: auth.userId, event: "phone.unbind", since: Date.now() - UNBIND_LOCK_MS });
  if (recentUnbind.length > 0) {
    writeError(res, 429, "UNBIND_COOLDOWN", "recently unbound; retry later", UNBIND_LOCK_MS - (Date.now() - recentUnbind[0]!.createdAt));
    return;
  }
  const r = await sendSmsCode(runtime, { purpose: "verify", phone, userId: auth.userId, ip: clientIp(req, runtime) });
  if (r === "disabled") writeError(res, 400, "SMS_DISABLED", "sms service not configured");
  else if (r === "limited" || r === "resend") writeError(res, 429, "RATE_LIMITED", r === "resend" ? "resend too soon" : "too many requests");
  else {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  }
}

/** 验证手机号 → 落库（phone + verified）。 */
async function handleVerifyPhone(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  const phone = normalizeCnPhone(typeof body?.phone === "string" ? body.phone : "");
  if (phone === null || body === null || typeof body.code !== "string") {
    writeError(res, 400, "BAD_REQUEST", "invalid body");
    return;
  }
  if (!await verifySmsCode(runtime.store, phone, "verify", body.code)) {
    writeError(res, 400, "BAD_CODE", "invalid or expired code");
    return;
  }
  await runtime.store.setPhone(auth.userId, phone);
  await runtime.store.setPhoneVerified(auth.userId);
  await runtime.store.recordAudit(auth.userId, "phone.verified", { phone }, clientIp(req, runtime));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

async function handleUnbindPhone(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const user = await runtime.store.getUserById(auth.userId);
  if (user !== null && countOtherLoginMethods(user, "phone") === 0) {
    writeError(res, 409, "LAST_LOGIN_METHOD", "must keep at least one login method");
    return;
  }
  await runtime.store.clearPhone(auth.userId);
  await runtime.store.recordAudit(auth.userId, "phone.unbind", {}, clientIp(req, runtime));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

/** 解绑微信：清网站应用 + 移动应用 openid + unionid + 昵称头像。 */
async function handleUnbindWechat(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const user = await runtime.store.getUserById(auth.userId);
  if (user !== null && countOtherLoginMethods(user, "wechat") === 0) {
    writeError(res, 409, "LAST_LOGIN_METHOD", "must keep at least one login method");
    return;
  }
  await runtime.store.clearWechat(auth.userId);
  await runtime.store.recordAudit(auth.userId, "wechat.unbind", {}, clientIp(req, runtime));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

/** 解绑 Apple：吊销令牌（尽力）→ 清 sub/email/姓名 → 删令牌。 */
async function handleUnbindApple(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const user = await runtime.store.getUserById(auth.userId);
  if (user !== null && countOtherLoginMethods(user, "apple") === 0) {
    writeError(res, 409, "LAST_LOGIN_METHOD", "must keep at least one login method");
    return;
  }
  const appleCfg = appleLoginConfig(runtime);
  if (appleCfg !== null) {
    const atok = await runtime.store.getAppleTokens(auth.userId);
    if (atok !== null && atok.refreshTokenEnc !== null) {
      const refreshToken = decryptToken(atok.refreshTokenEnc, appleCfg.tokenEncKey);
      if (refreshToken !== null) {
        try {
          const key = await loadApplePrivateKey(appleCfg.privateKeyPath);
          const clientSecret = makeAppleClientSecret({ teamId: appleCfg.teamId, keyId: appleCfg.keyId, clientId: appleCfg.clientId, privateKeyPem: key, nowMs: Date.now() });
          await revokeAppleToken(refreshToken, { clientId: appleCfg.clientId, clientSecret, fetchImpl: fetch });
        } catch {
          // 吊销失败不阻断解绑
        }
      }
    }
  }
  await runtime.store.clearApple(auth.userId);
  await runtime.store.recordAudit(auth.userId, "apple.unbind", {}, clientIp(req, runtime));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

// ---- 08-saas：计费 / 订阅 / 账号删除（S2）----

/** 日历月顺延：1月31 → 2月28/29，1月15 → 2月15（对齐商店「按月订阅」语义）。 */
export function addMonths(ts: number, months: number): number {
  const d = new Date(ts);
  const day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + months);
  const daysInTarget = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, daysInTarget));
  return d.getTime();
}

/** 激活订阅：建订阅行 + plan_status=subscribed + 到期时间；并发放首月赠点（R12）。
 * 到期顺延：已有有效订阅时从「当前到期时间」起算，避免重复购买同档被重置（review P2-2）。 */
async function activateSubscription(runtime: HubRuntime, userId: number, plan: PlanSpec): Promise<void> {
  const user = await runtime.store.getUserById(userId);
  // 专属账号（internal）完全免计费：不建订阅行、不发赠点、不改 plan。
  if (user?.planStatus === "internal") {
    return;
  }
  const now = Date.now();
  const base = Math.max(now, user?.planExpiresAt ?? 0);
  const expiresAt = addMonths(base, plan.intervalMonths);
  const sub = await runtime.store.createSubscription(userId, plan.id, now, expiresAt);
  await runtime.store.setPlan(userId, "subscribed", expiresAt);
  // R12：订阅成功即发首月赠点（幂等键含订阅行 id，一次性/手工订阅各发一次）。
  if ((plan.bonusCredits ?? 0) > 0) {
    await grantSubscriptionBonus(runtime.store, userId, plan.bonusCredits ?? 0, `sub:${sub.id}`);
  }
}

/** 取 unicpay 客户端；未配置时返回 null。 */
function getUnicpayClient(runtime: HubRuntime): UnicPayClient | null {
  const cfg = runtime.config.billing?.unicpay;
  return cfg === undefined ? null : new UnicPayClient(cfg);
}

/** RFC3339 字符串 → 毫秒时间戳；无效/缺省返回 null。 */
function parseRfc3339Ms(v: unknown): number | null {
  if (typeof v !== "string" || v === "") return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

/** A 类下单代理：登录态下单 → unicpay initiate + prepay → 返回支付参数（SDK `pay()` 用）。 */
async function handleUnicpayInitiate(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const client = getUnicpayClient(runtime);
  if (client === null) {
    writeError(res, 404, "NOT_CONFIGURED", "unicpay not configured");
    return;
  }
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  if (body === null) {
    writeError(res, 400, "BAD_REQUEST", "invalid JSON");
    return;
  }
  const goodsId = typeof body.goodsId === "string" ? body.goodsId : "";
  const plan = (runtime.config.billing?.plans ?? []).find((p) => p.id === goodsId);
  // A 类代理同时服务**订阅**与**点数档位**：App 的微信充值（shop_page → payWechat）也走这里，
  // 原先只认 plans ⇒ 买点数档位必然 "unknown goodsId"（2026-10-14 真机发现）。
  // id 不会跨段重复（配置校验保证），故两个列表不会同时命中。
  const credit = plan === undefined ? creditProductById(creditProductsOf(runtime), goodsId) : undefined;
  if (plan === undefined && credit === undefined) {
    writeError(res, 400, "BAD_REQUEST", "unknown goodsId");
    return;
  }
  // 订阅 = subscription（周期）；点数档位 = 一次性 payment（与 `/api/credits/recharge` 一致）。
  const orderType = plan !== undefined ? "subscription" : "payment";
  const goods = plan ?? credit!;
  // scene：App 微信唤起（app）；portal 网页扫码（native/h5）；微信内（jsapi）。缺省 app。
  const sceneRaw = typeof body.scene === "string" ? body.scene : "app";
  if (sceneRaw !== "app" && sceneRaw !== "native" && sceneRaw !== "miniapp" && sceneRaw !== "alipay" && sceneRaw !== "h5" && sceneRaw !== "jsapi") {
    writeError(res, 400, "BAD_REQUEST", "unknown scene");
    return;
  }
  const scene = sceneRaw as "app" | "native" | "miniapp" | "alipay" | "h5" | "jsapi";
  // h5/jsapi：h5 传 payer_client_ip；jsapi 传公众号 openid（OAuth 换取，见 handleWechatOauthCallback）
  let openid: string | undefined;
  let clientIpForPay: string | undefined;
  if (scene === "jsapi") {
    const oid = readOpenidCookie(req, runtime);
    if (oid === null || oid.userId !== auth.userId) {
      writeError(res, 400, "JSAPI_OPENID_REQUIRED", "jsapi payment requires wechat oauth openid");
      return;
    }
    openid = oid.openid;
  } else if (scene === "h5") {
    clientIpForPay = clientIp(req, runtime);
  }
  const appOrderId = randomUUID().replaceAll("-", "");
  await runtime.store.createOrder(appOrderId, auth.userId, goods.id, goods.priceCny);

  const initiated = await client.initiate({
    scene,
    appOrderId,
    goodsId: goods.id,
    orderType,
    userId: String(auth.userId),
  });
  if (initiated.status !== 200) {
    writeUnicpayUpstreamError(res, initiated.status, initiated.data, "UPSTREAM_ERROR");
    return;
  }
  const initiatedData = initiated.data as Record<string, unknown>;
  const ticketRaw = initiatedData.ticket;
  const ticket = typeof ticketRaw === "string" ? ticketRaw : "";
  if (ticket === "") {
    writeError(res, 502, "UPSTREAM_ERROR", "unicpay initiate returned no ticket");
    return;
  }
  // 34-payment-order-check：落库查单凭据（ticket 查单、paymentId 作补发幂等键，与 webhook 一致）。
  // paymentId 必须与 webhook 严格同源（平台 paymentId）；缺失时不落库、直接报错，绝不回落 appOrderId（否则幂等键分叉）。
  const paymentIdRaw = initiatedData.paymentId;
  if (typeof paymentIdRaw !== "string" || paymentIdRaw === "") {
    writeError(res, 502, "UPSTREAM_ERROR", "unicpay initiate returned no paymentId");
    return;
  }
  await runtime.store.setOrderUnicpayRefs(appOrderId, ticket, paymentIdRaw);
  const prepaid = await client.prepay(ticket, openid !== undefined ? { openid } : clientIpForPay !== undefined ? { clientIp: clientIpForPay } : undefined);
  if (prepaid.status !== 200) {
    writeUnicpayUpstreamError(res, prepaid.status, prepaid.data, "UPSTREAM_ERROR");
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  // 35-wechat-scan-pay：回传 ticket 供 SDK payNative 扫码（凭 ticket 查单，仅回传给下单本人）。
  res.end(JSON.stringify({ appOrderId, ticket, payParams: prepaid.data }));
}

/** prepay 代理（重取支付参数，登录态）。 */
async function handleUnicpayPrepay(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const client = getUnicpayClient(runtime);
  if (client === null) {
    writeError(res, 404, "NOT_CONFIGURED", "unicpay not configured");
    return;
  }
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  const ticket = body !== null && typeof body.ticket === "string" ? body.ticket : "";
  if (ticket === "") {
    writeError(res, 400, "BAD_REQUEST", "ticket required");
    return;
  }
  // 注：本端点只做无场景参数的原样重发（native/app/miniapp）；h5/jsapi 重取需带 openid/clientIp，
  // 当前无调用方用它做 h5/jsapi（portal 直接用 initiate 返回的 payParams），故不扩展（feature 36 观察项）。
  const prepaid = await client.prepay(ticket);
  if (prepaid.status !== 200) {
    writeUnicpayUpstreamError(res, prepaid.status, prepaid.data, "UPSTREAM_ERROR");
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(prepaid.data));
}

/** B 类（商店）校验代签代理：SDK 把收据 POST 到这里，hub 验登录态后补 HMAC 转发 unicpay。 */
async function handleUnicpayStoreVerify(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const client = getUnicpayClient(runtime);
  if (client === null) {
    writeError(res, 404, "NOT_CONFIGURED", "unicpay not configured");
    return;
  }
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  if (body === null) {
    writeError(res, 400, "BAD_REQUEST", "invalid JSON");
    return;
  }
  const store = typeof body.store === "string" ? body.store : "";
  const storeProductId = typeof body.storeProductId === "string" ? body.storeProductId : "";
  const receipt = typeof body.receipt === "string" ? body.receipt : "";
  // `store` is the unicpay platform's store identifier (apple/google/huawei/amazon/…);
  // the authoritative set lives in the platform. The hub only enforces shape and
  // passes it through, so adding a store on the platform needs no hub change.
  if (!/^[a-z]{1,32}$/.test(store)) {
    writeError(res, 400, "BAD_REQUEST", "invalid store");
    return;
  }
  if (storeProductId === "" || receipt === "") {
    writeError(res, 400, "BAD_REQUEST", "storeProductId and receipt required");
    return;
  }
  // userId 用鉴权结果（authoritative，改用不可变 users.id），不信任客户端声称的 body.userId。
  // 平台已废弃 environment 字段（H6a：不再转发）。
  const result = await client.storeVerify({
    userId: String(auth.userId),
    store,
    storeProductId,
    receipt,
  });
  if (result.status !== 200) {
    writeUnicpayUpstreamError(res, result.status, result.data, "UPSTREAM_ERROR");
    return;
  }
  const data = result.data as Record<string, unknown>;
  const purchase = typeof data.purchase === "string" ? data.purchase : "";
  const goodsType = typeof data.goodsType === "string" ? data.goodsType : "";
  const storeTransactionId = typeof data.storeTransactionId === "string" ? data.storeTransactionId : "";
  const goodsId = typeof data.goodsId === "string" ? data.goodsId : "";

  // 就地入账：平台在响应前已原子落 store_purchases + 入队 outbox（收据权威校验完成），
  // 这里用与 webhook store.purchase.succeeded 完全相同的幂等键 —— webhook 到达时同键 no-op，不双发。
  // fail-closed：无法入账（goodsId 未映射 / 缺 storeTransactionId）时不得回报 purchased，
  // 否则 SDK 会 finish/consume 收据而额度永远不到账。回 null → SDK 视为 transient 并保留收据。
  let purchaseForClient = purchase;
  if (purchase === "purchased" && goodsType === "consumable") {
    const product = creditProductById(creditProductsOf(runtime), goodsId);
    if (product !== undefined && storeTransactionId !== "") {
      await creditRecharge(runtime.store, auth.userId, product.credits * CREDITS_MICRO_PER_CREDIT, {
        sourceType: store,
        sourceId: storeTransactionId,
        idempotencyKey: `${store}:${storeTransactionId}`,
      });
    } else {
      await runtime.store.recordAudit(auth.userId, "billing.unicpay.store_unknown_goods", { goodsId, store, storeTransactionId }, clientIp(req, runtime));
      console.error(`[unicpay] store_verify cannot credit: goodsId=${goodsId} tx=${storeTransactionId} store=${store}`);
      purchaseForClient = "";
    }
  } else if (purchase === "purchased" && goodsType === "subscription") {
    // 订阅即时落库（fix 20261126）：只在平台返回 subscription 事实时走此分支，避免依赖异步 webhook。
    const rawSub = data.subscription;
    if (typeof rawSub !== "object" || rawSub === null) {
      // 旧平台（无 subscription）→ 回落现状：权益仍等 webhook，不阻塞购买。
      await runtime.store.recordAudit(auth.userId, "billing.unicpay.store_verify_subscription",
        { goodsId, store, storeTransactionId, applied: false, reason: "legacy_response" }, clientIp(req, runtime));
    } else {
      const sub = parseStoreVerifySubscription(rawSub);
      if (sub === null) {
        // 事实不完整/异常（缺 id / status 非 active / expiresAt 无效）→ fail-closed。
        await runtime.store.recordAudit(auth.userId, "billing.unicpay.store_verify_subscription",
          { goodsId, store, storeTransactionId, applied: false, reason: "invalid_subscription_facts" }, clientIp(req, runtime));
        purchaseForClient = "";
      } else {
        const r = await applySubscriptionLifecycle(runtime, {
          userId: auth.userId,
          goodsId,
          subscriptionId: sub.id,
          status: sub.status,
          expiresAtMs: sub.expiresAtMs,
          willRenew: sub.willRenew,
          channel: store,
          eventType: "store.verify", // 与 renewed 同走赠点分支：verify 首购同步发首月赠点（幂等键与 webhook 共用，后到方 no-op）
        });
        // applied 以「生效结果」为准：r.ok 只排除 unknown_plan，revoked 终态 no-op 也返回 ok:true，
        // 若拿 r.ok 当 applied 会把「退款后被迟到的 verify」误记成已授予。status 记录生效值（r.status），非传入值。
        const applied = r.ok && r.status === "active" && r.exempt !== true;
        const reason = !r.ok ? r.reason : r.exempt ? "internal_exempt" : applied ? undefined : "stale_revoked";
        await runtime.store.recordAudit(auth.userId, "billing.unicpay.store_verify_subscription",
          { goodsId, store, storeTransactionId, subscriptionId: sub.id, status: r.ok ? r.status : undefined, expiresAt: sub.expiresAtMs, applied, reason }, clientIp(req, runtime));
        if (!r.ok) purchaseForClient = ""; // unknown plan ⇒ fail-closed：回 null 让 SDK 保留收据重试
      }
    }
  }

  // 映射 unicpay 响应 { goodsId, orderType, goodsType, purchase, subscription } → SDK 期望的 { purchase }（透传 goodsType 供客户端判定充值/订阅）。
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    purchase: purchaseForClient !== "" ? purchaseForClient : null,
    goodsType: goodsType !== "" ? goodsType : null,
  }));
}

/** 入站 webhook：验签 + 幂等 + 落订阅事实/入账；退款只记录 + 告警，不撤权益（req R5）。 */

/** 34-payment-order-check：把「平台已收款」落成本地入账（webhook 与主动查单共用）。
 *
 * 与 webhook 原逻辑**逐字等价**：订单必须 `created`、金额必须一致（分 vs 元），
 * 事务内 markOrderPaid + createPayment + 点数 creditRecharge / 订阅 activateSubscription。
 * 幂等由「created→paid 状态守卫」+ `unicpay:<paymentId>` 幂等键共同保证 ——
 * 与 webhook 并发、或用户连点，都只入账一次。
 */
async function deliverUnicpayPaidOrder(
  runtime: HubRuntime,
  order: OrderRow,
  paymentId: string,
  amountMinor: number | null,
  goodsType: string,
  channel: string,
  ip: string,
  rawPayload: string,
): Promise<{ ok: true } | { ok: false; reason: "not_created" | "amount_mismatch" }> {
  if (order.status !== "created") return { ok: false, reason: "not_created" };
  const expectedMinor = Math.round(order.amountCny * 100);
  if (amountMinor === null || amountMinor !== expectedMinor) {
    await runtime.store.recordAudit(order.userId, "billing.unicpay.payment_amount_mismatch", { paymentId, appOrderId: order.id, expectedMinor, amount: amountMinor }, ip);
    return { ok: false, reason: "amount_mismatch" };
  }
  // 事务：原子守卫「仅 created → paid」，并发（webhook/查单/连点）只一个成功，杜绝双发。
  const bonusHolder: { value: { channel: string; mult: number; baseCredits: number; deliveredCredits: number } | null } = { value: null };
  const notCreated = await runtime.store.withTransaction(async () => {
    if (!(await runtime.store.markOrderPaidIfCreated(order.id, "unicpay", paymentId))) {
      return true; // 未跃迁（无写发生），正常返回即回滚等价
    }
    await runtime.store.createPayment(randomUUID(), order.id, order.userId, "unicpay", paymentId, order.amountCny, Date.now(), rawPayload);
    // 充值判定以 goodsType 为准（契约：orderType 只有 payment/subscription，consumable 是商品类型）。
    // 保留 planId 前缀兜底：goodsType 缺失时不能静默丢单。
    const product = creditProductById(creditProductsOf(runtime), order.planId);
    if (goodsType === "consumable" || (goodsType === "" && product !== undefined)) {
      if (product !== undefined) {
        // 渠道加量：微信/支付宝等第三方支付渠道费低于应用商店，按 channelBonus 放大点数。
        const mult = runtime.config.billing?.channelBonus?.[channel] ?? 1;
        const credits = Math.round(product.credits * mult);
        bonusHolder.value = { channel, mult, baseCredits: product.credits, deliveredCredits: credits };
        await creditRecharge(runtime.store, order.userId, credits * CREDITS_MICRO_PER_CREDIT, {
          sourceType: "unicpay",
          sourceId: paymentId,
          idempotencyKey: `unicpay:${paymentId}`,
        });
      }
    } else {
      const plan = (runtime.config.billing?.plans ?? []).find((p) => p.id === order.planId);
      if (plan !== undefined) {
        await activateSubscription(runtime, order.userId, plan);
      }
    }
    return false;
  });
  if (notCreated) return { ok: false, reason: "not_created" };
  if (bonusHolder.value !== null) {
    const d = bonusHolder.value;
    await runtime.store.recordAudit(order.userId, "billing.unicpay.channel_bonus", { paymentId, appOrderId: order.id, channel: d.channel, multiplier: d.mult, baseCredits: d.baseCredits, deliveredCredits: d.deliveredCredits }, ip);
  }
  await runtime.store.recordAudit(order.userId, "billing.unicpay.payment", { paymentId, appOrderId: order.id }, ip);
  return { ok: true };
}

/** 订阅事实落库（webhook 与 store/verify 共用）：单一状态机，避免两份判定漂移。
 *
 * 前置条件：`userId` 已解析且存在、`subscriptionId` 非空、`expiresAtMs` 已解析且有效（调用方保证）。
 * 幂等：revoked 终态守卫 + 到期时间只 Math.max 延长 + 赠点键含 subscriptionId+expiresAt。
 * 注意：本函数只落订阅行 + setPlan，**不写 audit**——调用方各自写，审计事件名不同。
 */
type SubscriptionLifecycleResult =
  | { ok: true; planId: string; status: string; channel: string; exempt?: boolean }
  | { ok: false; reason: "unknown_plan" };

async function applySubscriptionLifecycle(
  runtime: HubRuntime,
  facts: {
    userId: number;
    goodsId: string;
    subscriptionId: string;
    status: string;
    expiresAtMs: number;
    willRenew: boolean;
    channel: string;
    eventType: string;
  },
): Promise<SubscriptionLifecycleResult> {
  const plan = (runtime.config.billing?.plans ?? []).find((p) => p.id === facts.goodsId);
  if (plan === undefined) {
    return { ok: false, reason: "unknown_plan" };
  }
  // 专属账号（internal）完全免计费：不落订阅行、不发赠点、不改 plan（仍回 ok，购买流程不报错）。
  const owner = await runtime.store.getUserById(facts.userId);
  if (owner?.planStatus === "internal") {
    return { ok: true, planId: plan.id, status: facts.status, channel: facts.channel, exempt: true };
  }
  const now = Date.now();
  // 幂等必须靠 DB 唯一约束 + 同事务读写：读、建/更、赠点、setPlan 全在一条事务内。
  // 并发同 subscriptionId 的请求，insert 冲突方回落为「读既有行 + 更新」（unique(subscription_id) 兜底），不双写。
  return await runtime.store.withTransaction(async () => {
    let existing = await runtime.store.getSubscriptionBySubscriptionId(facts.subscriptionId);
    let created = false;
    if (existing === null) {
      const res = await runtime.store.createSubscriptionIfAbsent(
        facts.userId, plan.id, now, facts.expiresAtMs, now,
        { channel: facts.channel, subscriptionId: facts.subscriptionId, willRenew: facts.willRenew },
      );
      existing = res.row;
      created = res.created;
    }
    // H6b 乱序守卫：revoked 对同一 subscriptionId 是终态（再购买会新建 subscriptionId），
    // 任何迟到的非 revoked 事件（active/grace/expired）整条忽略，不改订阅行、不改 plan。
    // 其余更新到期时间只延长（防旧 renewed 把 expires_at 改短）。
    const staleRevival = existing !== null && existing.status === "revoked" && facts.status !== "revoked";
    const nextStatus = staleRevival ? "revoked" : facts.status;
    const nextExpiresAt = Math.max(existing.expiresAt, facts.expiresAtMs);
    // created 时行刚以 facts.expiresAtMs + status='active' 写入，无需再更；非 created（含并发冲突回落）走更新。
    if (!created && !staleRevival) {
      // 同一订阅实体：续订/宽限/到期/换档复用同一行，更新档位、状态与渠道权威到期。
      await runtime.store.updateSubscriptionBySubscriptionId(facts.subscriptionId, plan.id, nextStatus, nextExpiresAt, facts.willRenew);
    }
    // R12 赠点事件化：`subscription.renewed` 与 `store.verify` 都代表「平台报此订阅 active」——首购与续订都发当周期赠点
    // （幂等键含 subscriptionId+expiresAt，verify 与 webhook 共用同一键，后到方 no-op）；只有「周期真正延长」才 carryOver，
    // 防止首购赠点被后到的 renewed 错位到 carried。升级换档补发差额。契约（03-webhook.md）无 `subscription.started`，已删死分支。
    if (!staleRevival && (plan.bonusCredits ?? 0) > 0) {
      if (facts.eventType === "subscription.renewed" || facts.eventType === "store.verify") {
        if (nextExpiresAt > existing.expiresAt) {
          await carryOverUserBonus(runtime.store, facts.userId, `sub:${facts.subscriptionId}:${nextExpiresAt}`);
        }
        await grantSubscriptionBonus(runtime.store, facts.userId, plan.bonusCredits ?? 0, `sub:${facts.subscriptionId}:${nextExpiresAt}`);
      } else if (facts.eventType === "subscription.changed") {
        // 换档补差额（B）：升级正差额整额补发；降档不扣回。旧档取自订阅行 plan_id（首写无旧档）。
        const oldPlan = created ? undefined : (runtime.config.billing?.plans ?? []).find((p) => p.id === existing.planId);
        const diff = (plan.bonusCredits ?? 0) - (oldPlan?.bonusCredits ?? 0);
        if (diff > 0) {
          await grantSubscriptionBonus(runtime.store, facts.userId, diff, `sub:${facts.subscriptionId}:${nextExpiresAt}:change`);
        }
      }
    }
    if (nextStatus === "active" || nextStatus === "grace") {
      await runtime.store.setPlan(facts.userId, "subscribed", nextExpiresAt);
    } else if (nextStatus === "expired") {
      // R4：到期不再写 NULL（会提权）；交状态机——置 grace（+graceDays），sweepBilling 在宽限期结束降到 free。
      const graceDays = runtime.config.billing?.graceDays ?? BILLING_DEFAULTS.graceDays;
      await runtime.store.setPlan(facts.userId, "grace", now + graceDays * 24 * 3600 * 1000);
    }
    // revoked / refunded / staleRevival：只记录，不撤权益
    return { ok: true, planId: plan.id, status: nextStatus, channel: facts.channel };
  });
}

/** 解析 store/verify 响应里的订阅事实；任一必需字段缺失/异常返回 null（fail-closed，不落行）。 */
function parseStoreVerifySubscription(v: unknown): { id: string; status: string; expiresAtMs: number; willRenew: boolean } | null {
  if (typeof v !== "object" || v === null) return null;
  const sub = v as Record<string, unknown>;
  const id = typeof sub.id === "string" ? sub.id : "";
  const status = typeof sub.status === "string" ? sub.status : "";
  // 首写仅 active：verify 的 `purchased` 语义下平台必回 active；非 active 视为异常
  // （createSubscription 硬编码 status='active'，非 active 首写会落错状态）。
  if (id === "" || status !== "active") return null;
  const expiresAtMs = parseRfc3339Ms(sub.expiresAt);
  // expiresAt 缺失/零值/早于 now 视为异常（零值 time.Time 会序列成 0001-01-01…）。
  if (expiresAtMs === null || expiresAtMs <= Date.now()) return null;
  return { id, status, expiresAtMs, willRenew: sub.willRenew === true };
}

async function handleUnicpayWebhook(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const cfg = runtime.config.billing?.unicpay;
  if (cfg === undefined) {
    writeError(res, 404, "NOT_CONFIGURED", "unicpay not configured");
    return;
  }
  const rawBody = await readRawBody(req);
  const ts = req.headers["x-webhook-timestamp"];
  const nonce = req.headers["x-webhook-nonce"];
  const sig = req.headers["x-webhook-signature"];
  if (typeof ts !== "string" || typeof nonce !== "string" || typeof sig !== "string" ||
      !verifyWebhookSignature(cfg.webhookSecret, ts, nonce, rawBody, sig)) {
    writeError(res, 401, "BAD_SIGNATURE", "webhook signature verification failed");
    return;
  }
  // H3：校验时间戳新鲜度（±5 分钟）。签名只覆盖 ts.nonce.body，不含新鲜度，故必须显式拒绝陈旧请求以防重放。
  const tsSeconds = Number(ts);
  if (!Number.isFinite(tsSeconds) || Math.abs(Date.now() / 1000 - tsSeconds) > 300) {
    writeError(res, 401, "BAD_SIGNATURE", "webhook timestamp is stale");
    return;
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    writeError(res, 400, "BAD_REQUEST", "invalid JSON");
    return;
  }
  const eventType = typeof body.eventType === "string" ? body.eventType : "";
  const ip = clientIp(req, runtime);

  if (eventType.startsWith("subscription.")) {
    const subscriptionId = typeof body.subscriptionId === "string" ? body.subscriptionId : "";
    const userIdRaw = typeof body.userId === "string" ? body.userId : "";
    if (subscriptionId === "" || userIdRaw === "") {
      writeError(res, 400, "BAD_REQUEST", "subscriptionId and userId required");
      return;
    }
    const userIdNum = Number(userIdRaw);
    const user = Number.isInteger(userIdNum) && userIdNum > 0 ? await runtime.store.getUserById(userIdNum) : null;
    if (user === null) {
      // H5：未知用户不再 4xx（环境差异/DB 重建/用户已删等重试无效），改 ack + 审计，避免平台 6 次重试→死信告警。
      await runtime.store.recordAudit(null, "billing.unicpay.subscription_unknown_user", { eventType, subscriptionId, userId: userIdRaw }, ip);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ignored: "unknown userId" }));
      return;
    }
    const goodsId = typeof body.goodsId === "string" ? body.goodsId : "";
    const lifecycle = await applySubscriptionLifecycle(runtime, {
      userId: user.id,
      goodsId,
      subscriptionId,
      status: typeof body.status === "string" ? body.status : "active",
      expiresAtMs: parseRfc3339Ms(body.expiresAt) ?? Date.now(),
      willRenew: body.willRenew === true,
      channel: typeof body.store === "string" ? body.store : "unicpay",
      eventType,
    });
    if (!lifecycle.ok) {
      // fail-closed：未知 planId（目录漂移）不得授予订阅权益（否则「已付费、0 hosts」）。
      // 非 2xx 让平台重试，配置修复后同一事件自动授予。
      await runtime.store.recordAudit(user.id, "billing.unicpay.subscription_unknown_plan", { eventType, goodsId, subscriptionId }, ip);
      console.error(`[unicpay] ${eventType} unknown planId=${goodsId} subscriptionId=${subscriptionId} userId=${user.id}`);
      writeError(res, 503, "UNKNOWN_PLAN", "unknown subscription planId; retry after catalog sync");
      return;
    }
    await runtime.store.recordAudit(user.id, "billing.unicpay.subscription", { eventType, subscriptionId, status: lifecycle.status, channel: lifecycle.channel }, ip);
  } else if (eventType === "payment.succeeded") {
    const paymentId = typeof body.paymentId === "string" ? body.paymentId : "";
    const appOrderId = typeof body.appOrderId === "string" ? body.appOrderId : "";
    if (paymentId === "" || appOrderId === "") {
      writeError(res, 400, "BAD_REQUEST", "paymentId and appOrderId required");
      return;
    }
    if (await runtime.store.getPaymentByChannelOrderId("unicpay", paymentId) !== null) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, duplicate: true }));
      return;
    }
    const order = await runtime.store.getOrder(appOrderId);
    if (order === null) {
      // H5：未知订单 ack 化（环境差异/DB 重建等重试无效），改 200 + 审计，避免死信告警。
      await runtime.store.recordAudit(null, "billing.unicpay.payment_unknown_order", { paymentId, appOrderId }, ip);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ignored: "unknown or closed order" }));
      return;
    }
    // H4/H5/入账 全部收敛进 deliverUnicpayPaidOrder（与主动查单补发共用同一段、同一幂等键）。
    const amountMinor = typeof body.amount === "number" ? body.amount : null;
    const goodsType = typeof body.goodsType === "string" ? body.goodsType : "";
    const channel = typeof body.channel === "string" ? body.channel : "";
    const result = await deliverUnicpayPaidOrder(runtime, order, paymentId, amountMinor, goodsType, channel, ip, rawBody);
    if (!result.ok) {
      if (result.reason === "amount_mismatch") {
        writeError(res, 422, "AMOUNT_MISMATCH", "amount does not match the order");
      } else {
        // not_created：已被并发 webhook/查单处理过，或订单已关闭 → ack（幂等）
        await runtime.store.recordAudit(null, "billing.unicpay.payment_unknown_order", { paymentId, appOrderId }, ip);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, ignored: "unknown or closed order" }));
      }
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  } else if (eventType === "payment.refunded") {
    const paymentId = typeof body.paymentId === "string" ? body.paymentId : "";
    const refundOrderId = typeof body.appOrderId === "string" ? body.appOrderId : "";
    // 点数订单退款：冲正 purchased 桶（幂等键 = refund:unicpay:paymentId）
    if (refundOrderId !== "") {
      const refundOrder = await runtime.store.getOrder(refundOrderId);
      if (refundOrder !== null) {
        const refundProduct = creditProductById(creditProductsOf(runtime), refundOrder.planId);
        // 点数订单退款：反查原入账流水为「冲正金额」的唯一依据（含渠道加量，与入账严格一致）。
        if (refundProduct !== undefined) {
          const rechargeLedger = await runtime.store.getCreditLedgerByIdempotencyKey(`unicpay:${paymentId}`);
          if (rechargeLedger === null) {
            // 原入账未到（乱序：refunded 先于 succeeded，或订单尚未支付）→ 非 2xx 退避重试，等 succeeded 到达后再冲正。
            await runtime.store.recordAudit(null, "billing.unicpay.refund_before_recharge", { paymentId, appOrderId: body.appOrderId ?? null }, ip);
            writeError(res, 503, "RECHARGE_NOT_FOUND", "refund arrived before recharge; retry later");
            return;
          }
          if (refundOrder.status === "paid") {
            // 按**实际到账金额**冲正（而非基础档），杜绝「880 入账、800 冲正」的点数泄漏。
            await creditRefund(runtime.store, refundOrder.userId, Math.abs(rechargeLedger.delta), {
              platform: "unicpay",
              transactionId: paymentId,
            });
            await runtime.store.markOrderRefunded(refundOrderId);
          }
        }
      }
    }
    await runtime.store.recordAudit(null, "billing.unicpay.refunded", { paymentId, appOrderId: body.appOrderId ?? null }, ip);
    console.error(`[unicpay] refunded: paymentId=${paymentId} appOrderId=${String(body.appOrderId ?? "")}`);
  } else if (eventType === "store.purchase.succeeded" || eventType === "store.purchase.refunded" || eventType === "store.purchase.revoked") {
    // B 类一次性商品（consumable 充值 / non_consumable 买断）事件：succeeded → 入账；refunded/revoked → 冲正。
    const store = typeof body.store === "string" ? body.store : "";
    const storeTransactionId = typeof body.storeTransactionId === "string" ? body.storeTransactionId : "";
    const goodsType = typeof body.goodsType === "string" ? body.goodsType : "";
    const goodsId = typeof body.goodsId === "string" ? body.goodsId : "";
    const userIdRaw = typeof body.userId === "string" ? body.userId : "";
    // 非充值（non_consumable 买断）本期不处理 → ack（避免死信告警）。
    if (goodsType !== "consumable") {
      await runtime.store.recordAudit(null, "billing.unicpay.store_ignored", { eventType, goodsType, goodsId }, ip);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ignored: `goodsType=${goodsType || "(none)"}` }));
      return;
    }
    if (store === "" || storeTransactionId === "" || goodsId === "") {
      writeError(res, 400, "BAD_REQUEST", "store, storeTransactionId and goodsId required");
      return;
    }
    const userIdNum = Number(userIdRaw);
    const user = Number.isInteger(userIdNum) && userIdNum > 0 ? await runtime.store.getUserById(userIdNum) : null;
    if (user === null) {
      await runtime.store.recordAudit(null, "billing.unicpay.store_unknown_user", { eventType, storeTransactionId, userId: userIdRaw }, ip);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ignored: "unknown userId" }));
      return;
    }
    const userId = user.id;
    if (eventType === "store.purchase.succeeded") {
      // fail-closed：无法入账（goodsId 未映射）时不能 ack（ack 后平台不再重投，
      // 额度永久丢失）。非 2xx 让 outbox 退避重试，配置修复后同一事件自动补入账。
      const product = creditProductById(creditProductsOf(runtime), goodsId);
      if (product === undefined) {
        await runtime.store.recordAudit(userId, "billing.unicpay.store_unknown_goods", { eventType, goodsId, storeTransactionId }, ip);
        console.error(`[unicpay] ${eventType} unknown goodsId=${goodsId} store=${store} tx=${storeTransactionId} userId=${userId}`);
        writeError(res, 503, "UNKNOWN_GOODS", "unknown goodsId; retry after catalog sync");
        return;
      }
      // 入账 purchased 桶（幂等键 = store + storeTransactionId，即 apple:<transactionId> / google:<purchaseToken>）。
      await creditRecharge(runtime.store, userId, product.credits * CREDITS_MICRO_PER_CREDIT, {
        sourceType: store,
        sourceId: storeTransactionId,
        idempotencyKey: `${store}:${storeTransactionId}`,
      });
    } else {
      // refunded / revoked → 冲正 purchased 桶（幂等键 = refund:<store>:<storeTransactionId>）。
      // 冲正只依赖原入账流水，不依赖当前目录：档位下架后仍应能按原 delta 退款。
      // 反查原入账：webhook 两条独立投递，refunded 可能先于 succeeded 到达，乱序会冲成负余额。
      const rechargeLedger = await runtime.store.getCreditLedgerByIdempotencyKey(`${store}:${storeTransactionId}`);
      if (rechargeLedger === null) {
        // 原入账未到 → 非 2xx 让平台退避重试（等 succeeded 到达后再冲正）。
        await runtime.store.recordAudit(userId, "billing.unicpay.store_refund_before_recharge", { eventType, goodsId, store, storeTransactionId }, ip);
        writeError(res, 503, "RECHARGE_NOT_FOUND", "refund arrived before recharge; retry later");
        return;
      }
      await creditRefund(runtime.store, userId, Math.abs(rechargeLedger.delta), {
        platform: store,
        transactionId: storeTransactionId,
      });
      // 退款/撤销告警（与 A 类 payment.refunded 对齐，供运维对账）。
      console.error(`[unicpay] ${eventType}: store=${store} storeTransactionId=${storeTransactionId} goodsId=${goodsId} userId=${userId}`);
    }
    await runtime.store.recordAudit(userId, `billing.unicpay.${eventType}`, { goodsId, store, storeTransactionId }, ip);
  } else {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, ignored: eventType }));
    return;
  }

  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

function handleBillingPlans(_req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ plans: runtime.config.billing?.plans ?? [] }));
}

/** 校验站内相对重定向路径（防开放重定向）。 */
function safeRedirect(p: unknown): string | null {
  if (typeof p !== "string" || !p.startsWith("/") || p.startsWith("//")) return null;
  return p;
}

/** 读取并校验 jsapi openid 短期签名 Cookie（校验签名并返回绑定的 userId + openid）。 */
function readOpenidCookie(req: IncomingMessage, runtime: HubRuntime): { userId: number; openid: string } | null {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[OPENID_COOKIE];
  if (typeof token !== "string" || token === "") return null;
  return runtime.auth.verifyOpenidToken(token);
}

/** 组装微信 OAuth 授权 URL（回调固定 /api/wechat/oauth/callback，origin 取自 billing.wechatOauth.baseUrl）。 */
function wechatOauthUrl(cfg: { appid: string; baseUrl: string }, redirect: string): string {
  const redirectUri = encodeURIComponent(`${cfg.baseUrl.replace(/\/+$/, "")}/api/wechat/oauth/callback`);
  const state = encodeURIComponent(redirect);
  return `https://open.weixin.qq.com/connect/oauth2/authorize?appid=${cfg.appid}&redirect_uri=${redirectUri}&response_type=code&scope=snsapi_base&state=${state}#wechat_redirect`;
}

function handleWechatOauthAuthorize(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): void {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const cfg = runtime.config.billing?.wechatOauth;
  if (cfg === undefined || typeof cfg.appSecret !== "string" || cfg.appSecret === "") {
    writeError(res, 400, "WECHAT_OAUTH_DISABLED", "wechat oauth (jsapi) requires billing.wechatOauth.appSecret");
    return;
  }
  const url = new URL(req.url ?? "/", "http://rdsh.local");
  const redirect = safeRedirect(url.searchParams.get("redirect"));
  if (redirect === null) {
    writeError(res, 400, "BAD_REQUEST", "invalid redirect");
    return;
  }
  res.writeHead(302, { location: wechatOauthUrl(cfg, redirect) });
  res.end();
}

async function handleWechatOauthCallback(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const cfg = runtime.config.billing?.wechatOauth;
  if (cfg === undefined || typeof cfg.appSecret !== "string" || cfg.appSecret === "") {
    writeError(res, 400, "WECHAT_OAUTH_DISABLED", "wechat oauth (jsapi) requires billing.wechatOauth.appSecret");
    return;
  }
  const url = new URL(req.url ?? "/", "http://rdsh.local");
  const code = url.searchParams.get("code");
  const redirect = safeRedirect(url.searchParams.get("state"));
  if (typeof code !== "string" || code === "" || redirect === null) {
    writeError(res, 400, "BAD_REQUEST", "missing code or state");
    return;
  }
  const openid = await getWechatOpenid(cfg.appid, cfg.appSecret, code);
  if (openid === null) {
    writeError(res, 400, "OAUTH_FAILED", "failed to exchange code for openid");
    return;
  }
  const token = runtime.auth.issueOpenidToken(auth.userId, openid);
  res.writeHead(302, { location: redirect, "set-cookie": `${OPENID_COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600` });
  res.end();
}

async function handleSubscription(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const user = await runtime.store.getUserById(auth.userId);
  const sub = user === null ? null : await getEffectiveSubscription(runtime, user);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      planStatus: user?.planStatus ?? null,
      planId: sub?.planId ?? null,
      planExpiresAt: user?.planExpiresAt ?? null,
      channel: sub?.channel ?? null,
      willRenew: sub?.willRenew ?? false,
      status: sub?.status ?? null,
      hostQuota: user === null ? null : await hostQuota(runtime, user),
      hostsInUse: user === null ? 0 : (await runtime.store.listHostsByOwner(user.id)).length,
    }),
  );
}

/** 当前账号信息（绑定状态）：账户页回显（邮箱/手机号/2FA/plan）。 */
async function handleAccountInfo(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const user = await runtime.store.getUserById(auth.userId);
  if (user === null) {
    writeError(res, 404, "NOT_FOUND", "user not found");
    return;
  }
  const sub = await getEffectiveSubscription(runtime, user);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(
    JSON.stringify({
      name: user.name,
      displayName: effectiveDisplayName(user),
      role: user.role,
      email: user.email,
      emailVerified: user.emailVerified === 1,
      phone: user.phone,
      phoneVerified: user.phoneVerified === 1,
      totpEnabled: user.totpSecret !== null,
      wechatBound: user.wxwebOpenid !== null || user.wxappOpenid !== null,
      wechatNickname: user.wechatNickname,
      appleBound: user.appleSub !== null,
      smsEnabled: runtime.config.sms !== undefined,
      planStatus: user.planStatus,
      planExpiresAt: user.planExpiresAt,
      planId: sub?.planId ?? null,
    }),
  );
}

/** 修改当前账号展示名（PATCH /api/account）。 */
async function handleUpdateDisplayName(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  const displayName = validateDisplayName(body?.displayName);
  if (displayName === null) {
    writeError(res, 400, "BAD_REQUEST", "invalid displayName (1-32 visible chars, no control chars)");
    return;
  }
  const user = await runtime.store.getUserById(auth.userId);
  if (user === null) {
    writeError(res, 404, "NOT_FOUND", "user not found");
    return;
  }
  await runtime.store.setDisplayName(user.id, displayName);
  await runtime.store.recordAudit(user.id, "account.display_name.set", { from: user.displayName, to: displayName }, clientIp(req, runtime));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, displayName }));
}

/** 自助删除账号（R7）：密码二次确认 → 断隧道 → 墓碑化。 */
async function handleDeleteAccount(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  const user = await runtime.store.getUserById(auth.userId);
  if (user === null || typeof body?.password !== "string" || !(await verifyPassword(body.password, user.passwordHash))) {
    writeError(res, 400, "BAD_CREDENTIALS", "password incorrect");
    return;
  }
  for (const host of await runtime.store.listHostsByOwner(auth.userId)) {
    const conn = runtime.tunnels.get(host.id);
    if (conn !== null) conn.terminate();
    runtime.tunnels.unregister(host.id);
    await revokeHostInMultiInstance(runtime, host.id); // 71 B5
  }
  // 吊销 Apple 令牌（尽力而为；失败仅记审计，不阻断删号）
  const appleCfg = appleLoginConfig(runtime);
  if (appleCfg !== null) {
    const atok = await runtime.store.getAppleTokens(auth.userId);
    if (atok !== null && atok.refreshTokenEnc !== null) {
      const refreshToken = decryptToken(atok.refreshTokenEnc, appleCfg.tokenEncKey);
      if (refreshToken !== null) {
        try {
          const key = await loadApplePrivateKey(appleCfg.privateKeyPath);
          const clientSecret = makeAppleClientSecret({ teamId: appleCfg.teamId, keyId: appleCfg.keyId, clientId: appleCfg.clientId, privateKeyPem: key, nowMs: Date.now() });
          const ok = await revokeAppleToken(refreshToken, { clientId: appleCfg.clientId, clientSecret, fetchImpl: fetch });
          if (!ok) await runtime.store.recordAudit(auth.userId, "apple.revoke.failed", {}, clientIp(req, runtime));
        } catch {
          await runtime.store.recordAudit(auth.userId, "apple.revoke.failed", {}, clientIp(req, runtime));
        }
      }
    }
  }
  await runtime.store.recordAudit(auth.userId, "account.deleted", {}, clientIp(req, runtime));
  await runtime.store.deleteAccount(auth.userId);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

/** 计费状态机定时扫描：trial/subscribed 到期 → grace → free（0 台离线）；
 * 管理台手工给 plan-null 账号设的到期（feature 16 E1）→ 到期硬降 free（无 grace）；
 * internal（专属）无到期，天然跳过；降 free 时清赠点（R12）。 */
export async function sweepBilling(runtime: HubRuntime, now = Date.now()): Promise<void> {
  const billing = runtime.config.billing;
  const graceDays = billing?.graceDays ?? BILLING_DEFAULTS.graceDays;
  const retentionDays = billing?.retentionDays ?? BILLING_DEFAULTS.retentionDays;
  const day = 24 * 3600 * 1000;
  // Bound per-pass work so a large expiry batch cannot hold the advisory-lock
  // connection too long; the remaining users continue on the next minute.
  const MAX_PER_PASS = 200;
  const startedAt = Date.now();
  let handled = 0;
  const dropHosts = async (userId: number): Promise<void> => {
    try {
      const hosts = await runtime.store.listHostsByOwner(userId);
      for (const host of hosts) {
        try {
          const conn = runtime.tunnels.get(host.id);
          if (conn !== null) conn.terminate();
          runtime.tunnels.unregister(host.id);
          await revokeHostInMultiInstance(runtime, host.id); // 71 B5
        } catch (err) {
          // 逐主机失败隔离：一台吊销失败不影响其余主机，也不中断整轮。
          console.error("[hub] sweepBilling: dropHosts failed for host", host.id, err instanceof Error ? err.message : err);
        }
      }
    } catch (err) {
      console.error("[hub] sweepBilling: listHostsByOwner failed for user", userId, err instanceof Error ? err.message : err);
    }
  };
  for (const user of await runtime.store.listUsersDueForBilling(now)) {
    if (handled >= MAX_PER_PASS) break;
    // 专属账号免计费：不降级（防御性；正常 internal 无到期时间，不应出现在 due 列表）。
    if (user.planStatus === "internal") {
      continue;
    }
    // E1：plan-null 账号被手工设了到期（billing 路径总带 planStatus，不会走到这）→ 到期硬降 free
    if (user.planStatus === null) {
      handled++;
      await runtime.store.setPlan(user.id, "free", null);
      await runtime.store.setFreeSince(user.id, now);
      await clearUserBonus(runtime.store, user.id);
      await dropHosts(user.id);
      await runtime.store.recordAudit(user.id, "billing.expired", { from: "manual-expiry" }, "");
      continue;
    }
    if (user.planStatus === "trial" || user.planStatus === "subscribed") {
      handled++;
      await runtime.store.setPlan(user.id, "grace", now + graceDays * day);
      await runtime.store.recordAudit(user.id, "billing.grace", { from: user.planStatus }, "");
    } else if (user.planStatus === "grace") {
      handled++;
      await runtime.store.setPlan(user.id, "free", null);
      await runtime.store.setFreeSince(user.id, now);
      const sub = await runtime.store.getActiveSubscription(user.id);
      if (sub !== null) await runtime.store.setSubscriptionStatus(sub.id, "expired");
      await clearUserBonus(runtime.store, user.id);
      await dropHosts(user.id);
      await runtime.store.recordAudit(user.id, "billing.downgraded", { to: "free" }, "");
    }
  }
  const elapsedMs = Date.now() - startedAt;
  if (elapsedMs > 30_000) console.warn(`[hub] sweepBilling slow: ${elapsedMs}ms (handled=${handled})`);
  // 30 天数据保留：free 且超期的 host 记录删除（R6）
  await runtime.store.purgeExpiredFreeHosts(now, retentionDays * day);
}

function handleEnable2fa(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): void {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const { secret, otpauthUrl } = runtime.auth.enableTotp(auth.name);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ secret, otpauthUrl }));
}

async function handleActivate2fa(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  if (body === null || typeof body.secret !== "string" || typeof body.code !== "string") {
    writeError(res, 400, "BAD_REQUEST", "invalid body");
    return;
  }
  if (!await runtime.auth.activateTotp(auth.userId, body.secret, body.code)) {
    writeError(res, 400, "BAD_TOTP", "invalid 2FA code");
    return;
  }
  await runtime.store.recordAudit(auth.userId, "2fa.enabled", {}, clientIp(req, runtime));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

async function handleDisable2fa(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  const body = await readJsonBody(req);
  if (body === null || typeof body.code !== "string") {
    writeError(res, 400, "BAD_REQUEST", "invalid body");
    return;
  }
  if (!await runtime.auth.disableTotp(auth.userId, body.code)) {
    writeError(res, 400, "BAD_TOTP", "invalid 2FA code");
    return;
  }
  await runtime.store.recordAudit(auth.userId, "2fa.disabled", {}, clientIp(req, runtime));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

async function handleShareHost(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime, hostId: string): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  if (!await runtime.store.isHostOwner(hostId, auth.userId)) {
    writeError(res, 403, "FORBIDDEN", "host not owned by you");
    return;
  }
  const ip = clientIp(req, runtime);
  const limiterKey = String(auth.userId);
  const lockedMs = shareAddFailLimiter.allow(limiterKey);
  if (lockedMs > 0) {
    writeError(res, 429, "RATE_LIMITED", "too many failed share attempts", lockedMs);
    return;
  }
  const body = await readJsonBody(req);
  const hasIdentifier = body !== null && body.identifier !== undefined;
  const hasName = body !== null && body.name !== undefined;
  if (hasIdentifier && hasName) {
    shareAddFailLimiter.fail(limiterKey);
    writeError(res, 400, "BAD_REQUEST", "provide identifier or name, not both");
    return;
  }
  const raw = hasIdentifier ? body?.identifier : body?.name;
  if (typeof raw !== "string" || raw.trim() === "") {
    shareAddFailLimiter.fail(limiterKey);
    writeError(res, 400, "BAD_REQUEST", "identifier required");
    return;
  }
  if (raw.trim().length > 254) {
    shareAddFailLimiter.fail(limiterKey);
    writeError(res, 400, "BAD_REQUEST", "identifier too long");
    return;
  }
  const target = await resolveShareTarget(runtime.store, raw);
  if (target === "not_found") {
    shareAddFailLimiter.fail(limiterKey);
    writeError(res, 400, "SHARE_TARGET_NOT_FOUND", "user not found");
    return;
  }
  if (target === "ambiguous") {
    shareAddFailLimiter.fail(limiterKey);
    writeError(res, 400, "SHARE_TARGET_AMBIGUOUS", "identifier matches multiple accounts; use a more specific identifier");
    return;
  }
  await runtime.store.shareHost(hostId, target.userId, "member", target.viaIdentifier);
  shareAddFailLimiter.clear(limiterKey);
  await runtime.store.recordAudit(auth.userId, "host.share", { hostId, sharedUserId: target.userId, viaIdentifier: target.viaIdentifier }, ip);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

async function handleListShares(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime, hostId: string): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  if (!await runtime.store.isHostOwner(hostId, auth.userId)) {
    writeError(res, 403, "FORBIDDEN", "host not owned by you");
    return;
  }
  const shares = await runtime.store.listShares(hostId);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    shares: shares.map((s) => ({
      userId: s.userId,
      name: s.name,
      displayName: effectiveName(s.displayName, s.name),
      identifier: computeShareIdentifier(s.viaIdentifier, s.name, s.email, s.phone),
      role: s.role,
      createdAt: s.createdAt,
    })),
  }));
}

async function handleRevokeShare(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime, hostId: string, targetUserId: string): Promise<void> {
  const auth = authenticate(req, runtime);
  if (auth === null) {
    writeError(res, 401, "UNAUTHORIZED", "missing or invalid session");
    return;
  }
  if (!await runtime.store.isHostOwner(hostId, auth.userId)) {
    writeError(res, 403, "FORBIDDEN", "host not owned by you");
    return;
  }
  const uid = Number(targetUserId);
  await runtime.store.revokeShare(hostId, uid);
  await runtime.store.recordAudit(auth.userId, "host.share.revoke", { hostId, revokedUserId: uid }, clientIp(req, runtime));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  let body = "";
  let tooLarge = false;
  for await (const chunk of req) {
    if (tooLarge) continue; // 超限：排空剩余 body，避免提前退出 destroy 流导致客户端挂起
    body += chunk;
    if (body.length > 64 * 1024) tooLarge = true;
  }
  if (tooLarge) return null;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 读 JSON body，允许**对象或数组**（批量上报用）；非 object/array（原始类型）返回 null。 */
async function readJsonBodyAny(req: IncomingMessage): Promise<unknown | null> {
  let body = "";
  let tooLarge = false;
  for await (const chunk of req) {
    if (tooLarge) continue; // 超限：排空剩余 body，避免提前退出 destroy 流导致客户端挂起
    body += chunk;
    if (body.length > 64 * 1024) tooLarge = true;
  }
  if (tooLarge) return null;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 读原始 body 字符串（支付回调验签需原文）。 */
async function readRawBody(req: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 256 * 1024) break;
  }
  return body;
}

export function writeError(res: ServerResponse, status: number, code: string, message: string, retryAfterMs?: number): void {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (retryAfterMs !== undefined) headers["retry-after"] = String(Math.ceil(retryAfterMs / 1000));
  res.writeHead(status, headers);
  res.end(JSON.stringify({ error: { code, message } }));
}

/** unicpay 上游非 200：透传平台错误码/消息与状态（不再一律 502），让 store/verify 等失败真因可诊断。 */
function writeUnicpayUpstreamError(res: ServerResponse, status: number, data: unknown, fallbackCode: string): void {
  let code = fallbackCode;
  let message = `unicpay upstream error (status ${status})`;
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const d = data as Record<string, unknown>;
    if (typeof d.code === "string" && d.code !== "") code = d.code;
    if (typeof d.message === "string" && d.message !== "") message = d.message;
  }
  // 截断上游消息，避免把渠道响应体（可能较长/含内部细节）原样倒给客户端。
  if (message.length > 500) message = message.slice(0, 500) + "…";
  const statusOut = status >= 400 && status <= 599 ? status : 502;
  writeError(res, statusOut, code, message);
}
