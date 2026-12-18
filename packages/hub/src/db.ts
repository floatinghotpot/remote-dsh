/**
 * db.ts — hub 持久化（node:sqlite，零外部依赖）。
 *
 * 表：users / hosts / refresh_tokens / join_tokens。
 * 安全基线（req R10）：密码 scrypt 哈希、host token / refresh token 只存 SHA-256 摘要。
 */
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { computeCostFromRates } from "./pricing/index.ts";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface UserRow {
  id: number;
  name: string;
  /** 展示名（可重名、可改；null = 未设置，运行时回退 name） */
  displayName: string | null;
  passwordHash: string;
  /** 改密/吊销时 +1：JWT 内嵌 ver，校验时对比 → 即时失效 */
  ver: number;
  createdAt: string;
  /** 1 = 首次登录须设密码（--no-password 建号）；设密后清 0 */
  mustChange: number;
  /** 绑定邮箱（未绑定为 null；唯一） */
  email: string | null;
  /** 1 = 邮箱已验证 */
  emailVerified: number;
  /** TOTP secret（base32）；null = 未开启 2FA */
  totpSecret: string | null;
  /** 连续登录失败次数（账户维度锁定） */
  failedAttempts: number;
  /** 锁定截止时间戳（ms）；null = 未锁定 */
  lockedUntil: number | null;
  /** 绑定手机号（未绑定为 null；唯一，+86 E.164） */
  phone: string | null;
  /** 1 = 手机号已验证 */
  phoneVerified: number;
  /** 账号状态：pending | active | banned | deleted */
  accountStatus: string;
  /** 角色：user | readonly | operator | admin（管理面 RBAC） */
  role: string;
  /** 计费状态：NULL（不受限）| trial | subscribed | grace | free */
  planStatus: string | null;
  /** 当前计费状态到期时间戳（ms）；NULL 不适用 */
  planExpiresAt: number | null;
  /** 试用开始时间戳（ms） */
  trialStartedAt: number | null;
  /** 降级到免费档的时间戳（ms）；重新订阅时清空 */
  freeSinceAt: number | null;
  /** 最近一次成功登录时间戳（ms，feature 16；null = 从未登录） */
  lastLoginAt: number | null;
  /** 微信 openid（**网站应用** AppID 下唯一；null = 未绑定） */
  wxwebOpenid: string | null;
  /** 微信 openid（**移动应用** AppID 下唯一；null = 未绑定） */
  wxappOpenid: string | null;
  /** 微信 unionid（开放平台账号内跨 AppID 共享 = 账号身份；null = 未返回/未绑定） */
  wechatUnionid: string | null;
  /** 微信昵称（仅展示） */
  wechatNickname: string | null;
  /** 微信头像 URL（仅展示） */
  wechatAvatar: string | null;
  /** Apple 用户标识（sub；App 内唯一；null = 未绑定） */
  appleSub: string | null;
  /** Apple 邮箱（仅首次授权返回；私有中继邮箱合法） */
  appleEmail: string | null;
  /** Apple 姓名（仅首次授权返回，展示用） */
  appleFullName: string | null;
  /** 变更序列（单调递增）：70 A1 增量缓存的水位，由 DB trigger 维护 */
  changeSeq: number;
}

/** 计费扫描专用投影：只取到期判定所需字段，避免每 60s 把整行（含凭据）读进内存。 */
export type DueBillingUserRow = Pick<UserRow, "id" | "accountStatus" | "planStatus" | "planExpiresAt">;

export interface HostRow {
  id: string;
  ownerId: number;
  name: string;
  tokenHash: string;
  e2eePublicKey: string | null;
  nodeId: string | null;
  /** 节点路由的主机在线状态（N4 上报）；hub 路由的用 TunnelRegistry。 */
  online: boolean;
  createdAt: string;
  /** 设备类型（63-bind-agent-box）：desktop/cli/box/unknown；未上报为 null。 */
  deviceKind: string | null;
  /** 主机自报的版本对象（原始 JSON 字符串）；未上报为 null。 */
  versionsJson: string | null;
  /** 主机启动状态（71 D3）：starting/ready，落库跨实例；未上报为 null。 */
  status: string | null;
  /** status 写入时间（ms epoch）；读时配合 TTL 防「启动中」永久残留。 */
  statusAt: number | null;
  /** 设备标识（rdsh 安装期生成、随注册上送）：重绑时据此复用同一 host 记录；老客户端为 null。 */
  deviceId: string | null;
  /** 谁吊销的：`user`（解绑/用户删除，可被重绑复活）/ `admin`（管理员吊销，不可复活）；老数据为 null。 */
  revokedBy: string | null;
  /** 74: host placement region (cn/apac/eu/us; '' = not yet inferred); inferred from egress IP or overridden in admin. */
  region: string;
  /** 74: region source: '' / ip / default / manual. */
  regionSource: string;
  /** 74: last region write time (ms epoch). */
  regionUpdatedAt: number | null;
  /** 74: pending-migration marker (set by admin reassign; cleared by setHostNode once N5 migrateTo is consumed). */
  pendingMigrateAt: number | null;
}

export interface NodeRow {
  id: string;
  name: string;
  advertiseUrl: string;
  tokenHash: string;
  region: string;
  status: string;
  enabled: boolean;
  lastIp: string | null;
  capacity: number;
  weight: number;
  lastHeartbeat: number;
  connections: number;
  activeStreams: number;
  bytesIn: number;
  bytesOut: number;
  createdAt: number;
}

export interface RelayJoinTokenRow {
  id: string;
  name: string;
  tokenHash: string;
  tokenPlaintext: string;
  createdBy: number;
  createdAt: number;
  revokedAt: number | null;
}

export interface RelayJoinEventRow {
  id: string;
  tokenId: string;
  nodeId: string;
  srcIp: string | null;
  at: number;
}

export interface NodeBandwidth {
  currentBps: number;
  avg5mBps: number;
  avg1hBps: number;
  avg24hBps: number;
  connections: number;
  activeStreams: number;
}

export interface RefreshRow {
  id: number;
  userId: number;
  tokenHash: string;
  expiresAt: number;
  revoked: number;
  /** 吊销时间（毫秒 epoch，同 created_at）；未吊销为 NULL。 */
  revokedAt: number | null;
  /** 吊销原因；只有 "rotation" 可命中 refresh 宽限，其余（logout/password_change/admin）与存量 NULL 一律终态。 */
  revokedReason: RefreshRevokeReason | null;
  createdAt: number;
}

/** refresh 吊销原因：rotation=轮换（可宽限）；其余=终态（不可宽限）。 */
export type RefreshRevokeReason = "rotation" | "logout" | "password_change" | "admin";

export interface JoinTokenRow {
  id: string;
  label: string | null;
  ownerId: number;
  tokenHash: string;
  expiresAt: number;
  revoked: number;
  createdAt: string;
}

export interface BindSessionRow {
  id: string;
  consumeTokenHash: string;
  e2eePublicKey: string | null;
  name: string | null;
  ownerId: number | null;
  status: "pending" | "approved" | "consumed";
  createdAt: string;
  expiresAt: number;
}

export interface HostShareRow {
  hostId: string;
  userId: number;
  role: string;
  /** 共享时指定的唯一标识（规范化后；null = 旧记录） */
  viaIdentifier: string | null;
  createdAt: string;
}

export interface AuditEventRow {
  id: number;
  userId: number | null;
  event: string;
  detailJson: string;
  ip: string;
  /** 来源：user（自助）| admin（管理操作） */
  source: string;
  /** admin 操作者 id；用户自助为 null */
  actorUserId: number | null;
  createdAt: number;
}

export interface EmailCodeRow {
  id: number;
  userId: number;
  email: string;
  purpose: string;
  codeHash: string;
  expiresAt: number;
  attempts: number;
  createdAt: number;
}

export interface SmsCodeRow {
  id: number;
  userId: number;
  phone: string;
  purpose: string;
  codeHash: string;
  expiresAt: number;
  attempts: number;
  createdAt: number;
}

export interface SubscriptionRow {
  id: number;
  userId: number;
  planId: string;
  /** active | canceled | expired */
  status: string;
  startedAt: number;
  expiresAt: number;
  createdAt: number;
  /** 支付来源渠道（apple / google / wechatpay），旧数据为 null */
  channel: string | null;
  /** 平台订阅实体 ID（unicpay subscriptionId），用于 webhook 幂等；旧数据为 null */
  subscriptionId: string | null;
  /** 是否自动续订 */
  willRenew: boolean;
}

export interface OrderRow {
  id: string;
  userId: number;
  planId: string;
  amountCny: number;
  /** created | paid | closed | refunded */
  status: string;
  channel: string | null;
  outId: string | null;
  /** 34-payment-order-check：平台查单凭据（发起时落库，补发用；不返回客户端）。 */
  ticket: string | null;
  /** 平台支付单号（补发的幂等键，与 webhook 一致：unicpay:<paymentId>）。 */
  paymentId: string | null;
  createdAt: number;
  paidAt: number | null;
}

export interface PaymentRow {
  id: string;
  orderId: string;
  userId: number;
  channel: string;
  channelOrderId: string;
  amountCny: number;
  paidAt: number;
  raw: string;
}

export interface AnalyticsEventRow {
  id: number;
  event: string;
  userId: number | null;
  deviceId: string;
  ts: number;
  props: string;
  eventId: string;
  createdAt: number;
}

export interface AnalyticsDailyRow {
  day: string;
  userId: number;
  event: string;
  count: number;
}

export interface UsageDayRow {
  id: number;
  userId: number;
  /** 'YYYY-MM-DD'（区域时区日界，客户端上报） */
  date: string;
  relaySeconds: number;
  relayBytesUp: number;
  relayBytesDown: number;
  directBytesUp: number;
  directBytesDown: number;
  cloudAsrSeconds: number;
  localAsrSeconds: number;
  cloudTtsChars: number;
  localTtsChars: number;
  sessions: number;
  updatedAt: number;
}

export interface UsageValues {
  relaySeconds: number;
  relayBytesUp: number;
  relayBytesDown: number;
  directBytesUp: number;
  directBytesDown: number;
  cloudAsrSeconds: number;
  localAsrSeconds: number;
  cloudTtsChars: number;
  localTtsChars: number;
  sessions: number;
}

export interface UsageDayValues extends UsageValues {
  date: string;
}

export interface UsageBatchRow {
  userId: number;
  day: UsageDayValues;
  meta: { hostId?: string; instanceId?: string; source?: string };
}

export interface CreditLedgerRow {
  id: number;
  userId: number;
  delta: number;
  bucket: string;
  reason: string;
  sourceType: string | null;
  sourceId: string | null;
  idempotencyKey: string | null;
  balanceAfter: number | null;
  createdAt: number;
}

export interface CreditBalances {
  purchased: number;
  bonusCarried: number;
  bonusCurrent: number;
  total: number;
}

export type CreditHoldStatus = "held" | "settled" | "released" | "expired";

export interface CreditHoldRow {
  id: string;
  userId: number;
  scopeType: string;
  scopeId: string | null;
  requestId: string;
  amountMicro: number;
  settledMicro: number;
  status: CreditHoldStatus;
  expiresAt: number;
  createdAt: number;
}

export interface CreditHoldReserveResult {
  status: "held" | "existing" | "insufficient";
  hold: CreditHoldRow | null;
  availableMicro: number;
}

export interface CreditHoldSettleResult {
  status: "settled" | "already_settled" | "not_found" | "released" | "insufficient";
  chargedMicro: number;
  balance: CreditBalances;
  hold: CreditHoldRow | null;
}

export interface CreditSpendResult {
  status: "spent" | "already_spent" | "insufficient";
  chargedMicro: number;
  balance: CreditBalances;
}

/** 1 点数 = 3 MB 中转流量（上行 + 下行合计）—— 消耗唯一标准（31 req R4）。 */
export const RELAY_BYTES_PER_CREDIT = 3 * 1024 * 1024;

/** 欠费下限（透支到底）：总余额 ≤ 此值即断流，单位点数（默认 -100；可被 config.billing.relay.overdraftFloor 覆盖）。 */
export const RELAY_OVERDRAFT_FLOOR_POINTS = -100;

/** 语音计费欠费下限（点数，默认 -100；可被 config.billing.voice.overdraftFloor 覆盖）。 */
export const VOICE_OVERDRAFT_FLOOR_POINTS = -100;

/** 中转字节 → 微单位（向下取整；1 点数 = 10000 微单位）。`bytesPerCredit` 默认 3 MB，可被 `config.billing.relay.bytesPerCredit` 覆盖。 */
export function relayBytesToMicro(bytes: number, bytesPerCredit: number = RELAY_BYTES_PER_CREDIT): number {
  return Math.floor((bytes * 10000) / bytesPerCredit);
}

/** relay 免计费策略（试用期免费 / 专属账号免费，均可配置）。 */
export interface RelayFreePolicy {
  trialFree: boolean;
  internalFree: boolean;
}

/** 从 `billing.relay` 配置解析免计费策略；缺省回退默认（试用免费、专属免费）。 */
export function relayFreePolicy(billing: { relay?: { trialFree?: boolean; internalFree?: boolean } } | undefined): RelayFreePolicy {
  return {
    trialFree: billing?.relay?.trialFree ?? true,
    internalFree: billing?.relay?.internalFree ?? true,
  };
}

/** 31-relay-billing：判定用户 relay 是否免计费（试用 `trial` / 专属账号 `plan_status=internal`；`NULL` 一律计费 = fail-closed）。 */
export function isRelayFreeUser(user: { planStatus: string | null; planExpiresAt?: number | null }, policy: RelayFreePolicy, now = Date.now()): boolean {
  if (user.planStatus === "trial") {
    // 到期即不再免费（不等 sweepBilling 的 60s 周期）；planExpiresAt 为空 = 管理员授的永久试用。
    const exp = user.planExpiresAt ?? null;
    return policy.trialFree && (exp === null || exp > now);
  }
  if (user.planStatus === "internal") return policy.internalFree;
  return false;
}

export interface ServiceTokenRow {
  id: string;
  name: string;
  tokenHash: string;
  scopes: string; // comma-separated
  createdAt: number;
  revokedAt: number | null;
}

export type LlmKeyStatus = "active" | "revoked";

export interface LlmKeyRow {
  id: string;
  userId: number;
  agentId: string | null; // null = user self-service key (not bound to an agent)
  hostId: string | null; // null = user-created; non-null = auto-provisioned per-host key (read-only)
  tokenHash: string;
  name: string;
  tokenHead4: string; // first 4 chars after "sk-", for masked display
  tokenTail4: string; // last 4 chars of the token, for masked display (sk-AbCd*****wxyz)
  modelAllowlist: string | null; // comma-separated; null/empty = all
  budgetMicro: number; // 0 = unlimited
  spentMicro: number;
  status: LlmKeyStatus;
  expiresAt: number | null;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface LlmUsageDailyRow {
  userId: number;
  agentId: string;
  keyId: string;
  modelAlias: string;
  date: string; // YYYY-MM-DD (server local)
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  requests: number;
  chargedMicro: number;
}

export type LlmModelNameSource = "upstream" | "manual";

/** Author of the model's declared input modalities: upstream sync or an operator override. */
export type LlmModelInputSource = "upstream" | "manual";

/** Input modalities the catalog can declare — one authoritative list for the API and the sync. */
export const LLM_INPUT_MODALITIES = ["text", "image"] as const;

export interface LlmModelRow {
  id: string;
  displayName: string;
  provider: string;
  upstreamModel: string;
  inputPriceMicro: number;
  outputPriceMicro: number;
  cacheReadPriceMicro: number;
  cacheWritePriceMicro: number;
  contextWindow: number;
  maxTokens: number;
  effortLevels: string | null; // comma-separated supported reasoning levels from upstream effort (e.g. "low,high,max"); null = no reasoning
  effortDefault: string | null; // upstream default reasoning level
  // Comma-separated declared input modalities ("text" / "text,image" / "" = declares none of
  // the known modalities); null = unknown (upstream declared nothing and nobody overrode it).
  inputModalities: string | null;
  inputSource: LlmModelInputSource;
  inputSyncedAt: number | null;
  nameSource: LlmModelNameSource;
  nameSyncedAt: number | null;
  enabled: boolean;
  sortOrder: number;
  updatedAt: number;
}

export interface LlmUpstreamKeyRow {
  id: string;
  provider: string;
  service: string; // 'llm' | 'voice'（谁消费这把 key）
  credentialType: string | null; // voice: api_key / ak_sk / api_key_workspace / ...
  label: string;
  keyCipher: string; // base64: version(1) || nonce(12) || ciphertext || tag(16)
  dekWrapped: string; // base64: nonce(12) || wrapped DEK || tag(16)
  kekVersion: number;
  weight: number;
  enabled: boolean;
  /** JSON array of capabilities this key may serve (["llm","asr","tts"]); null/empty = all. */
  capabilities: string | null;
  /** Per-key concurrency cap; 0 = unlimited. */
  maxConcurrency: number;
  createdAt: number;
  lastAssignedAt: number | null;
  revokedAt: number | null;
}

export interface LlmRouterJoinTokenRow {
  id: string;
  service: string; // 'llm' | 'voice'
  label: string;
  tokenHash: string;
  expiresAt: number;
  usedAt: number | null;
  createdBy: string | null;
  createdAt: number;
}

export type LlmRouterStatus = "pending" | "active" | "disabled" | "revoked";

export interface LlmRouterRow {
  id: string;
  service: string; // 'llm' | 'voice'
  name: string;
  tokenId: string;
  status: LlmRouterStatus;
  lastIp: string | null;
  publicBaseUrl: string | null;
  createdAt: number;
  approvedAt: number | null;
  approvedBy: string | null;
  lastSeenAt: number | null;
}

/** 55-voice-router：供应商级配置（provider → 非机密参数 JSON），与 key 池分离。 */
export interface VoiceProviderConfigRow {
  provider: string;
  params: string; // JSON: asrUrl/asrResourceId/ttsUrl/ttsResourceId/voices
  updatedAt: number;
}

export interface ProviderConfigRow {
  provider: string;
  params: string; // JSON
  updatedAt: number;
}

export interface ServiceRow {
  service: string;
  capability: string; // llm | asr | tts | ocr | search
  displayName: string | null;
  params: string | null; // JSON: voices etc.
  unit: string; // per_mtok | per_second | per_char
  prices: string; // JSON
  enabled: boolean;
  updatedAt: number;
}

export interface ServicePoolRow {
  id: string;
  service: string;
  provider: string;
  upstreamModel: string | null;
  params: string | null; // JSON: voiceMap / resourceId etc.
  enabled: boolean;
  updatedAt: number;
}

const USAGE_UPSERT_SQL = `INSERT INTO usage_daily (user_id, host_id, date, instance_id, source, relay_seconds, relay_bytes_up, relay_bytes_down, direct_bytes_up, direct_bytes_down, cloud_asr_seconds, local_asr_seconds, cloud_tts_chars, local_tts_chars, sessions, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, host_id, date, instance_id) DO UPDATE SET
           relay_seconds = MAX(relay_seconds, excluded.relay_seconds),
           relay_bytes_up = MAX(relay_bytes_up, excluded.relay_bytes_up),
           relay_bytes_down = MAX(relay_bytes_down, excluded.relay_bytes_down),
           direct_bytes_up = MAX(direct_bytes_up, excluded.direct_bytes_up),
           direct_bytes_down = MAX(direct_bytes_down, excluded.direct_bytes_down),
           cloud_asr_seconds = MAX(cloud_asr_seconds, excluded.cloud_asr_seconds),
           local_asr_seconds = MAX(local_asr_seconds, excluded.local_asr_seconds),
           cloud_tts_chars = MAX(cloud_tts_chars, excluded.cloud_tts_chars),
           local_tts_chars = MAX(local_tts_chars, excluded.local_tts_chars),
           sessions = MAX(sessions, excluded.sessions),
           updated_at = excluded.updated_at`;

/** 71 B6：node_metrics 的 ts 分桶粒度（与 N2 心跳 30s 对齐）。 */
const NODE_METRIC_BUCKET_MS = 30_000;

export class HubDb {
  readonly db: DatabaseSync;
  /** 数据库文件路径（:memory: 测试用） */
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY,
        name TEXT UNIQUE NOT NULL,
        display_name TEXT,
        password_hash TEXT NOT NULL,
        ver INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        must_change INTEGER NOT NULL DEFAULT 0,
        email TEXT,
        email_verified INTEGER NOT NULL DEFAULT 0,
        totp_secret TEXT,
        failed_attempts INTEGER NOT NULL DEFAULT 0,
        locked_until INTEGER,
        phone TEXT,
        phone_verified INTEGER NOT NULL DEFAULT 0,
        account_status TEXT NOT NULL DEFAULT 'active',
        role TEXT NOT NULL DEFAULT 'user',
        plan_status TEXT,
        plan_expires_at INTEGER,
        trial_started_at INTEGER,
        free_since_at INTEGER,
        wxweb_openid TEXT,
        wxapp_openid TEXT,
        wechat_unionid TEXT,
        wechat_nickname TEXT,
        wechat_avatar TEXT,
        last_login_at INTEGER,
        apple_sub TEXT,
        apple_email TEXT,
        apple_full_name TEXT,
        purchased_credits INTEGER NOT NULL DEFAULT 0,
        bonus_carried INTEGER NOT NULL DEFAULT 0,
        bonus_current INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS hosts (
        id TEXT PRIMARY KEY,
        owner_id INTEGER NOT NULL REFERENCES users(id),
        name TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        e2ee_public_key TEXT,
        node_id TEXT,
        online INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        device_id TEXT,
        region TEXT NOT NULL DEFAULT '',
        region_source TEXT NOT NULL DEFAULT '',
        region_updated_at INTEGER,
        pending_migrate_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS refresh_tokens (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        token_hash TEXT UNIQUE NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS join_tokens (
        id TEXT PRIMARY KEY,
        label TEXT,
        owner_id INTEGER NOT NULL REFERENCES users(id),
        token_hash TEXT UNIQUE NOT NULL,
        expires_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bind_sessions (
        id TEXT PRIMARY KEY,
        consume_token_hash TEXT UNIQUE NOT NULL,
        e2ee_public_key TEXT,
        name TEXT,
        owner_id INTEGER REFERENCES users(id),
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS host_share (
        host_id TEXT NOT NULL REFERENCES hosts(id),
        user_id INTEGER NOT NULL REFERENCES users(id),
        role TEXT NOT NULL DEFAULT 'member',
        created_at TEXT NOT NULL,
        via_identifier TEXT,
        PRIMARY KEY (host_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY,
        user_id INTEGER,
        event TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}',
        ip TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'user',
        actor_user_id INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS analytics_events (
        id INTEGER PRIMARY KEY,
        event TEXT NOT NULL,
        user_id INTEGER,
        device_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        props TEXT NOT NULL DEFAULT '{}',
        event_id TEXT UNIQUE NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_analytics_events_ts ON analytics_events(ts);
      CREATE INDEX IF NOT EXISTS idx_analytics_events_user ON analytics_events(user_id);
      CREATE INDEX IF NOT EXISTS idx_analytics_events_event ON analytics_events(event, ts);
      CREATE TABLE IF NOT EXISTS analytics_daily (
        day TEXT NOT NULL,
        user_id INTEGER NOT NULL,
        event TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, user_id, event)
      );
      CREATE INDEX IF NOT EXISTS idx_analytics_daily_event_day ON analytics_daily(event, day);
      CREATE TABLE IF NOT EXISTS analytics_first_seen (
        user_id INTEGER PRIMARY KEY,
        first_day TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS email_codes (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        email TEXT NOT NULL,
        purpose TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sms_codes (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL,
        phone TEXT NOT NULL,
        purpose TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS subscriptions (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        plan_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        started_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        channel TEXT,
        subscription_id TEXT,
        will_renew INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        plan_id TEXT NOT NULL,
        amount_cny REAL NOT NULL,
        status TEXT NOT NULL DEFAULT 'created',
        channel TEXT,
        out_id TEXT,
        ticket TEXT,
        payment_id TEXT,
        created_at INTEGER NOT NULL,
        paid_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS payments (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL REFERENCES orders(id),
        user_id INTEGER NOT NULL REFERENCES users(id),
        channel TEXT NOT NULL,
        channel_order_id TEXT NOT NULL,
        amount_cny REAL NOT NULL,
        paid_at INTEGER NOT NULL,
        raw TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS credits_ledger (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        delta INTEGER NOT NULL,
        bucket TEXT NOT NULL,
        reason TEXT NOT NULL,
        source_type TEXT,
        source_id TEXT,
        idempotency_key TEXT UNIQUE,
        balance_after INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS credit_holds (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        scope_type TEXT NOT NULL,
        scope_id TEXT,
        request_id TEXT NOT NULL UNIQUE,
        amount_micro INTEGER NOT NULL,
        settled_micro INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        upstream_recorded INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_credit_holds_user_status ON credit_holds(user_id, status);
      CREATE INDEX IF NOT EXISTS idx_credit_holds_expires ON credit_holds(status, expires_at);
      CREATE TABLE IF NOT EXISTS relay_charge (
        user_id INTEGER NOT NULL REFERENCES users(id),
        host_id TEXT NOT NULL,
        date TEXT NOT NULL,
        instance_id TEXT NOT NULL,
        last_up INTEGER NOT NULL DEFAULT 0,
        last_down INTEGER NOT NULL DEFAULT 0,
        charged_micro INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, host_id, date, instance_id)
      );
      CREATE TABLE IF NOT EXISTS service_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        scopes TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS llm_keys (
        id TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        agent_id TEXT,
        host_id TEXT,
        token_hash TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        token_head4 TEXT NOT NULL DEFAULT '',
        token_tail4 TEXT NOT NULL DEFAULT '',
        model_allowlist TEXT,
        budget_micro INTEGER NOT NULL DEFAULT 0,
        spent_micro INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        expires_at INTEGER,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_llm_keys_agent ON llm_keys(agent_id);
      CREATE TABLE IF NOT EXISTS llm_models (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'deepseek',
        upstream_model TEXT NOT NULL,
        input_price_micro INTEGER NOT NULL DEFAULT 0,
        output_price_micro INTEGER NOT NULL DEFAULT 0,
        cache_read_price_micro INTEGER NOT NULL DEFAULT 0,
        cache_write_price_micro INTEGER NOT NULL DEFAULT 0,
        context_window INTEGER NOT NULL DEFAULT 0,
        max_tokens INTEGER NOT NULL DEFAULT 0,
        effort_levels TEXT,
        effort_default TEXT,
        input_modalities TEXT,
        input_source TEXT NOT NULL DEFAULT 'upstream',
        input_synced_at INTEGER,
        name_source TEXT NOT NULL DEFAULT 'upstream',
        name_synced_at INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS llm_upstream_keys (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL DEFAULT 'deepseek',
        service TEXT NOT NULL DEFAULT 'llm',
        credential_type TEXT,
        label TEXT NOT NULL,
        key_cipher TEXT NOT NULL,
        dek_wrapped TEXT NOT NULL,
        kek_version INTEGER NOT NULL,
        weight INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        last_assigned_at INTEGER,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS llm_router_join_tokens (
        id TEXT PRIMARY KEY,
        service TEXT NOT NULL DEFAULT 'llm',
        label TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        created_by TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS llm_routers (
        id TEXT PRIMARY KEY,
        service TEXT NOT NULL DEFAULT 'llm',
        name TEXT NOT NULL,
        token_id TEXT NOT NULL,
        status TEXT NOT NULL,
        last_ip TEXT,
        public_base_url TEXT,
        created_at INTEGER NOT NULL,
        approved_at INTEGER,
        approved_by TEXT,
        last_seen_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS voice_provider_configs (
        provider TEXT PRIMARY KEY,
        params TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS provider_configs (
        provider TEXT PRIMARY KEY,
        params TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS services (
        service TEXT PRIMARY KEY,
        capability TEXT NOT NULL,
        display_name TEXT,
        params TEXT,
        unit TEXT NOT NULL,
        prices TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS service_pool (
        id TEXT PRIMARY KEY,
        service TEXT NOT NULL,
        provider TEXT NOT NULL,
        upstream_model TEXT,
        params TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL,
        UNIQUE (service, provider)
      );
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS apple_tokens (
        user_id INTEGER PRIMARY KEY REFERENCES users(id),
        refresh_token TEXT,
        access_token TEXT,
        updated_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS llm_usage_daily (
        user_id INTEGER NOT NULL,
        agent_id TEXT NOT NULL DEFAULT '',
        key_id TEXT NOT NULL DEFAULT '',
        model_alias TEXT NOT NULL DEFAULT '',
        date TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0,
        charged_micro INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, agent_id, key_id, model_alias, date)
      );
      CREATE TABLE IF NOT EXISTS voice_usage_daily (
        user_id INTEGER NOT NULL,
        date TEXT NOT NULL,
        kind TEXT NOT NULL,
        service TEXT NOT NULL DEFAULT '',
        provider TEXT NOT NULL DEFAULT 'volcengine',
        cumulative BIGINT NOT NULL DEFAULT 0,
        charged_micro BIGINT NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, date, kind, service)
      );

      CREATE TABLE IF NOT EXISTS upstream_prices (
        provider TEXT NOT NULL,
        upstream_model TEXT NOT NULL,
        unit TEXT NOT NULL,
        rates TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (provider, upstream_model)
      );
      CREATE TABLE IF NOT EXISTS upstream_usage_daily (
        provider TEXT NOT NULL,
        upstream_model TEXT NOT NULL,
        model_alias TEXT NOT NULL DEFAULT '',
        date TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0,
        cost_micro INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (provider, upstream_model, model_alias, date)
      );
      CREATE TABLE IF NOT EXISTS voice_upstream_usage_daily (
        provider TEXT NOT NULL,
        kind TEXT NOT NULL,
        service TEXT NOT NULL,
        date TEXT NOT NULL,
        cumulative INTEGER NOT NULL DEFAULT 0,
        cost_micro INTEGER NOT NULL DEFAULT 0,
        unit_micro REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (provider, kind, service, date)
      );
      CREATE TABLE IF NOT EXISTS usage_daily (
        id INTEGER PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id),
        host_id TEXT NOT NULL DEFAULT '',
        date TEXT NOT NULL,
        instance_id TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT '',
        relay_seconds INTEGER NOT NULL DEFAULT 0,
        relay_bytes_up INTEGER NOT NULL DEFAULT 0,
        relay_bytes_down INTEGER NOT NULL DEFAULT 0,
        direct_bytes_up INTEGER NOT NULL DEFAULT 0,
        direct_bytes_down INTEGER NOT NULL DEFAULT 0,
        cloud_asr_seconds INTEGER NOT NULL DEFAULT 0,
        local_asr_seconds INTEGER NOT NULL DEFAULT 0,
        cloud_tts_chars INTEGER NOT NULL DEFAULT 0,
        local_tts_chars INTEGER NOT NULL DEFAULT 0,
        sessions INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        UNIQUE(user_id, host_id, date, instance_id)
      );
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        advertise_url TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        region TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'online',
        enabled INTEGER NOT NULL DEFAULT 1,
        last_ip TEXT,
        capacity INTEGER NOT NULL DEFAULT 0,
        weight INTEGER NOT NULL DEFAULT 100,
        last_heartbeat INTEGER NOT NULL DEFAULT 0,
        connections INTEGER NOT NULL DEFAULT 0,
        active_streams INTEGER NOT NULL DEFAULT 0,
        bytes_in INTEGER NOT NULL DEFAULT 0,
        bytes_out INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS node_metrics (
        node_id TEXT NOT NULL,
        ts INTEGER NOT NULL,
        connections INTEGER NOT NULL DEFAULT 0,
        active_streams INTEGER NOT NULL DEFAULT 0,
        bytes_in INTEGER NOT NULL DEFAULT 0,
        bytes_out INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, ts)
      );
      /* 71 B2：算术验证码跨实例（token 一次性；expires_at 过期即可由 prune 清理） */
      CREATE TABLE IF NOT EXISTS captcha_challenges (
        token TEXT PRIMARY KEY,
        answer INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_captcha_challenges_exp ON captcha_challenges(expires_at);
      /* 71 B3：微信 OAuth 流程态跨实例（kind = login|bind|app-login|app-bind|pending|handoff|bind_token） */
      CREATE TABLE IF NOT EXISTS wechat_flows (
        token TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        user_id INTEGER,
        payload TEXT NOT NULL,
        ip TEXT,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_wechat_flows_exp ON wechat_flows(kind, expires_at);
      /* 71 B5：多实例下 hub 不持隧道——踢主机写吊销表，relay 经 N5（≤30s）断开（TTL 内幂等重发） */
      CREATE TABLE IF NOT EXISTS host_revocations (
        host_id TEXT PRIMARY KEY,
        revoked_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_host_revocations_at ON host_revocations(revoked_at);
      /* 71 B6：hub 实例自注册（relay 经 N5 拿到同区实例列表，逐个推 N2 心跳） */
      CREATE TABLE IF NOT EXISTS hub_instances (
        url TEXT PRIMARY KEY,
        region TEXT NOT NULL DEFAULT 'cn',
        version TEXT,
        started_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hub_instances_seen ON hub_instances(last_seen_at);
      CREATE TABLE IF NOT EXISTS relay_join_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        token_plaintext TEXT NOT NULL,
        created_by INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS relay_join_events (
        id TEXT PRIMARY KEY,
        token_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        src_ip TEXT,
        at INTEGER NOT NULL
      );
    `);
    // 51：模型目录种子（幂等）
    const seedModel = this.db.prepare(
      "INSERT OR IGNORE INTO llm_models (id, display_name, provider, upstream_model, input_price_micro, output_price_micro, cache_read_price_micro, cache_write_price_micro, context_window, max_tokens, name_source, enabled, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'upstream', 1, ?, 0)",
    );
    seedModel.run("deepseek-flash", "DeepSeek-V4.1-Flash", "deepseek", "deepseek-flash", 4000000, 16000000, 80000, 0, 1048576, 393216, 0);
    seedModel.run("deepseek-v4-pro", "DeepSeek-V4-Pro", "deepseek", "deepseek-v4-pro", 18000000, 54000000, 600000, 0, 1048576, 393216, 1);
    const voiceUsageCols = new Set(
      (this.db.prepare("PRAGMA table_info(voice_usage_daily)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    const holdCols = new Set(
      (this.db.prepare("PRAGMA table_info(credit_holds)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (!holdCols.has("upstream_recorded")) this.db.exec("ALTER TABLE credit_holds ADD COLUMN upstream_recorded INTEGER NOT NULL DEFAULT 0");
    if (!voiceUsageCols.has("service")) {
      // 注意：node:sqlite 的 exec 每条语句各自提交，这段 RENAME→CREATE→INSERT→DROP
      // 非原子；迁移中途崩溃会停在「旧表已改名、新表已建但未回填」。一次性迁移，
      // 线上执行前已按 runbook 备份（staging-postgres / production-postgres）。
      this.db.exec(`
        ALTER TABLE voice_usage_daily RENAME TO voice_usage_daily_old;
        CREATE TABLE voice_usage_daily (
          user_id INTEGER NOT NULL,
          date TEXT NOT NULL,
          kind TEXT NOT NULL,
          service TEXT NOT NULL DEFAULT '',
          provider TEXT NOT NULL DEFAULT 'volcengine',
          cumulative BIGINT NOT NULL DEFAULT 0,
          charged_micro BIGINT NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, date, kind, service)
        );
        INSERT INTO voice_usage_daily (user_id, date, kind, service, provider, cumulative, charged_micro, updated_at)
          SELECT user_id, date, kind,
            CASE
              WHEN provider = 'deepseek' AND kind = 'asr' THEN 'deepseek-asr'
              WHEN provider = 'deepseek' AND kind = 'tts' THEN 'deepseek-tts'
              WHEN provider = 'volcengine' AND kind = 'asr' THEN 'doubao-asr'
              WHEN provider = 'volcengine' AND kind = 'tts' THEN 'doubao-tts'
              ELSE ''
            END,
            provider, cumulative, charged_micro, updated_at
          FROM voice_usage_daily_old;
        DROP TABLE voice_usage_daily_old;
      `);
    }
    this.seedServiceProviders();
    this.migrateLegacyToServiceProviders();
    this.seedUpstreamPrices();
    // 51：既有 llm_keys 补 token_tail4 列
    const llmKeyCols = new Set(
      (this.db.prepare("PRAGMA table_info(llm_keys)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (!llmKeyCols.has("token_tail4")) this.db.exec("ALTER TABLE llm_keys ADD COLUMN token_tail4 TEXT NOT NULL DEFAULT ''");
    if (!llmKeyCols.has("token_head4")) this.db.exec("ALTER TABLE llm_keys ADD COLUMN token_head4 TEXT NOT NULL DEFAULT ''");
    if (!llmKeyCols.has("host_id")) this.db.exec("ALTER TABLE llm_keys ADD COLUMN host_id TEXT");
    const llmRouterCols = new Set(
      (this.db.prepare("PRAGMA table_info(llm_routers)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (!llmRouterCols.has("public_base_url")) this.db.exec("ALTER TABLE llm_routers ADD COLUMN public_base_url TEXT");
    if (!llmRouterCols.has("service")) this.db.exec("ALTER TABLE llm_routers ADD COLUMN service TEXT NOT NULL DEFAULT 'llm'");
    const llmRouterJoinTokenCols = new Set(
      (this.db.prepare("PRAGMA table_info(llm_router_join_tokens)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (!llmRouterJoinTokenCols.has("service")) this.db.exec("ALTER TABLE llm_router_join_tokens ADD COLUMN service TEXT NOT NULL DEFAULT 'llm'");
    const llmModelCols = new Set(
      (this.db.prepare("PRAGMA table_info(llm_models)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (!llmModelCols.has("effort_levels")) this.db.exec("ALTER TABLE llm_models ADD COLUMN effort_levels TEXT");
    if (!llmModelCols.has("effort_default")) this.db.exec("ALTER TABLE llm_models ADD COLUMN effort_default TEXT");
    // 模型输入模态（image capability）：能力是逻辑模型的属性，见 fix/20261212-model-image-capability。
    if (!llmModelCols.has("input_modalities")) this.db.exec("ALTER TABLE llm_models ADD COLUMN input_modalities TEXT");
    if (!llmModelCols.has("input_source")) this.db.exec("ALTER TABLE llm_models ADD COLUMN input_source TEXT NOT NULL DEFAULT 'upstream'");
    if (!llmModelCols.has("input_synced_at")) this.db.exec("ALTER TABLE llm_models ADD COLUMN input_synced_at INTEGER");
    // 55：既有 llm_upstream_keys 补 service / credential_type 列
    const llmUpstreamKeyCols = new Set(
      (this.db.prepare("PRAGMA table_info(llm_upstream_keys)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (!llmUpstreamKeyCols.has("service")) this.db.exec("ALTER TABLE llm_upstream_keys ADD COLUMN service TEXT NOT NULL DEFAULT 'llm'");
    if (!llmUpstreamKeyCols.has("credential_type")) this.db.exec("ALTER TABLE llm_upstream_keys ADD COLUMN credential_type TEXT");
    if (!llmUpstreamKeyCols.has("capabilities")) this.db.exec("ALTER TABLE llm_upstream_keys ADD COLUMN capabilities TEXT");
    if (!llmUpstreamKeyCols.has("max_concurrency")) this.db.exec("ALTER TABLE llm_upstream_keys ADD COLUMN max_concurrency INTEGER NOT NULL DEFAULT 0");
    // 迁移守卫：既有库补列（SQLite ALTER ADD COLUMN 不支持 UNIQUE，邮箱唯一用独立索引）
    const userCols = new Set(
      (this.db.prepare("PRAGMA table_info(users)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    const addCols: Array<[string, string]> = [
      ["display_name", "display_name TEXT"],
      ["email", "email TEXT"],
      ["email_verified", "email_verified INTEGER NOT NULL DEFAULT 0"],
      ["totp_secret", "totp_secret TEXT"],
      ["failed_attempts", "failed_attempts INTEGER NOT NULL DEFAULT 0"],
      ["locked_until", "locked_until INTEGER"],
      ["phone", "phone TEXT"],
      ["phone_verified", "phone_verified INTEGER NOT NULL DEFAULT 0"],
      ["account_status", "account_status TEXT NOT NULL DEFAULT 'active'"],
      ["role", "role TEXT NOT NULL DEFAULT 'user'"],
      ["plan_status", "plan_status TEXT"],
      ["plan_expires_at", "plan_expires_at INTEGER"],
      ["trial_started_at", "trial_started_at INTEGER"],
      ["free_since_at", "free_since_at INTEGER"],
      ["wxweb_openid", "wxweb_openid TEXT"],
      ["wxapp_openid", "wxapp_openid TEXT"],
      ["wechat_unionid", "wechat_unionid TEXT"],
      ["wechat_nickname", "wechat_nickname TEXT"],
      ["wechat_avatar", "wechat_avatar TEXT"],
      ["last_login_at", "last_login_at INTEGER"],
      ["apple_sub", "apple_sub TEXT"],
      ["apple_email", "apple_email TEXT"],
      ["apple_full_name", "apple_full_name TEXT"],
      ["purchased_credits", "purchased_credits INTEGER NOT NULL DEFAULT 0"],
      ["bonus_carried", "bonus_carried INTEGER NOT NULL DEFAULT 0"],
      ["bonus_current", "bonus_current INTEGER NOT NULL DEFAULT 0"],
    ];
    for (const [name, ddl] of addCols) {
      if (!userCols.has(name)) this.db.exec(`ALTER TABLE users ADD COLUMN ${ddl}`);
    }
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email);`);
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone);`);
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wxweb_openid ON users(wxweb_openid);`);
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wxapp_openid ON users(wxapp_openid);`);
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wechat_unionid ON users(wechat_unionid);`);
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_apple_sub ON users(apple_sub);`);
    const hostCols = new Set(
      (this.db.prepare("PRAGMA table_info(hosts)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (!hostCols.has("e2ee_public_key")) this.db.exec(`ALTER TABLE hosts ADD COLUMN e2ee_public_key TEXT`);
    if (!hostCols.has("node_id")) this.db.exec(`ALTER TABLE hosts ADD COLUMN node_id TEXT`);
    if (!hostCols.has("online")) this.db.exec(`ALTER TABLE hosts ADD COLUMN online INTEGER NOT NULL DEFAULT 0`);
    // 软删（leave/吊销）：保留行以保住历史流量、主机名与共享关系；读路径统一过滤 revoked_at。
    if (!hostCols.has("revoked_at")) this.db.exec(`ALTER TABLE hosts ADD COLUMN revoked_at TEXT`);
    // 63-bind-agent-box：主机自报设备类型与版本（未上报为 NULL）
    if (!hostCols.has("device_kind")) this.db.exec(`ALTER TABLE hosts ADD COLUMN device_kind TEXT`);
    if (!hostCols.has("versions_json")) this.db.exec(`ALTER TABLE hosts ADD COLUMN versions_json TEXT`);
    // 71 D3：hostStatus（starting/ready）落库跨实例；status_at 供 TTL 判定。
    if (!hostCols.has("status")) this.db.exec(`ALTER TABLE hosts ADD COLUMN status TEXT`);
    if (!hostCols.has("status_at")) this.db.exec(`ALTER TABLE hosts ADD COLUMN status_at INTEGER`);
    // 重绑去重：设备标识（未上送为 NULL）
    if (!hostCols.has("device_id")) this.db.exec(`ALTER TABLE hosts ADD COLUMN device_id TEXT`);
    // 吊销来源：user（可复活）/ admin（不可复活）；老数据 NULL → 视为不可复活（保守）
    if (!hostCols.has("revoked_by")) this.db.exec(`ALTER TABLE hosts ADD COLUMN revoked_by TEXT`);
    // 74: host region (IP-inferred / admin override) + source + updated time + pending-migration marker.
    if (!hostCols.has("region")) this.db.exec(`ALTER TABLE hosts ADD COLUMN region TEXT NOT NULL DEFAULT ''`);
    if (!hostCols.has("region_source")) this.db.exec(`ALTER TABLE hosts ADD COLUMN region_source TEXT NOT NULL DEFAULT ''`);
    if (!hostCols.has("region_updated_at")) this.db.exec(`ALTER TABLE hosts ADD COLUMN region_updated_at INTEGER`);
    if (!hostCols.has("pending_migrate_at")) this.db.exec(`ALTER TABLE hosts ADD COLUMN pending_migrate_at INTEGER`);
    // host_share：共享时指定的唯一标识（旧记录 NULL，展示层回退 users.name）。
    const shareCols = new Set(
      (this.db.prepare("PRAGMA table_info(host_share)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (!shareCols.has("via_identifier")) this.db.exec(`ALTER TABLE host_share ADD COLUMN via_identifier TEXT`);
    // refresh 宽限：吊销时间 + 原因；只有 revoked_reason='rotation' 可宽限，存量行 NULL ⇒ 不可宽限（保守）
    const refreshCols = new Set(
      (this.db.prepare("PRAGMA table_info(refresh_tokens)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (!refreshCols.has("revoked_at")) this.db.exec(`ALTER TABLE refresh_tokens ADD COLUMN revoked_at INTEGER`);
    if (!refreshCols.has("revoked_reason")) this.db.exec(`ALTER TABLE refresh_tokens ADD COLUMN revoked_reason TEXT`);
    const nodeCols = new Set(
      (this.db.prepare("PRAGMA table_info(nodes)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    for (const [col, ddl] of [["connections", "connections INTEGER NOT NULL DEFAULT 0"], ["active_streams", "active_streams INTEGER NOT NULL DEFAULT 0"], ["bytes_in", "bytes_in INTEGER NOT NULL DEFAULT 0"], ["bytes_out", "bytes_out INTEGER NOT NULL DEFAULT 0"], ["enabled", "enabled INTEGER NOT NULL DEFAULT 1"], ["last_ip", "last_ip TEXT"]] as Array<[string, string]>) {
      if (!nodeCols.has(col)) this.db.exec(`ALTER TABLE nodes ADD COLUMN ${ddl}`);
    }
    const auditCols = new Set(
      (this.db.prepare("PRAGMA table_info(audit_events)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (!auditCols.has("source")) this.db.exec(`ALTER TABLE audit_events ADD COLUMN source TEXT NOT NULL DEFAULT 'user'`);
    if (!auditCols.has("actor_user_id")) this.db.exec(`ALTER TABLE audit_events ADD COLUMN actor_user_id INTEGER`);
    // 121 订阅支付接入 unicpay：subscriptions 补渠道/平台订阅 ID/自动续订三列
    const subCols = new Set(
      (this.db.prepare("PRAGMA table_info(subscriptions)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (!subCols.has("channel")) this.db.exec(`ALTER TABLE subscriptions ADD COLUMN channel TEXT`);
    if (!subCols.has("subscription_id")) this.db.exec(`ALTER TABLE subscriptions ADD COLUMN subscription_id TEXT`);
    if (!subCols.has("will_renew")) this.db.exec(`ALTER TABLE subscriptions ADD COLUMN will_renew INTEGER NOT NULL DEFAULT 0`);
    // 2026-12-01：订阅幂等——同 subscription_id 只允许一行（并发 verify/webhook 双写防线）。
    // 先清历史重复（每 subscription_id 保留 max(id)，与 updateSubscriptionBySubscriptionId 的"整组更新"
    // 及 sweepBilling 的 getActiveSubscription(max id) 视图一致），再建唯一索引。
    this.db.exec(`
      DELETE FROM subscriptions
      WHERE subscription_id IS NOT NULL
        AND id NOT IN (SELECT MAX(id) FROM subscriptions WHERE subscription_id IS NOT NULL GROUP BY subscription_id);
    `);
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_subscription_id_uniq ON subscriptions(subscription_id) WHERE subscription_id IS NOT NULL;`);
    // 34-payment-order-check：补发需要持久化平台查单凭据（ticket 查单、payment_id 幂等键）。
    const orderCols = new Set(
      (this.db.prepare("PRAGMA table_info(orders)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (!orderCols.has("ticket")) this.db.exec(`ALTER TABLE orders ADD COLUMN ticket TEXT`);
    if (!orderCols.has("payment_id")) this.db.exec(`ALTER TABLE orders ADD COLUMN payment_id TEXT`);
    // 11-usage-analytics：usage_daily 由旧 schema（无 host_id/instance_id/source + UNIQUE(user_id,date)）
    // 迁移到新 schema。SQLite 无法改 UNIQUE 约束（旧键会拒绝同一 user+day 的第二行，
    // 多主机/多实例场景必现）⇒ 必须重建表。事务内、幂等（列已存在即跳过）。
    const usageCols = new Set(
      (this.db.prepare("PRAGMA table_info(usage_daily)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (usageCols.size > 0 && !usageCols.has("host_id")) {
      this.db.exec(`
        BEGIN;
        CREATE TABLE usage_daily_new (
          id INTEGER PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id),
          host_id TEXT NOT NULL DEFAULT '',
          date TEXT NOT NULL,
          instance_id TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT '',
          relay_seconds INTEGER NOT NULL DEFAULT 0,
          relay_bytes_up INTEGER NOT NULL DEFAULT 0,
          relay_bytes_down INTEGER NOT NULL DEFAULT 0,
          direct_bytes_up INTEGER NOT NULL DEFAULT 0,
          direct_bytes_down INTEGER NOT NULL DEFAULT 0,
          cloud_asr_seconds INTEGER NOT NULL DEFAULT 0,
          local_asr_seconds INTEGER NOT NULL DEFAULT 0,
          sessions INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          UNIQUE(user_id, host_id, date, instance_id)
        );
        INSERT INTO usage_daily_new (id, user_id, host_id, date, instance_id, source, relay_seconds, relay_bytes_up, relay_bytes_down, direct_bytes_up, direct_bytes_down, cloud_asr_seconds, local_asr_seconds, sessions, updated_at)
        SELECT id, user_id, '', date, '', '', relay_seconds, relay_bytes_up, relay_bytes_down, direct_bytes_up, direct_bytes_down, cloud_asr_seconds, local_asr_seconds, sessions, updated_at FROM usage_daily;
        DROP TABLE usage_daily;
        ALTER TABLE usage_daily_new RENAME TO usage_daily;
        COMMIT;
      `);
    }
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_daily_host ON usage_daily(host_id, date);`);
    // 42 P0：N2 心跳按节点校验在线 host 归属；避免 hosts 全表扫描。
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_hosts_node ON hosts(node_id);`);
    // 2026-11-04：host 列表/清理按 owner_id 过滤，缺索引会全表扫；补 owner 与共享索引。
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_hosts_owner ON hosts(owner_id);`);
    // 重绑去重：同账号同设备只允许一行（老客户端 device_id=NULL 不受限，NULL 彼此不等）。
    this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_hosts_owner_device_uniq ON hosts(owner_id, device_id) WHERE device_id IS NOT NULL;`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_host_share_host ON host_share(host_id);`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_host_share_user ON host_share(user_id);`);
    // 32-tts-usage：usage_daily 补朗读字符数列。简单加列（不涉及 UNIQUE 约束），
    // 幂等（列已存在即跳过）；既有行缺省 0。
    const usageCols2 = new Set(
      (this.db.prepare("PRAGMA table_info(usage_daily)").all() as unknown as Array<{ name: string }>).map((c) => c.name),
    );
    if (usageCols2.size > 0 && !usageCols2.has("cloud_tts_chars")) {
      this.db.exec(`ALTER TABLE usage_daily ADD COLUMN cloud_tts_chars INTEGER NOT NULL DEFAULT 0`);
    }
    if (usageCols2.size > 0 && !usageCols2.has("local_tts_chars")) {
      this.db.exec(`ALTER TABLE usage_daily ADD COLUMN local_tts_chars INTEGER NOT NULL DEFAULT 0`);
    }
  }


  // ---- 行映射（SQL snake_case → TS camelCase 接口） ----

  private mapUser(row: Record<string, unknown>): UserRow {
    return {
      id: Number(row.id),
      name: String(row.name),
      displayName: row.display_name === null || row.display_name === undefined ? null : String(row.display_name),
      passwordHash: String(row.password_hash),
      ver: Number(row.ver),
      createdAt: String(row.created_at),
      mustChange: Number(row.must_change ?? 0),
      email: row.email === null || row.email === undefined ? null : String(row.email),
      emailVerified: Number(row.email_verified ?? 0),
      totpSecret: row.totp_secret === null || row.totp_secret === undefined ? null : String(row.totp_secret),
      failedAttempts: Number(row.failed_attempts ?? 0),
      lockedUntil: row.locked_until === null || row.locked_until === undefined ? null : Number(row.locked_until),
      phone: row.phone === null || row.phone === undefined ? null : String(row.phone),
      phoneVerified: Number(row.phone_verified ?? 0),
      accountStatus: String(row.account_status ?? "active"),
      role: String(row.role ?? "user"),
      planStatus: row.plan_status === null || row.plan_status === undefined ? null : String(row.plan_status),
      planExpiresAt: row.plan_expires_at === null || row.plan_expires_at === undefined ? null : Number(row.plan_expires_at),
      trialStartedAt: row.trial_started_at === null || row.trial_started_at === undefined ? null : Number(row.trial_started_at),
      freeSinceAt: row.free_since_at === null || row.free_since_at === undefined ? null : Number(row.free_since_at),
      lastLoginAt: row.last_login_at === null || row.last_login_at === undefined ? null : Number(row.last_login_at),
      wxwebOpenid: row.wxweb_openid === null || row.wxweb_openid === undefined ? null : String(row.wxweb_openid),
      wxappOpenid: row.wxapp_openid === null || row.wxapp_openid === undefined ? null : String(row.wxapp_openid),
      wechatUnionid: row.wechat_unionid === null || row.wechat_unionid === undefined ? null : String(row.wechat_unionid),
      wechatNickname: row.wechat_nickname === null || row.wechat_nickname === undefined ? null : String(row.wechat_nickname),
      wechatAvatar: row.wechat_avatar === null || row.wechat_avatar === undefined ? null : String(row.wechat_avatar),
      appleSub: row.apple_sub === null || row.apple_sub === undefined ? null : String(row.apple_sub),
      appleEmail: row.apple_email === null || row.apple_email === undefined ? null : String(row.apple_email),
      appleFullName: row.apple_full_name === null || row.apple_full_name === undefined ? null : String(row.apple_full_name),
      changeSeq: Number(row.change_seq ?? 0),
    };
  }

  private mapHost(row: Record<string, unknown>): HostRow {
    return {
      id: String(row.id),
      ownerId: Number(row.owner_id),
      name: String(row.name),
      tokenHash: String(row.token_hash),
      e2eePublicKey: row.e2ee_public_key === null || row.e2ee_public_key === undefined ? null : String(row.e2ee_public_key),
      nodeId: row.node_id === null || row.node_id === undefined ? null : String(row.node_id),
      online: Number(row.online ?? 0) === 1,
      createdAt: String(row.created_at),
      deviceKind: row.device_kind === null || row.device_kind === undefined ? null : String(row.device_kind),
      versionsJson: row.versions_json === null || row.versions_json === undefined ? null : String(row.versions_json),
      status: row.status === null || row.status === undefined ? null : String(row.status),
      statusAt: row.status_at === null || row.status_at === undefined ? null : Number(row.status_at),
      deviceId: row.device_id === null || row.device_id === undefined ? null : String(row.device_id),
      revokedBy: row.revoked_by === null || row.revoked_by === undefined ? null : String(row.revoked_by),
      region: String(row.region ?? ""),
      regionSource: String(row.region_source ?? ""),
      regionUpdatedAt: row.region_updated_at === null || row.region_updated_at === undefined ? null : Number(row.region_updated_at),
      pendingMigrateAt: row.pending_migrate_at === null || row.pending_migrate_at === undefined ? null : Number(row.pending_migrate_at),
    };
  }

  private mapNode(row: Record<string, unknown>): NodeRow {
    return {
      id: String(row.id),
      name: String(row.name),
      advertiseUrl: String(row.advertise_url),
      tokenHash: String(row.token_hash),
      region: String(row.region ?? ""),
      status: String(row.status ?? "online"),
      enabled: Number(row.enabled ?? 1) === 1,
      lastIp: row.last_ip === null || row.last_ip === undefined ? null : String(row.last_ip),
      capacity: Number(row.capacity ?? 0),
      weight: Number(row.weight ?? 100),
      lastHeartbeat: Number(row.last_heartbeat ?? 0),
      connections: Number(row.connections ?? 0),
      activeStreams: Number(row.active_streams ?? 0),
      bytesIn: Number(row.bytes_in ?? 0),
      bytesOut: Number(row.bytes_out ?? 0),
      createdAt: Number(row.created_at),
    };
  }

  private mapRefresh(row: Record<string, unknown>): RefreshRow {
    return {
      id: Number(row.id),
      userId: Number(row.user_id),
      tokenHash: String(row.token_hash),
      expiresAt: Number(row.expires_at),
      revoked: Number(row.revoked),
      revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
      // 写路径经 revokeRefresh(..., reason: RefreshRevokeReason) 类型收窄，只可能落这 4 个值或 NULL；
      // 即便未来出现未知值，auth.refresh 也按「非 rotation ⇒ 终态」保守处理。
      revokedReason: row.revoked_reason === null || row.revoked_reason === undefined ? null : String(row.revoked_reason) as RefreshRevokeReason,
      createdAt: Number(row.created_at),
    };
  }

  private mapJoinToken(row: Record<string, unknown>): JoinTokenRow {
    return {
      id: String(row.id),
      label: row.label === null || row.label === undefined ? null : String(row.label),
      ownerId: Number(row.owner_id),
      tokenHash: String(row.token_hash),
      expiresAt: Number(row.expires_at),
      revoked: Number(row.revoked),
      createdAt: String(row.created_at),
    };
  }

  private mapBindSession(row: Record<string, unknown>): BindSessionRow {
    return {
      id: String(row.id),
      consumeTokenHash: String(row.consume_token_hash),
      e2eePublicKey: row.e2ee_public_key === null || row.e2ee_public_key === undefined ? null : String(row.e2ee_public_key),
      name: row.name === null || row.name === undefined ? null : String(row.name),
      ownerId: row.owner_id === null || row.owner_id === undefined ? null : Number(row.owner_id),
      status: String(row.status) as BindSessionRow["status"],
      createdAt: String(row.created_at),
      expiresAt: Number(row.expires_at),
    };
  }

  private mapHostShare(row: Record<string, unknown>): HostShareRow {
    return {
      hostId: String(row.host_id),
      userId: Number(row.user_id),
      role: String(row.role),
      viaIdentifier: row.via_identifier === null || row.via_identifier === undefined ? null : String(row.via_identifier),
      createdAt: String(row.created_at),
    };
  }

  private mapAudit(row: Record<string, unknown>): AuditEventRow {
    return {
      id: Number(row.id),
      userId: row.user_id === null || row.user_id === undefined ? null : Number(row.user_id),
      event: String(row.event),
      detailJson: String(row.detail_json ?? "{}"),
      ip: String(row.ip ?? ""),
      source: String(row.source ?? "user"),
      actorUserId: row.actor_user_id === null || row.actor_user_id === undefined ? null : Number(row.actor_user_id),
      createdAt: Number(row.created_at),
    };
  }

  private mapEmailCode(row: Record<string, unknown>): EmailCodeRow {
    return {
      id: Number(row.id),
      userId: Number(row.user_id),
      email: String(row.email),
      purpose: String(row.purpose),
      codeHash: String(row.code_hash),
      expiresAt: Number(row.expires_at),
      attempts: Number(row.attempts ?? 0),
      createdAt: Number(row.created_at),
    };
  }

  private mapSmsCode(row: Record<string, unknown>): SmsCodeRow {
    return {
      id: Number(row.id),
      userId: Number(row.user_id),
      phone: String(row.phone),
      purpose: String(row.purpose),
      codeHash: String(row.code_hash),
      expiresAt: Number(row.expires_at),
      attempts: Number(row.attempts ?? 0),
      createdAt: Number(row.created_at),
    };
  }

  private mapSubscription(row: Record<string, unknown>): SubscriptionRow {
    return {
      id: Number(row.id),
      userId: Number(row.user_id),
      planId: String(row.plan_id),
      status: String(row.status),
      startedAt: Number(row.started_at),
      expiresAt: Number(row.expires_at),
      createdAt: Number(row.created_at),
      channel: row.channel === null || row.channel === undefined ? null : String(row.channel),
      subscriptionId: row.subscription_id === null || row.subscription_id === undefined ? null : String(row.subscription_id),
      willRenew: Number(row.will_renew ?? 0) === 1,
    };
  }

  private mapOrder(row: Record<string, unknown>): OrderRow {
    return {
      id: String(row.id),
      userId: Number(row.user_id),
      planId: String(row.plan_id),
      amountCny: Number(row.amount_cny),
      status: String(row.status),
      channel: row.channel === null || row.channel === undefined ? null : String(row.channel),
      outId: row.out_id === null || row.out_id === undefined ? null : String(row.out_id),
      ticket: row.ticket === null || row.ticket === undefined ? null : String(row.ticket),
      paymentId: row.payment_id === null || row.payment_id === undefined ? null : String(row.payment_id),
      createdAt: Number(row.created_at),
      paidAt: row.paid_at === null || row.paid_at === undefined ? null : Number(row.paid_at),
    };
  }

  private mapPayment(row: Record<string, unknown>): PaymentRow {
    return {
      id: String(row.id),
      orderId: String(row.order_id),
      userId: Number(row.user_id),
      channel: String(row.channel),
      channelOrderId: String(row.channel_order_id),
      amountCny: Number(row.amount_cny),
      paidAt: Number(row.paid_at),
      raw: String(row.raw ?? "{}"),
    };
  }

  private mapCreditLedger(row: Record<string, unknown>): CreditLedgerRow {
    return {
      id: Number(row.id),
      userId: Number(row.user_id),
      delta: Number(row.delta),
      bucket: String(row.bucket),
      reason: String(row.reason),
      sourceType: row.source_type === null || row.source_type === undefined ? null : String(row.source_type),
      sourceId: row.source_id === null || row.source_id === undefined ? null : String(row.source_id),
      idempotencyKey: row.idempotency_key === null || row.idempotency_key === undefined ? null : String(row.idempotency_key),
      balanceAfter: row.balance_after === null || row.balance_after === undefined ? null : Number(row.balance_after),
      createdAt: Number(row.created_at),
    };
  }

  close(): void {
    this.db.close();
  }

  // ---- users ----

  createUser(name: string, passwordHash: string, now = new Date().toISOString(), mustChange = false): UserRow {
    const info = this.db
      .prepare("INSERT INTO users (name, password_hash, created_at, must_change) VALUES (?, ?, ?, ?)")
      .run(name, passwordHash, now, mustChange ? 1 : 0);
    const id = Number(info.lastInsertRowid);
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    return this.mapUser(row as unknown as Record<string, unknown>);
  }

  /** 微信登录自动建号：active + 不可用密码（禁密码登录）+ 微信身份字段。 */
  createWechatUser(name: string, openid: string, unionid: string | null, nickname: string | null, avatar: string | null, now = new Date().toISOString()): UserRow {
    const info = this.db
      .prepare(
        "INSERT INTO users (name, password_hash, created_at, must_change, account_status, wxweb_openid, wechat_unionid, wechat_nickname, wechat_avatar) VALUES (?, '!wechat', ?, 0, 'active', ?, ?, ?, ?)",
      )
      .run(name, now, openid, unionid, nickname, avatar);
    const id = Number(info.lastInsertRowid);
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    return this.mapUser(row as unknown as Record<string, unknown>);
  }

  /** 绑定微信身份到指定账号（openid/unionid 落库；重绑则覆盖昵称/头像）。 */
  bindWechat(id: number, openid: string, unionid: string | null, nickname: string | null, avatar: string | null): void {
    this.db
      .prepare("UPDATE users SET wxweb_openid = ?, wechat_unionid = ?, wechat_nickname = ?, wechat_avatar = ? WHERE id = ?")
      .run(openid, unionid, nickname, avatar, id);
  }

  /** 微信 App（移动应用）登录自动建号：与门户建号同构，但 openid 存 wxapp_openid。 */
  createWechatAppUser(name: string, appOpenid: string, unionid: string | null, nickname: string | null, avatar: string | null, now = new Date().toISOString()): UserRow {
    const info = this.db
      .prepare(
        "INSERT INTO users (name, password_hash, created_at, must_change, account_status, wxapp_openid, wechat_unionid, wechat_nickname, wechat_avatar) VALUES (?, '!wechat', ?, 0, 'active', ?, ?, ?, ?)",
      )
      .run(name, now, appOpenid, unionid, nickname, avatar);
    const id = Number(info.lastInsertRowid);
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    return this.mapUser(row as unknown as Record<string, unknown>);
  }

  /** 绑定微信 App（移动应用）身份到指定账号（openid 存 wxapp_openid；unionid 共享）。 */
  bindWechatApp(id: number, appOpenid: string, unionid: string | null, nickname: string | null, avatar: string | null): void {
    this.db
      .prepare("UPDATE users SET wxapp_openid = ?, wechat_unionid = ?, wechat_nickname = ?, wechat_avatar = ? WHERE id = ?")
      .run(appOpenid, unionid, nickname, avatar, id);
  }

  getUserByName(name: string): UserRow | null {
    const row = this.db.prepare("SELECT * FROM users WHERE name = ?").get(name);
    return row === undefined ? null : this.mapUser(row as unknown as Record<string, unknown>);
  }

  getUserById(id: number): UserRow | null {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    return row === undefined ? null : this.mapUser(row as unknown as Record<string, unknown>);
  }

  listUsers(): UserRow[] {
    return (this.db.prepare("SELECT * FROM users ORDER BY id").all() as unknown as Array<Record<string, unknown>>).map((r) => this.mapUser(r));
  }

  listUsersDueForBilling(nowMs: number): DueBillingUserRow[] {
    const rows = this.db
      .prepare(
        "SELECT id, account_status, plan_status, plan_expires_at FROM users WHERE account_status = 'active' AND plan_expires_at IS NOT NULL AND plan_expires_at <= ? ORDER BY id",
      )
      .all(nowMs) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      accountStatus: String(r.account_status ?? "active"),
      planStatus: r.plan_status === null || r.plan_status === undefined ? null : String(r.plan_status),
      planExpiresAt: r.plan_expires_at === null || r.plan_expires_at === undefined ? null : Number(r.plan_expires_at),
    }));
  }

  /**
   * 70 A1：增量拉取（`change_seq > since`）。
   * SQLite 模式无用户缓存（`lookupUser` 直读库），`change_seq` 也不建列/触发器，恒返回空；PG 见 pg-store。
   */
  listUsersSince(_since: number): UserRow[] {
    return [];
  }

  /**
   * 70 A1：硬删墓碑增量（`users_delete_log`）。
   * SQLite 模式无用户缓存（`lookupUser` 直读库），故恒返回空；PG 见 pg-store。
   */
  listUserDeletionsSince(_since: number): Array<{ userId: number; changeSeq: number }> {
    return [];
  }

  /** 全库用户总数（含 pending；注册总量上限用）。 */
  countUsers(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS c FROM users").get() as { c: number }).c);
  }

  /** 有效注册用户数（漏斗「注册」口径：排除 deleted/banned）。 */
  countUsersActive(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS c FROM users WHERE account_status != 'deleted' AND account_status != 'banned'").get() as { c: number }).c);
  }

  /** 自指定时间点（ms）以来创建的用户数（created_at 为 ISO 字符串，字典序 = 时间序）。 */
  countUsersCreatedSince(sinceMs: number): number {
    const iso = new Date(sinceMs).toISOString();
    return Number((this.db.prepare("SELECT COUNT(*) AS c FROM users WHERE created_at >= ?").get(iso) as { c: number }).c);
  }

  /** Admin user page + filters (fuzzy name/email/phone, role, status, plan, last-login range); returns { rows, total }. */
  listUsersPage(opts: {
    q?: string;
    role?: string;
    status?: string;
    planStatus?: string;
    lastLoginFrom?: number;
    lastLoginTo?: number;
    limit?: number;
    offset?: number;
  }): { rows: UserRow[]; total: number } {
    const conds: string[] = [];
    const params: Array<string | number> = [];
    const q = opts.q !== undefined && opts.q !== "" ? opts.q : null;
    if (q !== null) {
      conds.push("(name LIKE ? OR email LIKE ? OR phone LIKE ?)");
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    if (opts.role !== undefined && opts.role !== "") {
      conds.push("role = ?");
      params.push(opts.role);
    }
    const now = Date.now();
    if (opts.status === "active") {
      conds.push("account_status = 'active' AND (locked_until IS NULL OR locked_until <= ?)");
      params.push(now);
    } else if (opts.status === "banned") {
      conds.push("account_status = 'banned'");
    } else if (opts.status === "locked") {
      conds.push("locked_until IS NOT NULL AND locked_until > ?");
      params.push(now);
    }
    if (opts.lastLoginFrom !== undefined) {
      conds.push("last_login_at IS NOT NULL AND last_login_at >= ?");
      params.push(opts.lastLoginFrom);
    }
    if (opts.lastLoginTo !== undefined) {
      conds.push("last_login_at IS NOT NULL AND last_login_at <= ?");
      params.push(opts.lastLoginTo);
    }
    if (opts.planStatus !== undefined && opts.planStatus !== "") {
      if (opts.planStatus === "none") {
        conds.push("plan_status IS NULL");
      } else {
        conds.push("plan_status = ?");
        params.push(opts.planStatus);
      }
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM users ${where}`).get(...params) as { c: number }).c);
    const limit = opts.limit !== undefined ? opts.limit : 50;
    const offset = opts.offset !== undefined ? opts.offset : 0;
    const rows = (this.db.prepare(`SELECT * FROM users ${where} ORDER BY id LIMIT ? OFFSET ?`).all(...params, limit, offset) as unknown as Array<Record<string, unknown>>).map((r) => this.mapUser(r));
    return { rows, total };
  }

  removeUser(id: number): void {
    this.db.exec("BEGIN");
    try {
      // 按 FK 依赖顺序删子表 → 父表（users 最后）
      this.db.prepare("DELETE FROM email_codes WHERE user_id = ?").run(id);
      this.db.prepare("DELETE FROM audit_events WHERE user_id = ?").run(id);
      this.db.prepare("DELETE FROM host_share WHERE user_id = ?").run(id); // member 侧
      this.db.prepare("DELETE FROM host_share WHERE host_id IN (SELECT id FROM hosts WHERE owner_id = ?)").run(id); // 其 host 的共享
      this.db.prepare("DELETE FROM join_tokens WHERE owner_id = ?").run(id);
      this.db.prepare("DELETE FROM refresh_tokens WHERE user_id = ?").run(id);
      this.db.prepare("DELETE FROM hosts WHERE owner_id = ?").run(id);
      this.db.prepare("DELETE FROM payments WHERE user_id = ?").run(id);
      this.db.prepare("DELETE FROM orders WHERE user_id = ?").run(id);
      this.db.prepare("DELETE FROM subscriptions WHERE user_id = ?").run(id);
      this.db.prepare("DELETE FROM apple_tokens WHERE user_id = ?").run(id);
      this.db.prepare("DELETE FROM sms_codes WHERE user_id = ?").run(id);
      this.db.prepare("DELETE FROM users WHERE id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  setPassword(id: number, passwordHash: string): void {
    // 改密 → ver + 1（全部旧 JWT 立即失效）+ 清除首次设密标记
    this.db.prepare("UPDATE users SET password_hash = ?, ver = ver + 1, must_change = 0 WHERE id = ?").run(passwordHash, id);
  }

  bumpVersion(id: number): void {
    this.db.prepare("UPDATE users SET ver = ver + 1 WHERE id = ?").run(id);
  }

  // ---- hosts ----

  createHost(
    id: string,
    ownerId: number,
    name: string,
    tokenHash: string,
    e2eePublicKey?: string,
    now = new Date().toISOString(),
    // deviceId 放在最后：已有调用方按位置传 now，不能插在中间破坏兼容。
    deviceId?: string,
  ): HostRow {
    this.db.prepare("INSERT INTO hosts (id, owner_id, name, token_hash, e2ee_public_key, created_at, device_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      id,
      ownerId,
      name,
      tokenHash,
      e2eePublicKey ?? null,
      now,
      deviceId ?? null,
    );
    const row = this.db.prepare("SELECT * FROM hosts WHERE id = ?").get(id);
    return this.mapHost(row as unknown as Record<string, unknown>);
  }

  getHostById(id: string): HostRow | null {
    const row = this.db.prepare("SELECT * FROM hosts WHERE id = ? AND revoked_at IS NULL").get(id);
    return row === undefined ? null : this.mapHost(row as unknown as Record<string, unknown>);
  }

  findHostByTokenHash(tokenHash: string): HostRow | null {
    const row = this.db.prepare("SELECT * FROM hosts WHERE token_hash = ? AND revoked_at IS NULL").get(tokenHash);
    return row === undefined ? null : this.mapHost(row as unknown as Record<string, unknown>);
  }

  listHostsByOwner(ownerId: number): HostRow[] {
    return (this.db.prepare("SELECT * FROM hosts WHERE owner_id = ? AND revoked_at IS NULL ORDER BY created_at").all(ownerId) as unknown as Array<Record<string, unknown>>).map((r) => this.mapHost(r));
  }

  /** 管理员视图：全部 host（rdsh-hub host ls）。 */
  listAllHosts(): HostRow[] {
    return (this.db.prepare("SELECT * FROM hosts WHERE revoked_at IS NULL ORDER BY created_at").all() as unknown as Array<Record<string, unknown>>).map((r) => this.mapHost(r));
  }

  /** 管理员视图：每个 owner 的主机数（GROUP BY owner_id，索引聚合，O(N)）。 */
  countHostsByOwner(): Array<{ ownerId: number; count: number }> {
    return this.db.prepare("SELECT owner_id AS ownerId, COUNT(*) AS count FROM hosts WHERE revoked_at IS NULL GROUP BY owner_id").all() as unknown as Array<{ ownerId: number; count: number }>;
  }

  /** 管理台主机分页 + 模糊搜索（主机名/归属用户名），JOIN 出 ownerName；返回 { rows, total }。 */
  listHostsPage(opts: {
    q?: string;
    e2ee?: "yes" | "no";
    createdFrom?: number;
    createdTo?: number;
    limit?: number;
    offset?: number;
  }): { rows: Array<HostRow & { ownerName: string }>; total: number } {
    const conds: string[] = ["h.revoked_at IS NULL"];
    const params: Array<string | number> = [];
    const q = opts.q !== undefined && opts.q !== "" ? opts.q : null;
    if (q !== null) {
      conds.push("(h.name LIKE ? OR u.name LIKE ?)");
      params.push(`%${q}%`, `%${q}%`);
    }
    if (opts.e2ee === "yes") conds.push("h.e2ee_public_key IS NOT NULL");
    else if (opts.e2ee === "no") conds.push("h.e2ee_public_key IS NULL");
    if (opts.createdFrom !== undefined) {
      conds.push("h.created_at >= ?");
      params.push(new Date(opts.createdFrom).toISOString());
    }
    if (opts.createdTo !== undefined) {
      conds.push("h.created_at <= ?");
      params.push(new Date(opts.createdTo).toISOString());
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM hosts h LEFT JOIN users u ON h.owner_id = u.id ${where}`).get(...params) as { c: number }).c);
    const limit = opts.limit !== undefined ? opts.limit : 50;
    const offset = opts.offset !== undefined ? opts.offset : 0;
    const rows = (this.db.prepare(`SELECT h.*, u.name AS owner_name FROM hosts h LEFT JOIN users u ON h.owner_id = u.id ${where} ORDER BY h.created_at LIMIT ? OFFSET ?`).all(...params, limit, offset) as unknown as Array<Record<string, unknown>>)
      .map((r) => ({ ...this.mapHost(r), ownerName: r.owner_name === null || r.owner_name === undefined ? String(r.owner_id) : String(r.owner_name) }));
    return { rows, total };
  }

  renameHost(id: string, name: string): boolean {
    const info = this.db.prepare("UPDATE hosts SET name = ? WHERE id = ?").run(name, id);
    return info.changes > 0;
  }

  removeHost(id: string): boolean {
    this.db.prepare("DELETE FROM host_share WHERE host_id = ?").run(id); // 清共享残留（FK）
    const info = this.db.prepare("DELETE FROM hosts WHERE id = ?").run(id);
    return info.changes > 0;
  }

  /**
   * 软删 host（leave / 管理员吊销）：保留行，保住历史流量、主机名与共享关系。
   * token_hash 置为唯一占位值 → 旧 host token 立即失效且不阻塞 UNIQUE；node_id/online 清空。
   * 读路径统一带 `revoked_at IS NULL`，因此软删后该 host 对所有业务查询不可见。
   */
  /**
   * 软删 host。`by` 决定重绑时能否复活：`user`（解绑/用户删除）可复活，
   * `admin`（管理员吊销）不可——否则管理员处置会被一次重绑抹掉。
   */
  revokeHostRecord(id: string, now = new Date().toISOString(), by: "user" | "admin" = "user"): boolean {
    // admin 吊销额外抹掉 device_id 关联：否则这条行仍占着 (owner, device_id) 唯一槽位，
    // 设备重绑时「不复用、新建一条」会被唯一索引挡住。
    const unlink = by === "admin" ? ", device_id = NULL" : "";
    const info = this.db
      .prepare(
        `UPDATE hosts SET revoked_at = ?, revoked_by = ?, token_hash = 'revoked:' || id, node_id = NULL, online = 0${unlink} WHERE id = ? AND revoked_at IS NULL`,
      )
      .run(now, by, id);
    return info.changes > 0;
  }

  /**
   * 按「账号 + 设备标识」找 host（**包含已吊销行**）。
   *
   * 重绑必须能命中被 `leave` 吊销过的那条，否则每次「解绑→绑定」都会新建记录。
   * device-id 是秘密（不出现在 GET /api/hosts），所以复活被删记录没有冒用风险。
   */
  findHostByOwnerDeviceId(ownerId: number, deviceId: string): HostRow | null {
    const row = this.db
      .prepare(
        "SELECT * FROM hosts WHERE owner_id = ? AND device_id = ? AND (revoked_at IS NULL OR revoked_by = 'user') ORDER BY created_at DESC LIMIT 1",
      )
      .get(ownerId, deviceId);
    return row === undefined ? null : this.mapHost(row as unknown as Record<string, unknown>);
  }

  /**
   * 复用旧 host 记录：清吊销标记 + 轮换 host token（旧 token 立即失效）。
   * `name` / 共享关系 / hostId 保持不变，所以重绑不会打断共享与链接。
   */
  reissueHostToken(hostId: string, tokenHash: string, e2eePublicKey?: string): boolean {
    const sets = ["token_hash = ?", "revoked_at = NULL", "revoked_by = NULL", "online = 0"];
    const args: Array<string | null> = [tokenHash];
    if (e2eePublicKey !== undefined) {
      sets.push("e2ee_public_key = ?");
      args.push(e2eePublicKey);
    }
    args.push(hostId);
    const info = this.db
      .prepare(`UPDATE hosts SET ${sets.join(", ")} WHERE id = ? AND (revoked_at IS NULL OR revoked_by = 'user')`)
      .run(...args);
    return info.changes > 0;
  }

  // ---- relay nodes（30-relay-node）----

  createNode(id: string, name: string, advertiseUrl: string, tokenHash: string, region: string, capacity: number, weight: number, enabled: boolean, lastIp: string | null, now = Date.now()): NodeRow {
    this.db.prepare("INSERT INTO nodes (id, name, advertise_url, token_hash, region, status, enabled, last_ip, capacity, weight, created_at) VALUES (?, ?, ?, ?, ?, 'online', ?, ?, ?, ?, ?)").run(
      id,
      name,
      advertiseUrl,
      tokenHash,
      region,
      enabled ? 1 : 0,
      lastIp,
      capacity,
      weight,
      now,
    );
    const row = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(id);
    return this.mapNode(row as unknown as Record<string, unknown>);
  }

  getNodeById(id: string): NodeRow | null {
    const row = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(id);
    return row === undefined ? null : this.mapNode(row as unknown as Record<string, unknown>);
  }

  findNodeByTokenHash(tokenHash: string): NodeRow | null {
    const row = this.db.prepare("SELECT * FROM nodes WHERE token_hash = ?").get(tokenHash);
    return row === undefined ? null : this.mapNode(row as unknown as Record<string, unknown>);
  }

  listNodes(): NodeRow[] {
    return (this.db.prepare("SELECT * FROM nodes ORDER BY created_at").all() as unknown as Array<Record<string, unknown>>).map((r) => this.mapNode(r));
  }

  /** 中继节点分页（管理台列表）：返回 { rows, total }。 */
  listNodesPage(limit = 50, offset = 0): { rows: NodeRow[]; total: number } {
    const total = Number((this.db.prepare("SELECT COUNT(*) AS c FROM nodes").get() as { c: number }).c);
    const rows = (this.db.prepare("SELECT * FROM nodes ORDER BY created_at, id LIMIT ? OFFSET ?").all(limit, offset) as unknown as Array<Record<string, unknown>>).map((r) => this.mapNode(r));
    return { rows, total };
  }

  // ---- relay join tokens（41-relay-node-onboarding R3-R5/R22）----

  createRelayJoinToken(id: string, name: string, tokenHash: string, tokenPlaintext: string, createdBy: number, now = Date.now()): RelayJoinTokenRow {
    this.db.prepare("INSERT INTO relay_join_tokens (id, name, token_hash, token_plaintext, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, name, tokenHash, tokenPlaintext, createdBy, now);
    const row = this.db.prepare("SELECT * FROM relay_join_tokens WHERE id = ?").get(id);
    return this.mapRelayJoinToken(row as unknown as Record<string, unknown>);
  }

  findRelayJoinTokenByHash(tokenHash: string): RelayJoinTokenRow | null {
    const row = this.db.prepare("SELECT * FROM relay_join_tokens WHERE token_hash = ?").get(tokenHash);
    return row === undefined ? null : this.mapRelayJoinToken(row as unknown as Record<string, unknown>);
  }

  getRelayJoinToken(id: string): RelayJoinTokenRow | null {
    const row = this.db.prepare("SELECT * FROM relay_join_tokens WHERE id = ?").get(id);
    return row === undefined ? null : this.mapRelayJoinToken(row as unknown as Record<string, unknown>);
  }

  listRelayJoinTokens(): Array<{ id: string; name: string; createdAt: number; revokedAt: number | null; joinCount: number; tokenTail4: string; tokenPlaintext: string }> {
    return (this.db.prepare("SELECT t.id, t.name, t.created_at, t.revoked_at, t.token_plaintext, substr(t.token_plaintext, -4) AS token_tail4, (SELECT COUNT(*) FROM relay_join_events e WHERE e.token_id = t.id) AS join_count FROM relay_join_tokens t ORDER BY t.created_at").all() as unknown as Array<Record<string, unknown>>).map((r) => ({
      id: String(r.id),
      name: String(r.name),
      createdAt: Number(r.created_at),
      revokedAt: r.revoked_at === null || r.revoked_at === undefined ? null : Number(r.revoked_at),
      joinCount: Number(r.join_count ?? 0),
      tokenTail4: String(r.token_tail4 ?? ""),
      tokenPlaintext: String(r.token_plaintext ?? ""),
    }));
  }

  /** 入网令牌改名（只改展示名，不影响已入网的节点）。 */
  renameRelayJoinToken(id: string, name: string): boolean {
    const info = this.db.prepare("UPDATE relay_join_tokens SET name = ? WHERE id = ?").run(name, id);
    return info.changes > 0;
  }

  revokeRelayJoinToken(id: string, now = Date.now()): boolean {
    const info = this.db.prepare("UPDATE relay_join_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, id);
    return info.changes > 0;
  }

  recordRelayJoinEvent(id: string, tokenId: string, nodeId: string, srcIp: string | null, now = Date.now()): void {
    this.db.prepare("INSERT INTO relay_join_events (id, token_id, node_id, src_ip, at) VALUES (?, ?, ?, ?, ?)").run(id, tokenId, nodeId, srcIp, now);
  }

  listRelayJoinEvents(tokenId: string): RelayJoinEventRow[] {
    return (this.db.prepare("SELECT * FROM relay_join_events WHERE token_id = ? ORDER BY at DESC").all(tokenId) as unknown as Array<Record<string, unknown>>).map((r) => this.mapRelayJoinEvent(r));
  }

  // ---- node enable/disable + last_ip（R8/R9/R23）----

  setNodeEnabled(id: string, enabled: boolean): boolean {
    const info = this.db.prepare("UPDATE nodes SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
    return info.changes > 0;
  }

  updateNodeLastIp(id: string, lastIp: string | null): void {
    this.db.prepare("UPDATE nodes SET last_ip = ? WHERE id = ?").run(lastIp, id);
  }

  private mapRelayJoinToken(row: Record<string, unknown>): RelayJoinTokenRow {
    return {
      id: String(row.id),
      name: String(row.name),
      tokenHash: String(row.token_hash),
      tokenPlaintext: String(row.token_plaintext),
      createdBy: Number(row.created_by),
      createdAt: Number(row.created_at),
      revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
    };
  }

  private mapRelayJoinEvent(row: Record<string, unknown>): RelayJoinEventRow {
    return {
      id: String(row.id),
      tokenId: String(row.token_id),
      nodeId: String(row.node_id),
      srcIp: row.src_ip === null || row.src_ip === undefined ? null : String(row.src_ip),
      at: Number(row.at),
    };
  }

  updateNodeHeartbeat(id: string, lastHeartbeat: number): void {
    this.db.prepare("UPDATE nodes SET last_heartbeat = ? WHERE id = ?").run(lastHeartbeat, id);
  }

  updateNodeStatus(id: string, status: string): boolean {
    const info = this.db.prepare("UPDATE nodes SET status = ? WHERE id = ?").run(status, id);
    return info.changes > 0;
  }

  updateNodeName(id: string, name: string): boolean {
    const info = this.db.prepare("UPDATE nodes SET name = ? WHERE id = ?").run(name, id);
    return info.changes > 0;
  }

  /** 74: set the node placement region (set by ops in the admin console). */
  updateNodeRegion(id: string, region: string): boolean {
    const info = this.db.prepare("UPDATE nodes SET region = ? WHERE id = ?").run(region, id);
    return info.changes > 0;
  }

  /** R33：连续未心跳（last_heartbeat < since）的在线节点 → offline。 */
  markNodesOffline(since: number): void {
    this.db.prepare("UPDATE nodes SET status = 'offline' WHERE status = 'online' AND last_heartbeat > 0 AND last_heartbeat < ?").run(since);
  }

  /**
   * N2 心跳证明节点存活：把被离线扫描误判的节点拉回 online。
   * 只改 offline → online，**不动 `draining`**（迁移中不能被改写，R39）。
   */
  markNodeAlive(id: string): void {
    this.db.prepare("UPDATE nodes SET status = 'online' WHERE id = ? AND status = 'offline'").run(id);
  }

  /** N2：落一次负载采样（最新计数器 + append-only 样本，供带宽口径 R32）。 */
  recordNodeMetric(nodeId: string, m: { connections: number; activeStreams: number; bytesIn: number; bytesOut: number }, now = Date.now()): void {
    this.db.prepare("UPDATE nodes SET connections=?, active_streams=?, bytes_in=?, bytes_out=?, last_heartbeat=? WHERE id=?").run(m.connections, m.activeStreams, m.bytesIn, m.bytesOut, now, nodeId);
    // 71 B6：ts 分桶（30s，与心跳同频）→ 多实例广播时同 PK 去重，避免 N× 行；
    // last_heartbeat 仍用真实 now（存活判定不受影响）。
    const bucket = now - (now % NODE_METRIC_BUCKET_MS);
    this.db.prepare("INSERT OR REPLACE INTO node_metrics (node_id, ts, connections, active_streams, bytes_in, bytes_out) VALUES (?, ?, ?, ?, ?, ?)").run(nodeId, bucket, m.connections, m.activeStreams, m.bytesIn, m.bytesOut);
  }

  /** 71 B6：node_metrics 保留期清理（该表原本无 prune，广播会放大写入）。 */
  pruneNodeMetrics(beforeMs: number): void {
    this.db.prepare("DELETE FROM node_metrics WHERE ts < ?").run(beforeMs);
  }

  /** R32：节点带宽口径（当前=最近区间速率；平均=5m/1h/24h 滚动窗口，bps）。 */
  nodeBandwidth(nodeId: string, now = Date.now()): NodeBandwidth {
    const total = (r: { bytes_in: number; bytes_out: number } | undefined): number => (r === undefined ? 0 : r.bytes_in + r.bytes_out);
    const latest = this.db.prepare("SELECT bytes_in, bytes_out, connections, active_streams FROM node_metrics WHERE node_id=? ORDER BY ts DESC LIMIT 1").get(nodeId) as { bytes_in: number; bytes_out: number; connections: number; active_streams: number } | undefined;
    const connections = latest?.connections ?? 0;
    const activeStreams = latest?.active_streams ?? 0;
    const rate = (windowMs: number): number => {
      if (latest === undefined) return 0;
      const at = this.db.prepare("SELECT bytes_in, bytes_out FROM node_metrics WHERE node_id=? AND ts <= ? ORDER BY ts DESC LIMIT 1").get(nodeId, now - windowMs) as { bytes_in: number; bytes_out: number } | undefined;
      if (at === undefined) return 0;
      const delta = total(latest) - total(at);
      return delta > 0 ? Math.round((delta / windowMs) * 1000) : 0;
    };
    // 当前速率：最近两样本之间
    let currentBps = 0;
    const lastTwo = this.db.prepare("SELECT ts, bytes_in, bytes_out FROM node_metrics WHERE node_id=? ORDER BY ts DESC LIMIT 2").all(nodeId) as Array<{ ts: number; bytes_in: number; bytes_out: number }>;
    if (lastTwo.length === 2) {
      const [a, b] = lastTwo as [{ ts: number; bytes_in: number; bytes_out: number }, { ts: number; bytes_in: number; bytes_out: number }];
      const dt = a.ts - b.ts;
      if (dt > 0) currentBps = Math.round(((total(a as unknown as { bytes_in: number; bytes_out: number }) - total(b as unknown as { bytes_in: number; bytes_out: number })) / dt) * 1000);
    }
    return { currentBps, avg5mBps: rate(5 * 60 * 1000), avg1hBps: rate(60 * 60 * 1000), avg24hBps: rate(24 * 60 * 60 * 1000), connections, activeStreams };
  }

  removeNode(id: string): boolean {
    const info = this.db.prepare("DELETE FROM nodes WHERE id = ?").run(id);
    return info.changes > 0;
  }

  /** R35/R36 + 74: pick one online/enabled/under-capacity node by weight; when region is given, restrict to that region (empty == cn). */
  pickNode(region?: string): NodeRow | null {
    const r = region ?? "";
    const row = this.db.prepare(
      "SELECT n.* FROM nodes n WHERE n.status = 'online' AND n.enabled = 1 AND (? = '' OR COALESCE(NULLIF(n.region, ''), 'cn') = ?) AND (n.capacity = 0 OR (SELECT COUNT(*) FROM hosts h WHERE h.node_id = n.id AND h.revoked_at IS NULL) < n.capacity) ORDER BY n.weight DESC, n.created_at ASC LIMIT 1",
    ).get(r, r);
    return row === undefined ? null : this.mapNode(row as unknown as Record<string, unknown>);
  }

  /** 74: set host region (auto-inferred); a manual override is not overwritten. Returns whether a row was updated. */
  setHostRegion(id: string, region: string, source: string, now = Date.now()): boolean {
    const info = this.db.prepare("UPDATE hosts SET region = ?, region_source = ?, region_updated_at = ? WHERE id = ? AND (region_source IS NULL OR region_source <> 'manual')").run(region, source, now, id);
    return info.changes > 0;
  }

  /** 74: admin override of host region; region=null clears the override (re-inferred on next handshake). */
  setHostRegionManual(id: string, region: string | null, now = Date.now()): boolean {
    const info = region === null
      ? this.db.prepare("UPDATE hosts SET region = '', region_source = '', region_updated_at = ? WHERE id = ?").run(now, id)
      : this.db.prepare("UPDATE hosts SET region = ?, region_source = 'manual', region_updated_at = ? WHERE id = ?").run(region, now, id);
    return info.changes > 0;
  }

  /** 74: mark host for migration (admin reassign); idempotent (keeps the original time once set). */
  requestHostMigrate(id: string, now = Date.now()): boolean {
    const info = this.db.prepare("UPDATE hosts SET pending_migrate_at = COALESCE(pending_migrate_at, ?) WHERE id = ?").run(now, id);
    return info.changes > 0;
  }

  /** 74: clear the pending-migration marker. */
  clearHostMigrate(id: string): boolean {
    const info = this.db.prepare("UPDATE hosts SET pending_migrate_at = NULL WHERE id = ?").run(id);
    return info.changes > 0;
  }

  /** R5/R40 + 74: host → node mapping (dynamic assignment / migration); assignment clears the pending-migration marker. */
  setHostNode(hostId: string, nodeId: string | null): void {
    this.db.prepare("UPDATE hosts SET node_id = ?, pending_migrate_at = NULL WHERE id = ?").run(nodeId, hostId);
  }

  /** 节点路由的主机在线状态（N4 上报）。 */
  setHostOnline(hostId: string, online: boolean): void {
    this.db.prepare("UPDATE hosts SET online = ? WHERE id = ?").run(online ? 1 : 0, hostId);
  }

  listHostsByNode(nodeId: string): HostRow[] {
    return (this.db.prepare("SELECT * FROM hosts WHERE node_id = ? AND revoked_at IS NULL ORDER BY created_at").all(nodeId) as unknown as Array<Record<string, unknown>>).map((r) => this.mapHost(r));
  }

  // ---- refresh tokens ----

  createRefreshToken(userId: number, tokenHash: string, expiresAt: number, now = Date.now()): RefreshRow {
    this.db.prepare("INSERT INTO refresh_tokens (user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?)").run(
      userId,
      tokenHash,
      expiresAt,
      now,
    );
    const row = this.db.prepare("SELECT * FROM refresh_tokens WHERE token_hash = ?").get(tokenHash);
    return this.mapRefresh(row as unknown as Record<string, unknown>);
  }

  findRefreshByHash(tokenHash: string): RefreshRow | null {
    const row = this.db.prepare("SELECT * FROM refresh_tokens WHERE token_hash = ?").get(tokenHash);
    return row === undefined ? null : this.mapRefresh(row as unknown as Record<string, unknown>);
  }

  revokeRefresh(id: number, reason: RefreshRevokeReason, now = Date.now()): void {
    this.db.prepare("UPDATE refresh_tokens SET revoked = 1, revoked_at = ?, revoked_reason = ? WHERE id = ?").run(now, reason, id);
  }

  revokeAllRefreshForUser(userId: number, reason: RefreshRevokeReason, now = Date.now()): void {
    // 全踢：无条件覆盖（含已吊销行），不要加 AND revoked=0——否则 rotation 宽限中的行在改密/封禁后仍可复活。
    this.db.prepare("UPDATE refresh_tokens SET revoked = 1, revoked_at = ?, revoked_reason = ? WHERE user_id = ?").run(now, reason, userId);
  }

  /** 仅当行仍未被吊销时吊销；返回是否由本次调用吊销（并发轮换的 CAS 点）。 */
  revokeRefreshIfActive(id: number, reason: RefreshRevokeReason, now = Date.now()): boolean {
    const info = this.db.prepare("UPDATE refresh_tokens SET revoked = 1, revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked = 0").run(now, reason, id);
    return info.changes > 0;
  }

  /** 清理过期 refresh token（吊销行随 30d expires_at 自然过期；不按 revoked=1 删，以免破坏 60s 宽限判定）。 */
  pruneExpiredRefresh(now = Date.now()): void {
    this.db.prepare("DELETE FROM refresh_tokens WHERE expires_at < ?").run(now);
  }

  // ---- join tokens（用户级注册凭证，05-join-easy）----

  createJoinToken(id: string, label: string | null, ownerId: number, tokenHash: string, expiresAt: number, now = new Date().toISOString()): JoinTokenRow {
    this.db
      .prepare("INSERT INTO join_tokens (id, label, owner_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, label, ownerId, tokenHash, expiresAt, now);
    const row = this.db.prepare("SELECT * FROM join_tokens WHERE id = ?").get(id);
    return this.mapJoinToken(row as unknown as Record<string, unknown>);
  }

  listJoinTokens(ownerId: number): JoinTokenRow[] {
    return (this.db.prepare("SELECT * FROM join_tokens WHERE owner_id = ? ORDER BY created_at").all(ownerId) as unknown as Array<Record<string, unknown>>).map((r) => this.mapJoinToken(r));
  }

  getJoinTokenById(id: string): JoinTokenRow | null {
    const row = this.db.prepare("SELECT * FROM join_tokens WHERE id = ?").get(id);
    return row === undefined ? null : this.mapJoinToken(row as unknown as Record<string, unknown>);
  }

  getJoinTokenByHash(tokenHash: string): JoinTokenRow | null {
    const row = this.db.prepare("SELECT * FROM join_tokens WHERE token_hash = ?").get(tokenHash);
    return row === undefined ? null : this.mapJoinToken(row as unknown as Record<string, unknown>);
  }

  revokeJoinToken(id: string): boolean {
    const info = this.db.prepare("UPDATE join_tokens SET revoked = 1 WHERE id = ?").run(id);
    return info.changes > 0;
  }

  createBindSession(id: string, consumeTokenHash: string, e2eePublicKey: string | null, name: string | null, expiresAt: number, now = new Date().toISOString()): BindSessionRow {
    this.db
      .prepare("INSERT INTO bind_sessions (id, consume_token_hash, e2ee_public_key, name, status, created_at, expires_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)")
      .run(id, consumeTokenHash, e2eePublicKey, name, now, expiresAt);
    return this.getBindSession(id) as BindSessionRow;
  }

  getBindSession(id: string): BindSessionRow | null {
    const row = this.db.prepare("SELECT * FROM bind_sessions WHERE id = ?").get(id);
    return row === undefined ? null : this.mapBindSession(row as unknown as Record<string, unknown>);
  }

  getBindSessionByConsumeTokenHash(hash: string): BindSessionRow | null {
    const row = this.db.prepare("SELECT * FROM bind_sessions WHERE consume_token_hash = ?").get(hash);
    return row === undefined ? null : this.mapBindSession(row as unknown as Record<string, unknown>);
  }

  approveBindSession(id: string, ownerId: number): boolean {
    return this.db.prepare("UPDATE bind_sessions SET owner_id = ?, status = 'approved' WHERE id = ? AND status = 'pending'").run(ownerId, id).changes > 0;
  }

  consumeBindSession(id: string): boolean {
    return this.db.prepare("UPDATE bind_sessions SET status = 'consumed' WHERE id = ? AND status = 'approved'").run(id).changes > 0;
  }

  pruneExpiredBindSessions(now = Date.now()): void {
    this.db.prepare("DELETE FROM bind_sessions WHERE expires_at < ?").run(now);
  }

  pruneExpiredJoinTokens(now = Date.now()): void {
    this.db.prepare("DELETE FROM join_tokens WHERE expires_at < ?").run(now);
  }

  // ---- users：邮箱 / 2FA / 锁定 ----

  /** 绑定/换绑邮箱（email_verified 清零，需重新验证）。 */
  setEmail(id: number, email: string): void {
    this.db.prepare("UPDATE users SET email = ?, email_verified = 0 WHERE id = ?").run(email, id);
  }

  setEmailVerified(id: number): void {
    this.db.prepare("UPDATE users SET email_verified = 1 WHERE id = ?").run(id);
  }

  /** 解绑邮箱（清 email + verified）。 */
  clearEmail(id: number): void {
    this.db.prepare("UPDATE users SET email = NULL, email_verified = 0 WHERE id = ?").run(id);
  }

  /** 解绑微信（清网站应用 openid + 移动应用 openid + unionid + 昵称头像）。 */
  clearWechat(id: number): void {
    this.db
      .prepare("UPDATE users SET wxweb_openid = NULL, wxapp_openid = NULL, wechat_unionid = NULL, wechat_nickname = NULL, wechat_avatar = NULL WHERE id = ?")
      .run(id);
  }

  /** 解绑 Apple（清 sub/email/姓名 + 删令牌）。 */
  clearApple(id: number): void {
    this.db.prepare("UPDATE users SET apple_sub = NULL, apple_email = NULL, apple_full_name = NULL WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM apple_tokens WHERE user_id = ?").run(id);
  }

  setTotpSecret(id: number, secret: string): void {
    this.db.prepare("UPDATE users SET totp_secret = ? WHERE id = ?").run(secret, id);
  }

  clearTotpSecret(id: number): void {
    this.db.prepare("UPDATE users SET totp_secret = NULL WHERE id = ?").run(id);
  }

  getUserByEmail(email: string): UserRow | null {
    const row = this.db.prepare("SELECT * FROM users WHERE email = ?").get(email);
    return row === undefined ? null : this.mapUser(row as unknown as Record<string, unknown>);
  }

  getUserByWxwebOpenid(openid: string): UserRow | null {
    const row = this.db.prepare("SELECT * FROM users WHERE wxweb_openid = ?").get(openid);
    return row === undefined ? null : this.mapUser(row as unknown as Record<string, unknown>);
  }

  getUserByWxappOpenid(appOpenid: string): UserRow | null {
    const row = this.db.prepare("SELECT * FROM users WHERE wxapp_openid = ?").get(appOpenid);
    return row === undefined ? null : this.mapUser(row as unknown as Record<string, unknown>);
  }

  getUserByWechatUnionid(unionid: string): UserRow | null {
    const row = this.db.prepare("SELECT * FROM users WHERE wechat_unionid = ?").get(unionid);
    return row === undefined ? null : this.mapUser(row as unknown as Record<string, unknown>);
  }

  getUserByAppleSub(sub: string): UserRow | null {
    const row = this.db.prepare("SELECT * FROM users WHERE apple_sub = ?").get(sub);
    return row === undefined ? null : this.mapUser(row as unknown as Record<string, unknown>);
  }

  /** Apple 登录自动建号：active + 不可用密码（禁密码登录）+ apple 身份字段。 */
  createAppleUser(name: string, sub: string, email: string | null, fullName: string | null, now = new Date().toISOString()): UserRow {
    const info = this.db
      .prepare(
        "INSERT INTO users (name, password_hash, created_at, must_change, account_status, apple_sub, apple_email, apple_full_name) VALUES (?, '!apple', ?, 0, 'active', ?, ?, ?)",
      )
      .run(name, now, sub, email, fullName);
    const id = Number(info.lastInsertRowid);
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    return this.mapUser(row as unknown as Record<string, unknown>);
  }

  /** 绑定/补记 Apple 身份（首次的 email/fullName）。 */
  bindApple(id: number, sub: string, email: string | null, fullName: string | null): void {
    this.db
      .prepare("UPDATE users SET apple_sub = ?, apple_email = ?, apple_full_name = ? WHERE id = ?")
      .run(sub, email, fullName, id);
  }

  /** 存 Apple 令牌（**已加密**密文；加密在调用方，DB 不感知明文）。 */
  storeAppleTokens(userId: number, refreshTokenEnc: string | null, accessTokenEnc: string | null, nowMs = Date.now()): void {
    this.db
      .prepare(
        "INSERT INTO apple_tokens (user_id, refresh_token, access_token, updated_at) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(user_id) DO UPDATE SET refresh_token = excluded.refresh_token, access_token = excluded.access_token, updated_at = excluded.updated_at",
      )
      .run(userId, refreshTokenEnc, accessTokenEnc, nowMs);
  }

  getAppleTokens(userId: number): { refreshTokenEnc: string | null; accessTokenEnc: string | null; updatedAt: number } | null {
    const row = this.db.prepare("SELECT * FROM apple_tokens WHERE user_id = ?").get(userId) as
      | { refresh_token: string | null; access_token: string | null; updated_at: number }
      | undefined;
    if (row === undefined) return null;
    return {
      refreshTokenEnc: row.refresh_token === null || row.refresh_token === undefined ? null : String(row.refresh_token),
      accessTokenEnc: row.access_token === null || row.access_token === undefined ? null : String(row.access_token),
      updatedAt: Number(row.updated_at ?? 0),
    };
  }

  deleteAppleTokens(userId: number): void {
    this.db.prepare("DELETE FROM apple_tokens WHERE user_id = ?").run(userId);
  }

  /** 登录失败计数 +1，返回新值。 */
  incrementFailedAttempts(id: number): number {
    this.db.prepare("UPDATE users SET failed_attempts = failed_attempts + 1 WHERE id = ?").run(id);
    return this.getUserById(id)?.failedAttempts ?? 0;
  }

  /** 触发锁定：设 locked_until 并清失败计数（解锁后重新计数）。 */
  lockAccount(id: number, lockedUntil: number): void {
    this.db.prepare("UPDATE users SET locked_until = ?, failed_attempts = 0 WHERE id = ?").run(lockedUntil, id);
  }

  /** 登录成功：清失败计数。 */
  clearFailedAttempts(id: number): void {
    this.db.prepare("UPDATE users SET failed_attempts = 0 WHERE id = ?").run(id);
  }

  /** 记录最近一次成功登录时间（feature 16；登录成功各通道调用）。 */
  touchLastLogin(id: number, now = Date.now()): void {
    this.db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").run(now, id);
  }

  /** admin 解锁：清失败计数 + 清锁定。 */
  unlockAccount(id: number): void {
    this.db.prepare("UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = ?").run(id);
  }

  // ---- host 共享（owner/member）----

  shareHost(hostId: string, userId: number, role: string, viaIdentifier: string | null = null, now = new Date().toISOString()): void {
    this.db.prepare("INSERT OR REPLACE INTO host_share (host_id, user_id, role, created_at, via_identifier) VALUES (?, ?, ?, ?, ?)").run(hostId, userId, role, now, viaIdentifier);
  }

  revokeShare(hostId: string, userId: number): boolean {
    const info = this.db.prepare("DELETE FROM host_share WHERE host_id = ? AND user_id = ?").run(hostId, userId);
    return info.changes > 0;
  }

  getShare(hostId: string, userId: number): HostShareRow | null {
    const row = this.db.prepare("SELECT * FROM host_share WHERE host_id = ? AND user_id = ?").get(hostId, userId);
    return row === undefined ? null : this.mapHostShare(row as unknown as Record<string, unknown>);
  }

  /** host 的共享成员列表（join users 取 name）。 */
  listShares(hostId: string): Array<{ userId: number; name: string; displayName: string | null; viaIdentifier: string | null; email: string | null; phone: string | null; role: string; createdAt: string }> {
    return (this.db
      .prepare("SELECT s.user_id, s.role, s.created_at, s.via_identifier, u.name, u.display_name, u.email, u.phone FROM host_share s JOIN users u ON u.id = s.user_id WHERE s.host_id = ? ORDER BY s.created_at")
      .all(hostId) as unknown as Array<Record<string, unknown>>).map((r) => ({
      userId: Number(r.user_id),
      name: String(r.name),
      displayName: r.display_name === null || r.display_name === undefined ? null : String(r.display_name),
      viaIdentifier: r.via_identifier === null || r.via_identifier === undefined ? null : String(r.via_identifier),
      email: r.email === null || r.email === undefined ? null : String(r.email),
      phone: r.phone === null || r.phone === undefined ? null : String(r.phone),
      role: String(r.role),
      createdAt: String(r.created_at),
    }));
  }

  /** 用户可见的全部 host（owner ∪ 被共享 member）。 */
  listHostsForUser(userId: number): HostRow[] {
    return (this.db
      .prepare(
        "SELECT DISTINCT h.* FROM hosts h LEFT JOIN host_share s ON s.host_id = h.id WHERE (h.owner_id = ? OR s.user_id = ?) AND h.revoked_at IS NULL ORDER BY h.created_at",
      )
      .all(userId, userId) as unknown as Array<Record<string, unknown>>).map((r) => this.mapHost(r));
  }

  /** 覆盖写主机的类型与版本（63-bind-agent-box）；未提供的字段保持原值。 */
  setHostMeta(hostId: string, deviceKind: string | null, versionsJson: string | null): boolean {
    const sets: string[] = [];
    const args: Array<string | null> = [];
    if (deviceKind !== null) {
      sets.push("device_kind = ?");
      args.push(deviceKind);
    }
    if (versionsJson !== null) {
      sets.push("versions_json = ?");
      args.push(versionsJson);
    }
    if (sets.length === 0) return false;
    const info = this.db
      .prepare(`UPDATE hosts SET ${sets.join(", ")} WHERE id = ? AND revoked_at IS NULL`)
      .run(...args, hostId);
    return Number(info.changes) > 0;
  }

  /** 覆盖写主机启动状态（71 D3）：跨实例共享；调用方先做「值变了才写」去重。 */
  setHostStatus(hostId: string, status: string, at: number): boolean {
    const info = this.db
      .prepare("UPDATE hosts SET status = ?, status_at = ? WHERE id = ? AND revoked_at IS NULL")
      .run(status, at, hostId);
    return Number(info.changes) > 0;
  }

  isHostOwner(hostId: string, userId: number): boolean {
    const host = this.getHostById(hostId);
    return host !== null && host.ownerId === userId;
  }

  // ---- 用量统计（11-usage-analytics）----

  /** 幂等 UPSERT 一天的用量（端侧上报的当天累计值，重复上报结果一致）。 */
  /** 幂等 UPSERT 一天用量：同一 `(user_id, host_id, date, instance_id)` 内按字段 `MAX` 合并；
   *  跨实例（重启 = 新 instanceId）由查询侧 `SUM` 聚合。 */
  upsertUsageDaily(
    userId: number,
    day: {
      date: string;
      relaySeconds: number;
      relayBytesUp: number;
      relayBytesDown: number;
      directBytesUp: number;
      directBytesDown: number;
      cloudAsrSeconds: number;
      localAsrSeconds: number;
      cloudTtsChars: number;
      localTtsChars: number;
      sessions: number;
    },
    meta: { hostId?: string; instanceId?: string; source?: string } = {},
    now = Date.now(),
  ): void {
    this.db.prepare(USAGE_UPSERT_SQL).run(
      userId,
      meta.hostId ?? "",
      day.date,
      meta.instanceId ?? "",
      meta.source ?? "",
      day.relaySeconds,
      day.relayBytesUp,
      day.relayBytesDown,
      day.directBytesUp,
      day.directBytesDown,
      day.cloudAsrSeconds,
      day.localAsrSeconds,
      day.cloudTtsChars,
      day.localTtsChars,
      day.sessions,
      now,
    );
  }

  /** 批量 upsert（每 chunk 一个事务）；供 usage accumulator 的分钟级 flush 使用。 */
  upsertUsageDailyBatch(rows: UsageBatchRow[], chunkSize = 500): number {
    if (rows.length === 0) return 0;
    const stmt = this.db.prepare(USAGE_UPSERT_SQL);
    let written = 0;
    for (let i = 0; i < rows.length; i += chunkSize) {
      const chunk = rows.slice(i, i + chunkSize);
      // SAVEPOINT（可嵌套）：flush 可能在请求路径的跨日 roll 中触发，外层可能已 BEGIN。
      const sp = `usage_chunk_${i}`;
      this.db.exec(`SAVEPOINT ${sp}`);
      try {
        for (const r of chunk) {
          stmt.run(
            r.userId,
            r.meta.hostId ?? "",
            r.day.date,
            r.meta.instanceId ?? "",
            r.meta.source ?? "",
            r.day.relaySeconds,
            r.day.relayBytesUp,
            r.day.relayBytesDown,
            r.day.directBytesUp,
            r.day.directBytesDown,
            r.day.cloudAsrSeconds,
            r.day.localAsrSeconds,
            r.day.cloudTtsChars,
            r.day.localTtsChars,
            r.day.sessions,
            Date.now(),
          );
        }
        this.db.exec(`RELEASE ${sp}`);
      } catch (err) {
        this.db.exec(`ROLLBACK TO ${sp}`);
        this.db.exec(`RELEASE ${sp}`);
        throw err;
      }
      written += chunk.length;
    }
    return written;
  }

  /** 某用户 [from, to]（含）区间的日序列（跨 host/instance 求和），按 date 升序。 */
  listUsageDaily(userId: number, from: string, to: string): UsageDayRow[] {
    return (this.db
      .prepare(
        `SELECT date,
                SUM(relay_seconds) AS relay_seconds,
                SUM(relay_bytes_up) AS relay_bytes_up,
                SUM(relay_bytes_down) AS relay_bytes_down,
                SUM(direct_bytes_up) AS direct_bytes_up,
                SUM(direct_bytes_down) AS direct_bytes_down,
                SUM(cloud_asr_seconds) AS cloud_asr_seconds,
                SUM(local_asr_seconds) AS local_asr_seconds,
                SUM(cloud_tts_chars) AS cloud_tts_chars,
                SUM(local_tts_chars) AS local_tts_chars,
                SUM(sessions) AS sessions
         FROM usage_daily WHERE user_id = ? AND date >= ? AND date <= ? GROUP BY date ORDER BY date`,
      )
      .all(userId, from, to) as unknown as Array<Record<string, unknown>>).map((r) => this.mapUsageDay(r));
  }

  /** 某主机 [from, to]（含）区间的日序列（跨访问者/实例求和），按 date 升序 —— owner 视图。 */
  listUsageDailyByHost(hostId: string, from: string, to: string): UsageDayRow[] {
    return (this.db
      .prepare(
        `SELECT date,
                SUM(relay_seconds) AS relay_seconds,
                SUM(relay_bytes_up) AS relay_bytes_up,
                SUM(relay_bytes_down) AS relay_bytes_down,
                SUM(direct_bytes_up) AS direct_bytes_up,
                SUM(direct_bytes_down) AS direct_bytes_down,
                SUM(cloud_asr_seconds) AS cloud_asr_seconds,
                SUM(local_asr_seconds) AS local_asr_seconds,
                SUM(cloud_tts_chars) AS cloud_tts_chars,
                SUM(local_tts_chars) AS local_tts_chars,
                SUM(sessions) AS sessions
         FROM usage_daily WHERE host_id = ? AND date >= ? AND date <= ? GROUP BY date ORDER BY date`,
      )
      .all(hostId, from, to) as unknown as Array<Record<string, unknown>>).map((r) => this.mapUsageDay(r));
  }

  /** 清理早于 [date] 的按天用量（R12：保留 90 天）。 */
  deleteUsageOlderThan(date: string): void {
    this.db.prepare("DELETE FROM usage_daily WHERE date < ?").run(date);
  }

  private mapUsageDay(r: Record<string, unknown>): UsageDayRow {
    return {
      id: Number(r.id ?? 0),
      userId: Number(r.user_id ?? 0),
      date: String(r.date),
      relaySeconds: Number(r.relay_seconds ?? 0),
      relayBytesUp: Number(r.relay_bytes_up ?? 0),
      relayBytesDown: Number(r.relay_bytes_down ?? 0),
      directBytesUp: Number(r.direct_bytes_up ?? 0),
      directBytesDown: Number(r.direct_bytes_down ?? 0),
      cloudAsrSeconds: Number(r.cloud_asr_seconds ?? 0),
      localAsrSeconds: Number(r.local_asr_seconds ?? 0),
      cloudTtsChars: Number(r.cloud_tts_chars ?? 0),
      localTtsChars: Number(r.local_tts_chars ?? 0),
      sessions: Number(r.sessions ?? 0),
      updatedAt: Number(r.updated_at ?? 0),
    };
  }

  // ---- 审计 ----

  recordAudit(userId: number | null, event: string, detail: unknown, ip: string, now = Date.now(), opts?: { source?: string; actorUserId?: number | null }): void {
    this.db.prepare("INSERT INTO audit_events (user_id, event, detail_json, ip, created_at, source, actor_user_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      userId,
      event,
      JSON.stringify(detail ?? {}),
      ip,
      now,
      opts?.source ?? "user",
      opts?.actorUserId ?? null,
    );
  }

  /** 审计事件（旧接口：最多 1000 条，供 CSV / 详情页 / 风控等使用）。 */
  listAudit(filter: { userId?: number; event?: string; since?: number; source?: string } = {}): AuditEventRow[] {
    return this.listAuditPage(filter, 1000, 0).rows;
  }

  /** 审计事件分页（管理台列表）：返回 { rows, total }。 */
  listAuditPage(filter: { userId?: number; event?: string; since?: number; source?: string } = {}, limit = 50, offset = 0): { rows: AuditEventRow[]; total: number } {
    const clauses: string[] = [];
    const params: Array<number | string> = [];
    if (filter.userId !== undefined) {
      clauses.push("user_id = ?");
      params.push(filter.userId);
    }
    if (filter.event !== undefined) {
      clauses.push("event = ?");
      params.push(filter.event);
    }
    if (filter.since !== undefined) {
      clauses.push("created_at >= ?");
      params.push(filter.since);
    }
    if (filter.source !== undefined) {
      clauses.push("source = ?");
      params.push(filter.source);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM audit_events${where}`).get(...params) as { c: number }).c);
    const rows = (this.db.prepare(`SELECT * FROM audit_events${where} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as unknown as Array<
      Record<string, unknown>
    >).map((r) => this.mapAudit(r));
    return { rows, total };
  }

  pruneAudit(beforeMs: number): void {
    this.db.prepare("DELETE FROM audit_events WHERE created_at < ?").run(beforeMs);
  }

  // ---- 算术验证码（71 B2：跨实例；与 captcha.ts 的 TTL/一次性语义对齐）----

  createCaptchaChallenge(token: string, answer: number, expiresAt: number): void {
    this.db.prepare("INSERT OR REPLACE INTO captcha_challenges (token, answer, expires_at) VALUES (?, ?, ?)").run(token, answer, expiresAt);
  }

  /** 原子 consume：删掉并返回答案（同一 token 只有一次成功）；过期/不存在 → null。 */
  consumeCaptchaChallenge(token: string, now = Date.now()): { answer: number } | null {
    const row = this.db
      .prepare("DELETE FROM captcha_challenges WHERE token = ? AND expires_at > ? RETURNING answer")
      .get(token, now) as { answer: number } | undefined;
    return row === undefined ? null : { answer: Number(row.answer) };
  }

  pruneExpiredCaptchaChallenges(now = Date.now()): void {
    this.db.prepare("DELETE FROM captcha_challenges WHERE expires_at <= ?").run(now);
  }

  // ---- 微信 OAuth 流程态（71 B3：跨实例；一次性由原子 consume 保证）----

  setWechatFlow(token: string, kind: string, userId: number | null, payload: string, ip: string | null, expiresAt: number): void {
    this.db
      .prepare("INSERT OR REPLACE INTO wechat_flows (token, kind, user_id, payload, ip, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(token, kind, userId, payload, ip, expiresAt);
  }

  /** 读取（不消费）；过期/不存在/kind 不符 → null。 */
  getWechatFlow(token: string, kind: string, now = Date.now()): { payload: string; userId: number | null } | null {
    const row = this.db
      .prepare("SELECT payload, user_id FROM wechat_flows WHERE token = ? AND kind = ? AND expires_at > ?")
      .get(token, kind, now) as { payload: string; user_id: number | null } | undefined;
    return row === undefined ? null : { payload: String(row.payload), userId: row.user_id === null ? null : Number(row.user_id) };
  }

  /** 原子消费（一次性）：DELETE ... RETURNING；过期/不存在/kind 不符 → null。 */
  consumeWechatFlow(token: string, kind: string, now = Date.now()): { payload: string; userId: number | null } | null {
    const row = this.db
      .prepare("DELETE FROM wechat_flows WHERE token = ? AND kind = ? AND expires_at > ? RETURNING payload, user_id")
      .get(token, kind, now) as { payload: string; user_id: number | null } | undefined;
    return row === undefined ? null : { payload: String(row.payload), userId: row.user_id === null ? null : Number(row.user_id) };
  }

  pruneExpiredWechatFlows(now = Date.now()): void {
    this.db.prepare("DELETE FROM wechat_flows WHERE expires_at <= ?").run(now);
  }

  // ---- 主机吊销下行（71 B5：多实例 hub 不持隧道，relay 经 N5 断开）----

  revokeHost(hostId: string, now = Date.now()): void {
    this.db.prepare("INSERT OR REPLACE INTO host_revocations (host_id, revoked_at) VALUES (?, ?)").run(hostId, now);
  }

  /** 近期吊销（TTL 内幂等重发；广播到同区所有 relay，不按节点定向）。 */
  listRecentRevocations(sinceMs: number): string[] {
    return (this.db.prepare("SELECT host_id FROM host_revocations WHERE revoked_at >= ? ORDER BY revoked_at").all(sinceMs) as Array<{ host_id: string }>).map((r) => r.host_id);
  }

  pruneRevocations(beforeMs: number): void {
    this.db.prepare("DELETE FROM host_revocations WHERE revoked_at < ?").run(beforeMs);
  }

  // ---- hub 实例自注册（71 B6：实例发现；relay 经 N5 拿到同区实例列表）----

  upsertHubInstance(url: string, region: string, version: string | null, now = Date.now()): void {
    this.db
      .prepare("INSERT OR REPLACE INTO hub_instances (url, region, version, started_at, last_seen_at) VALUES (?, ?, ?, ?, ?)")
      .run(url, region, version, now, now);
  }

  touchHubInstance(url: string, now = Date.now()): void {
    this.db.prepare("UPDATE hub_instances SET last_seen_at = ? WHERE url = ?").run(now, url);
  }

  /** 活跃实例（last_seen_at > sinceMs）；按 region 过滤 + url 稳定排序（relay 游标不乱序）。 */
  listHubInstances(sinceMs: number, region?: string): Array<{ url: string; region: string; version: string | null; lastSeenAt: number }> {
    const rows = region === undefined
      ? this.db.prepare("SELECT url, region, version, last_seen_at FROM hub_instances WHERE last_seen_at > ? ORDER BY url").all(sinceMs)
      : this.db.prepare("SELECT url, region, version, last_seen_at FROM hub_instances WHERE last_seen_at > ? AND region = ? ORDER BY url").all(sinceMs, region);
    return (rows as Array<Record<string, unknown>>).map((r) => ({
      url: String(r.url),
      region: String(r.region),
      version: r.version === null || r.version === undefined ? null : String(r.version),
      lastSeenAt: Number(r.last_seen_at),
    }));
  }

  pruneHubInstances(beforeMs: number): void {
    this.db.prepare("DELETE FROM hub_instances WHERE last_seen_at < ?").run(beforeMs);
  }

  // ---- 产品分析事件（57-retention-analytics，Phase 2）----

  private mapAnalyticsEvent(row: Record<string, unknown>): AnalyticsEventRow {
    return {
      id: Number(row.id),
      event: String(row.event),
      userId: row.user_id === null || row.user_id === undefined ? null : Number(row.user_id),
      deviceId: String(row.device_id),
      ts: Number(row.ts),
      props: String(row.props),
      eventId: String(row.event_id),
      createdAt: Number(row.created_at),
    };
  }

  private mapAnalyticsDaily(row: Record<string, unknown>): AnalyticsDailyRow {
    return {
      day: String(row.day),
      userId: Number(row.user_id),
      event: String(row.event),
      count: Number(row.count),
    };
  }

  /** 幂等写入：明细 INSERT OR IGNORE 后，仅当真正插入（非重试）且已登录才聚合，保证明细与日聚合一致。返回是否真正插入（false=重试被去重）。 */
  recordAnalyticsEvent(input: { event: string; userId: number | null; deviceId: string; ts: number; props?: unknown; eventId: string }): boolean {
    const day = new Date(input.ts + 8 * 3600_000).toISOString().slice(0, 10); // UTC+8 日界
    this.db.exec("BEGIN");
    try {
      const info = this.db
        .prepare("INSERT OR IGNORE INTO analytics_events (event, user_id, device_id, ts, props, event_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(input.event, input.userId, input.deviceId, input.ts, JSON.stringify(input.props ?? {}), input.eventId, Date.now());
      if (Number(info.changes) > 0 && input.userId !== null) {
        this.db
          .prepare("INSERT INTO analytics_daily (day, user_id, event, count) VALUES (?, ?, ?, 1) ON CONFLICT(day, user_id, event) DO UPDATE SET count = count + 1")
          .run(day, input.userId, input.event);
        // 首注台账：只在用户首次出现时落一行（幂等），读侧 O(用户数) 而非全表扫。
        this.db
          .prepare("INSERT OR IGNORE INTO analytics_first_seen (user_id, first_day) VALUES (?, ?)")
          .run(input.userId, day);
      }
      this.db.exec("COMMIT");
      return Number(info.changes) > 0;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** 读事件明细；`event` 可选（缺省 = 全部事件）。付费尝试等低频事件按 kind 细分时用 `event='purchase_start'` 过滤。 */
  listAnalyticsEvents(fromMs: number, toMs: number, event?: string): AnalyticsEventRow[] {
    const rows = event === undefined
      ? this.db.prepare("SELECT * FROM analytics_events WHERE ts >= ? AND ts <= ? ORDER BY ts ASC").all(fromMs, toMs)
      : this.db.prepare("SELECT * FROM analytics_events WHERE event = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC").all(event, fromMs, toMs);
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapAnalyticsEvent(r));
  }

  /** 日聚合（产品分析读侧，O(聚合行) 而非 O(明细)）。 */
  listAnalyticsDaily(fromDay: string, toDay: string): AnalyticsDailyRow[] {
    const rows = this.db.prepare("SELECT * FROM analytics_daily WHERE day >= ? AND day <= ? ORDER BY day ASC").all(fromDay, toDay) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAnalyticsDaily(r));
  }

  /** 用户首次活跃日（留存 cohort 分母）：analytics_daily 按 user_id 取 MIN(day)。 */
  listAnalyticsFirstSeen(): Array<{ userId: number; firstDay: string }> {
    const rows = this.db.prepare("SELECT user_id, first_day FROM analytics_first_seen").all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({ userId: Number(r.user_id), firstDay: String(r.first_day) }));
  }

  /** 清理过期事件明细（R8：明细保留 90 天；日聚合长期，不清理）。 */
  pruneAnalyticsEvents(beforeMs: number): void {
    this.db.prepare("DELETE FROM analytics_events WHERE ts < ?").run(beforeMs);
  }

  /** 在线一致快照：VACUUM INTO 导出当前库到目标文件（运行中安全，不中断服务）。 */
  backupTo(targetPath: string): void {
    const escaped = targetPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  // ---- 邮件验证码 / 重置码 ----

  createEmailCode(userId: number, email: string, purpose: string, codeHash: string, expiresAt: number, now = Date.now()): EmailCodeRow {
    // 同 email+purpose 只留最新一条
    this.db.prepare("DELETE FROM email_codes WHERE email = ? AND purpose = ?").run(email, purpose);
    this.db
      .prepare("INSERT INTO email_codes (user_id, email, purpose, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(userId, email, purpose, codeHash, expiresAt, now);
    const row = this.db.prepare("SELECT * FROM email_codes WHERE email = ? AND purpose = ? ORDER BY id DESC LIMIT 1").get(email, purpose);
    return this.mapEmailCode(row as unknown as Record<string, unknown>);
  }

  getEmailCodeByEmail(email: string, purpose: string): EmailCodeRow | null {
    const row = this.db.prepare("SELECT * FROM email_codes WHERE email = ? AND purpose = ? ORDER BY id DESC LIMIT 1").get(email, purpose);
    return row === undefined ? null : this.mapEmailCode(row as unknown as Record<string, unknown>);
  }

  incrementCodeAttempts(id: number): void {
    this.db.prepare("UPDATE email_codes SET attempts = attempts + 1 WHERE id = ?").run(id);
  }

  deleteEmailCodes(email: string): void {
    this.db.prepare("DELETE FROM email_codes WHERE email = ?").run(email);
  }

  // ---- 手机号 / 账号状态 / 计费状态（08-saas）----

  getUserByPhone(phone: string): UserRow | null {
    const row = this.db.prepare("SELECT * FROM users WHERE phone = ?").get(phone);
    return row === undefined ? null : this.mapUser(row as unknown as Record<string, unknown>);
  }

  setPhone(id: number, phone: string): void {
    this.db.prepare("UPDATE users SET phone = ?, phone_verified = 0 WHERE id = ?").run(phone, id);
  }

  setPhoneVerified(id: number): void {
    this.db.prepare("UPDATE users SET phone_verified = 1 WHERE id = ?").run(id);
  }

  clearPhone(id: number): void {
    this.db.prepare("UPDATE users SET phone = NULL, phone_verified = 0 WHERE id = ?").run(id);
  }

  setAccountStatus(id: number, status: string): void {
    this.db.prepare("UPDATE users SET account_status = ? WHERE id = ?").run(status, id);
  }

  /** 设置角色（user | readonly | operator | admin）。 */
  setRole(id: number, role: string): void {
    this.db.prepare("UPDATE users SET role = ? WHERE id = ?").run(role, id);
  }

  /** 设置展示名（可重名、可改；调用方负责校验非空）。 */
  setDisplayName(id: number, displayName: string): void {
    this.db.prepare("UPDATE users SET display_name = ? WHERE id = ?").run(displayName, id);
  }

  /** 进入试用：plan_status=trial + 起止时间。 */
  startTrial(id: number, nowMs: number, expiresAtMs: number): void {
    this.db.prepare("UPDATE users SET plan_status = 'trial', trial_started_at = ?, plan_expires_at = ? WHERE id = ?").run(nowMs, expiresAtMs, id);
  }

  /** 设置计费状态（subscribed/grace/free/NULL）+ 到期时间；非 free 时清 free_since_at。 */
  setPlan(id: number, status: string | null, expiresAtMs: number | null): void {
    this.db.prepare("UPDATE users SET plan_status = ?, plan_expires_at = ?, free_since_at = NULL WHERE id = ?").run(status, expiresAtMs, id);
  }

  /** 标记降级到免费档的时间（30 天 host 数据保留起点）。 */
  setFreeSince(id: number, ts: number): void {
    this.db.prepare("UPDATE users SET free_since_at = ? WHERE id = ?").run(ts, id);
  }

  /** 删除 free 且超保留期的用户 host（含共享残留）；返回删除 host 数。 */
  purgeExpiredFreeHosts(now: number, retentionMs: number): number {
    const rows = this.db
      .prepare("SELECT id FROM users WHERE plan_status = 'free' AND free_since_at IS NOT NULL AND free_since_at < ?")
      .all(now - retentionMs) as unknown as Array<{ id: number }>;
    let count = 0;
    for (const r of rows) {
      this.db.prepare("DELETE FROM host_share WHERE host_id IN (SELECT id FROM hosts WHERE owner_id = ?)").run(r.id);
      const info = this.db.prepare("DELETE FROM hosts WHERE owner_id = ?").run(r.id);
      count += Number(info.changes);
    }
    return count;
  }

  // ---- 短信验证码（镜像 email_codes）----

  createSmsCode(userId: number, phone: string, purpose: string, codeHash: string, expiresAt: number, now = Date.now()): SmsCodeRow {
    this.db.prepare("DELETE FROM sms_codes WHERE phone = ? AND purpose = ?").run(phone, purpose);
    this.db
      .prepare("INSERT INTO sms_codes (user_id, phone, purpose, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(userId, phone, purpose, codeHash, expiresAt, now);
    const row = this.db.prepare("SELECT * FROM sms_codes WHERE phone = ? AND purpose = ? ORDER BY id DESC LIMIT 1").get(phone, purpose);
    return this.mapSmsCode(row as unknown as Record<string, unknown>);
  }

  getSmsCodeByPhone(phone: string, purpose: string): SmsCodeRow | null {
    const row = this.db.prepare("SELECT * FROM sms_codes WHERE phone = ? AND purpose = ? ORDER BY id DESC LIMIT 1").get(phone, purpose);
    return row === undefined ? null : this.mapSmsCode(row as unknown as Record<string, unknown>);
  }

  incrementSmsCodeAttempts(id: number): void {
    this.db.prepare("UPDATE sms_codes SET attempts = attempts + 1 WHERE id = ?").run(id);
  }

  deleteSmsCodes(phone: string): void {
    this.db.prepare("DELETE FROM sms_codes WHERE phone = ?").run(phone);
  }

  // ---- 订阅 / 订单 / 支付（S2）----

  createSubscription(
    userId: number,
    planId: string,
    startedAt: number,
    expiresAt: number,
    now = Date.now(),
    opts?: { channel?: string | null; subscriptionId?: string | null; willRenew?: boolean },
  ): SubscriptionRow {
    const info = this.db
      .prepare("INSERT INTO subscriptions (user_id, plan_id, status, started_at, expires_at, created_at, channel, subscription_id, will_renew) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?)")
      .run(userId, planId, startedAt, expiresAt, now, opts?.channel ?? null, opts?.subscriptionId ?? null, opts?.willRenew ? 1 : 0);
    const row = this.db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(Number(info.lastInsertRowid));
    return this.mapSubscription(row as unknown as Record<string, unknown>);
  }

  /** 并发幂等的建订阅：同 subscription_id 已存在则返回既有行（created=false），否则插入（created=true）。
   *  依赖 unique(subscription_id) 兜底；INSERT OR IGNORE 命中唯一约束时 changes=0，再回读既有行交调用方走更新。 */
  createSubscriptionIfAbsent(
    userId: number,
    planId: string,
    startedAt: number,
    expiresAt: number,
    now = Date.now(),
    opts?: { channel?: string | null; subscriptionId?: string | null; willRenew?: boolean },
  ): { row: SubscriptionRow; created: boolean } {
    const subscriptionId = opts?.subscriptionId ?? null;
    const info = this.db
      .prepare("INSERT OR IGNORE INTO subscriptions (user_id, plan_id, status, started_at, expires_at, created_at, channel, subscription_id, will_renew) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?)")
      .run(userId, planId, startedAt, expiresAt, now, opts?.channel ?? null, subscriptionId, opts?.willRenew ? 1 : 0);
    if (info.changes > 0) {
      const row = this.db.prepare("SELECT * FROM subscriptions WHERE id = ?").get(Number(info.lastInsertRowid));
      return { row: this.mapSubscription(row as unknown as Record<string, unknown>), created: true };
    }
    // 命中唯一约束（并发已建）→ 回读既有行，调用方走更新路径收敛到期/状态。
    const existing = subscriptionId === null ? null : this.getSubscriptionBySubscriptionId(subscriptionId);
    if (existing === null) {
      // 理论上不可达（changes=0 只可能因唯一约束或其它约束忽略）；防御性失败，避免静默丢行。
      throw new Error("createSubscriptionIfAbsent: conflict without existing row");
    }
    return { row: existing, created: false };
  }

  getActiveSubscription(userId: number): SubscriptionRow | null {
    const row = this.db.prepare("SELECT * FROM subscriptions WHERE user_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1").get(userId);
    return row === undefined ? null : this.mapSubscription(row as unknown as Record<string, unknown>);
  }

  setSubscriptionStatus(id: number, status: string): void {
    this.db.prepare("UPDATE subscriptions SET status = ? WHERE id = ?").run(status, id);
  }

  /** 按平台订阅实体 ID（unicpay subscriptionId）查订阅，用于 webhook 幂等去重。 */
  getSubscriptionBySubscriptionId(subscriptionId: string): SubscriptionRow | null {
    const row = this.db.prepare("SELECT * FROM subscriptions WHERE subscription_id = ? LIMIT 1").get(subscriptionId);
    return row === undefined ? null : this.mapSubscription(row as unknown as Record<string, unknown>);
  }

  /** 按 subscriptionId 更新订阅状态（生命周期事件同实体，续订/宽限/到期/换档复用同一行）。 */
  updateSubscriptionBySubscriptionId(subscriptionId: string, planId: string, status: string, expiresAt: number, willRenew: boolean): void {
    this.db.prepare("UPDATE subscriptions SET plan_id = ?, status = ?, expires_at = ?, will_renew = ? WHERE subscription_id = ?").run(planId, status, expiresAt, willRenew ? 1 : 0, subscriptionId);
  }

  createOrder(id: string, userId: number, planId: string, amountCny: number, now = Date.now()): OrderRow {
    this.db.prepare("INSERT INTO orders (id, user_id, plan_id, amount_cny, status, created_at) VALUES (?, ?, ?, ?, 'created', ?)").run(id, userId, planId, amountCny, now);
    const row = this.db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
    return this.mapOrder(row as unknown as Record<string, unknown>);
  }

  getOrder(id: string): OrderRow | null {
    const row = this.db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
    return row === undefined ? null : this.mapOrder(row as unknown as Record<string, unknown>);
  }

  /** 34-payment-order-check：落库平台查单凭据（发起下单成功后调用一次）。 */
  setOrderUnicpayRefs(id: string, ticket: string, paymentId: string): void {
    this.db.prepare("UPDATE orders SET ticket = ?, payment_id = ? WHERE id = ?").run(ticket, paymentId, id);
  }

  markOrderPaid(id: string, channel: string, outId: string | null, paidAt = Date.now()): void {
    this.db.prepare("UPDATE orders SET status = 'paid', channel = ?, out_id = ?, paid_at = ? WHERE id = ?").run(channel, outId, paidAt, id);
  }

  /** 原子地 created→paid（带条件守卫）：返回是否真的跃迁成功。并发下只有一个调用方会得到 true。 */
  markOrderPaidIfCreated(id: string, channel: string, outId: string | null, paidAt = Date.now()): boolean {
    const info = this.db.prepare("UPDATE orders SET status = 'paid', channel = ?, out_id = ?, paid_at = ? WHERE id = ? AND status = 'created'").run(channel, outId, paidAt, id);
    return Number(info.changes) > 0;
  }

  closeOrder(id: string): void {
    this.db.prepare("UPDATE orders SET status = 'closed' WHERE id = ?").run(id);
  }

  /** 记录人工退款：订单置 refunded（不接渠道退款 API，见 req R7）。 */
  markOrderRefunded(id: string): void {
    this.db.prepare("UPDATE orders SET status = 'refunded' WHERE id = ?").run(id);
  }

  /** 管理台订单分页 + 过滤（订单号精确 / 套餐 / 状态）；返回 { rows, total }。 */
  listOrders(opts: { q?: string; planId?: string; status?: string; limit?: number; offset?: number } = {}): { rows: OrderRow[]; total: number } {
    const conds: string[] = [];
    const params: string[] = [];
    if (opts.q !== undefined && opts.q !== "") {
      conds.push("id = ?");
      params.push(opts.q);
    }
    if (opts.planId !== undefined && opts.planId !== "") {
      conds.push("plan_id = ?");
      params.push(opts.planId);
    }
    if (opts.status !== undefined && opts.status !== "") {
      conds.push("status = ?");
      params.push(opts.status);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS c FROM orders ${where}`).get(...params) as { c: number }).c);
    const limit = opts.limit !== undefined ? opts.limit : 50;
    const offset = opts.offset !== undefined ? opts.offset : 0;
    const rows = (this.db.prepare(`SELECT * FROM orders ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as unknown as Array<Record<string, unknown>>).map((r) => this.mapOrder(r));
    return { rows, total };
  }

  /** 某用户的订单（详情页，按时间倒序）。 */
  listOrdersByUser(userId: number): OrderRow[] {
    const rows = this.db.prepare("SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC").all(userId) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapOrder(r));
  }

  /** 某用户的支付流水（详情页）。 */
  listPaymentsByUser(userId: number): PaymentRow[] {
    const rows = this.db.prepare("SELECT * FROM payments WHERE user_id = ? ORDER BY paid_at DESC").all(userId) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPayment(r));
  }

  /** 某用户的订阅历史（详情页）。 */
  listSubscriptionsByUser(userId: number): SubscriptionRow[] {
    const rows = this.db.prepare("SELECT * FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC").all(userId) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSubscription(r));
  }

  /** 全部订阅（产品分析用，一次查询避免 N+1）。 */
  listSubscriptions(): SubscriptionRow[] {
    const rows = this.db.prepare("SELECT * FROM subscriptions ORDER BY started_at ASC").all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSubscription(r));
  }

  /** 订阅档位已支付订单的收入聚合（一次 SQL 聚合，避免分页 N 次往返）。 */
  aggregateSubscriptionPaid(planIds: string[]): {
    payingUsers: number;
    totalAmount: number;
    byChannel: Array<{ channel: string; count: number; amount: number }>;
    byPlan: Array<{ planId: string; count: number; amount: number }>;
    renewedUsers: number;
  } {
    const empty = { payingUsers: 0, totalAmount: 0, byChannel: [], byPlan: [], renewedUsers: 0 };
    if (planIds.length === 0) return empty;
    const ph = planIds.map(() => "?").join(",");
    const byChannel = (this.db.prepare(
      `SELECT COALESCE(channel, 'unknown') AS channel, COUNT(*) AS count, SUM(amount_cny) AS amount FROM orders WHERE status = 'paid' AND plan_id IN (${ph}) GROUP BY channel`,
    ).all(...planIds) as unknown as Array<Record<string, unknown>>).map((r) => ({ channel: String(r.channel), count: Number(r.count), amount: Number(r.amount) }));
    const byPlan = (this.db.prepare(
      `SELECT plan_id AS planId, COUNT(*) AS count, SUM(amount_cny) AS amount FROM orders WHERE status = 'paid' AND plan_id IN (${ph}) GROUP BY plan_id`,
    ).all(...planIds) as unknown as Array<Record<string, unknown>>).map((r) => ({ planId: String(r.planId), count: Number(r.count), amount: Number(r.amount) }));
    const totals = this.db.prepare(
      `SELECT COUNT(DISTINCT user_id) AS paying, SUM(amount_cny) AS total FROM orders WHERE status = 'paid' AND plan_id IN (${ph})`,
    ).get(...planIds) as { paying: number; total: number };
    const renewed = this.db.prepare(
      `SELECT COUNT(*) AS c FROM (SELECT user_id FROM orders WHERE status = 'paid' AND plan_id IN (${ph}) GROUP BY user_id HAVING COUNT(*) >= 2)`,
    ).get(...planIds) as { c: number };
    return {
      payingUsers: Number(totals.paying),
      totalAmount: Number(totals.total),
      byChannel,
      byPlan,
      renewedUsers: Number(renewed.c),
    };
  }

  /** 全部支付流水（admin 账单运营，按支付时间倒序）。 */
  listPayments(): PaymentRow[] {
    const rows = this.db.prepare("SELECT * FROM payments ORDER BY paid_at DESC LIMIT 1000").all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapPayment(r));
  }

  createPayment(id: string, orderId: string, userId: number, channel: string, channelOrderId: string, amountCny: number, paidAt: number, raw: string): PaymentRow {
    this.db
      .prepare("INSERT INTO payments (id, order_id, user_id, channel, channel_order_id, amount_cny, paid_at, raw) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, orderId, userId, channel, channelOrderId, amountCny, paidAt, raw);
    const row = this.db.prepare("SELECT * FROM payments WHERE id = ?").get(id);
    return this.mapPayment(row as unknown as Record<string, unknown>);
  }

  /** 按渠道单号查入账（支付回调幂等）。 */
  getPaymentByChannelOrderId(channel: string, channelOrderId: string): PaymentRow | null {
    const row = this.db.prepare("SELECT * FROM payments WHERE channel = ? AND channel_order_id = ?").get(channel, channelOrderId);
    return row === undefined ? null : this.mapPayment(row as unknown as Record<string, unknown>);
  }

  // ---- 点数账本（09-credits-wallet）----

  /** 读用户三桶余额（整数微单位）。 */
  getCreditBalances(userId: number): CreditBalances {
    const row = this.db.prepare("SELECT purchased_credits, bonus_carried, bonus_current FROM users WHERE id = ?").get(userId) as unknown as Record<string, unknown> | undefined;
    const purchased = row === undefined ? 0 : Number(row.purchased_credits);
    const carried = row === undefined ? 0 : Number(row.bonus_carried);
    const current = row === undefined ? 0 : Number(row.bonus_current);
    return { purchased, bonusCarried: carried, bonusCurrent: current, total: purchased + carried + current };
  }

  /** 按幂等键查流水（充值/赠点/退款幂等）。 */
  getCreditLedgerByIdempotencyKey(key: string): CreditLedgerRow | null {
    const row = this.db.prepare("SELECT * FROM credits_ledger WHERE idempotency_key = ?").get(key);
    return row === undefined ? null : this.mapCreditLedger(row as unknown as Record<string, unknown>);
  }

  /**
   * 追加一笔点数流水并原子更新对应桶余额（事务）。
   * 返回 false = 幂等键已存在（重复回调），不重复入账。
   * bucket 仅接受 purchased | bonus_carried | bonus_current（内部契约，由 credits.ts 校验）。
   */
  appendCreditLedger(
    userId: number,
    delta: number,
    bucket: string,
    reason: string,
    opts: { sourceType?: string | null; sourceId?: string | null; idempotencyKey?: string | null; now?: number } = {},
  ): boolean {
    const now = opts.now ?? Date.now();
    if (opts.idempotencyKey != null) {
      if (this.getCreditLedgerByIdempotencyKey(opts.idempotencyKey) !== null) return false;
    }
    // 白名单映射列名，非法 bucket 直接抛错（不静默落到 bonus_current）。
    const BUCKET_COLUMNS: Record<string, string> = {
      purchased: "purchased_credits",
      bonus_carried: "bonus_carried",
      bonus_current: "bonus_current",
    };
    const col = BUCKET_COLUMNS[bucket];
    if (col === undefined) {
      throw new Error(`invalid credit bucket: ${bucket}`);
    }
    // SAVEPOINT 可嵌套：调用方（如 api.ts 的 payment.succeeded）可能已在外层 BEGIN 事务内，
    // 普通 BEGIN 会抛 "cannot start a transaction within a transaction"。
    this.db.exec("SAVEPOINT credits_append");
    try {
      this.db.prepare(`UPDATE users SET ${col} = ${col} + ? WHERE id = ?`).run(delta, userId);
      const balances = this.getCreditBalances(userId);
      const balanceAfter = bucket === "purchased" ? balances.purchased : bucket === "bonus_carried" ? balances.bonusCarried : balances.bonusCurrent;
      this.db
        .prepare("INSERT INTO credits_ledger (user_id, delta, bucket, reason, source_type, source_id, idempotency_key, balance_after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(userId, delta, bucket, reason, opts.sourceType ?? null, opts.sourceId ?? null, opts.idempotencyKey ?? null, balanceAfter, now);
      this.db.exec("RELEASE credits_append");
      return true;
    } catch (e) {
      this.db.exec("ROLLBACK TO credits_append");
      this.db.exec("RELEASE credits_append");
      throw e;
    }
  }

  // ---- 点数消费（reserve / settle / release / spend）----

  /** 按请求幂等键查 hold（reserve/settle/spend 共用）。 */
  getCreditHoldByRequestId(requestId: string): CreditHoldRow | null {
    const row = this.db.prepare("SELECT * FROM credit_holds WHERE request_id = ?").get(requestId);
    return row === undefined ? null : this.mapCreditHold(row as unknown as Record<string, unknown>);
  }

  /**
   * 预占点数：不扣余额，只创建 hold。
   * available = 三桶总额 - 该用户 active holds；不足返回 insufficient。
   */
  reserveCreditHold(
    userId: number,
    amountMicro: number,
    opts: { scopeType: string; scopeId?: string | null; requestId: string; ttlMs: number; now?: number },
  ): CreditHoldReserveResult {
    this.assertMicroAmount(amountMicro, true);
    if (opts.requestId.trim() === "") throw new Error("credit hold requestId required");
    if (!Number.isSafeInteger(opts.ttlMs) || opts.ttlMs <= 0) throw new Error("credit hold ttlMs must be a positive integer");
    const now = opts.now ?? Date.now();
    const existing = this.getCreditHoldByRequestId(opts.requestId);
    if (existing !== null) {
      if (existing.userId !== userId) throw new Error("credit hold requestId belongs to another user");
      return { status: "existing", hold: existing, availableMicro: this.availableCreditMicro(userId, now) };
    }
    this.db.exec("SAVEPOINT credit_reserve");
    try {
      const available = this.availableCreditMicro(userId, now);
      if (available < amountMicro) {
        this.db.exec("RELEASE credit_reserve");
        return { status: "insufficient", hold: null, availableMicro: available };
      }
      const hold: CreditHoldRow = {
        id: randomUUID(),
        userId,
        scopeType: opts.scopeType,
        scopeId: opts.scopeId ?? null,
        requestId: opts.requestId,
        amountMicro,
        settledMicro: 0,
        status: "held",
        expiresAt: now + opts.ttlMs,
        createdAt: now,
      };
      this.db
        .prepare(
          "INSERT INTO credit_holds (id, user_id, scope_type, scope_id, request_id, amount_micro, settled_micro, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(hold.id, hold.userId, hold.scopeType, hold.scopeId, hold.requestId, hold.amountMicro, hold.settledMicro, hold.status, hold.expiresAt, hold.createdAt);
      this.db.exec("RELEASE credit_reserve");
      return { status: "held", hold, availableMicro: available - amountMicro };
    } catch (err) {
      this.db.exec("ROLLBACK TO credit_reserve");
      this.db.exec("RELEASE credit_reserve");
      throw err;
    }
  }

  /**
   * 结算 hold：按实际金额多桶扣减，写 consume 流水，释放差额。
   * hold 已 settled/released 时幂等返回；过期 hold 仍允许补 settle。
   * allowOverdraft=true 只用于“provider 成本已发生”的场景；它允许越过其他 active holds，
   * 调用方必须自行保证不会因此挤占其他请求的预留。
   */
  settleCreditHold(
    holdId: string,
    actualMicro: number,
    opts: { allowOverdraft?: boolean; now?: number } = {},
  ): CreditHoldSettleResult {
    this.assertMicroAmount(actualMicro, false);
    const now = opts.now ?? Date.now();
    this.db.exec("SAVEPOINT credit_settle");
    try {
      const hold = this.getCreditHoldById(holdId);
      if (hold === null) {
        this.db.exec("RELEASE credit_settle");
        return { status: "not_found", chargedMicro: 0, balance: this.getCreditBalances(0), hold: null };
      }
      const balance = this.getCreditBalances(hold.userId);
      if (hold.status === "settled") {
        this.db.exec("RELEASE credit_settle");
        return { status: "already_settled", chargedMicro: hold.settledMicro, balance, hold };
      }
      if (hold.status === "released") {
        this.db.exec("RELEASE credit_settle");
        return { status: "released", chargedMicro: 0, balance, hold };
      }
      const heldOther = this.activeHeldMicro(hold.userId, now, holdId);
      const maxPayable = balance.total - heldOther;
      if (actualMicro > maxPayable && opts.allowOverdraft !== true) {
        this.db.exec("RELEASE credit_settle");
        return { status: "insufficient", chargedMicro: 0, balance, hold };
      }
      const debit = this.debitBuckets(hold.userId, actualMicro, {
        allowOverdraft: opts.allowOverdraft === true,
      });
      if (!debit.ok) {
        this.db.exec("ROLLBACK TO credit_settle");
        this.db.exec("RELEASE credit_settle");
        return { status: "insufficient", chargedMicro: 0, balance, hold };
      }
      this.db.prepare("UPDATE credit_holds SET status = 'settled', settled_micro = ? WHERE id = ?").run(actualMicro, holdId);
      const updated = this.getCreditHoldById(holdId);
      this.db.exec("RELEASE credit_settle");
      return { status: "settled", chargedMicro: actualMicro, balance: debit.balance, hold: updated };
    } catch (err) {
      this.db.exec("ROLLBACK TO credit_settle");
      this.db.exec("RELEASE credit_settle");
      throw err;
    }
  }

  /**
   * 结算 LLM hold：扣费 + 加 key spent + 写按天用量 在**同一事务**里。
   * 任何一步失败整体回滚，Router 重试时整段重做——不会出现「钱扣了用量丢了」。
   */
  settleLlmHold(
    holdId: string,
    actualMicro: number,
    usage: { keyId: string; agentId: string; userId: number; modelAlias: string; date: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number; provider?: string; upstreamModel?: string },
  ): CreditHoldSettleResult {
    this.db.exec("BEGIN");
    try {
      const settle = this.settleCreditHold(holdId, actualMicro);
      if (settle.status === "settled") {
        if (actualMicro > 0) this.addLlmKeySpent(usage.keyId, actualMicro);
        this.upsertLlmUsageDaily({ ...usage, chargedMicro: actualMicro, now: Date.now() });
      }
      // 69：上游成本在「已结算」与「欠费未结」都要记（上游已消耗）；用 hold 级幂等防重试重复计。
      if ((settle.status === "settled" || settle.status === "insufficient") && this.markUpstreamRecorded(holdId)) {
        const now = Date.now();
        if (usage.provider !== undefined && usage.provider !== "" && usage.upstreamModel !== undefined && usage.upstreamModel !== "") {
          const price = this.getUpstreamPrice(usage.provider, usage.upstreamModel);
          if (price === null) console.warn(`rdsh-hub: llm upstream price missing provider=${usage.provider} model=${usage.upstreamModel}`);
          const costMicro = price === null ? 0 : computeCostFromRates(usage.provider, usage.upstreamModel, "llm", usage, new Date(now), price.rates);
          this.upsertUpstreamUsageDaily({
            provider: usage.provider, upstreamModel: usage.upstreamModel, modelAlias: usage.modelAlias, date: usage.date,
            inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens,
            cacheWriteTokens: usage.cacheWriteTokens, reasoningTokens: usage.reasoningTokens, costMicro, now,
          });
        }
      }
      this.db.exec("COMMIT");
      return settle;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** 69：标记该 hold 的上游成本已记账（原子、幂等）；返回是否本次才标记。 */
  markUpstreamRecorded(holdId: string): boolean {
    const info = this.db.prepare("UPDATE credit_holds SET upstream_recorded = 1 WHERE id = ? AND upstream_recorded = 0").run(holdId);
    return Number(info.changes) > 0;
  }

  /** 释放 hold：只解冻，不写账本；已释放幂等返回 true，已结算返回 false。 */
  releaseCreditHold(holdId: string): boolean {
    const hold = this.getCreditHoldById(holdId);
    if (hold === null) return false;
    if (hold.status === "released") return true;
    if (hold.status === "settled") return false;
    const info = this.db.prepare("UPDATE credit_holds SET status = 'released' WHERE id = ? AND status IN ('held', 'expired')").run(holdId);
    return info.changes > 0;
  }

  /**
   * 无 hold 的批量扣减（relay 等已知金额场景）。
   * requestId 作为请求级幂等键；内部也写一条 settled hold 供审计/去重。
   * allowOverdraft=true 会允许负余额，调用方负责确认这是已发生成本。
   */
  spendCredits(
    userId: number,
    amountMicro: number,
    opts: { idempotencyKey: string; allowOverdraft?: boolean; now?: number },
  ): CreditSpendResult {
    this.assertMicroAmount(amountMicro, true);
    if (opts.idempotencyKey.trim() === "") throw new Error("credit spend idempotencyKey required");
    const now = opts.now ?? Date.now();
    const existing = this.getCreditHoldByRequestId(opts.idempotencyKey);
    if (existing !== null) {
      if (existing.userId !== userId) throw new Error("credit spend requestId belongs to another user");
      // requestId 已存在：无论 held 还是 settled，都不再扣第二次；调用方应使用独立 requestId。
      return { status: "already_spent", chargedMicro: existing.settledMicro, balance: this.getCreditBalances(userId) };
    }
    this.db.exec("SAVEPOINT credit_spend");
    try {
      const balance = this.getCreditBalances(userId);
      const available = this.availableCreditMicro(userId, now);
      if (amountMicro > available && opts.allowOverdraft !== true) {
        this.db.exec("RELEASE credit_spend");
        return { status: "insufficient", chargedMicro: 0, balance };
      }
      const hold: CreditHoldRow = {
        id: randomUUID(),
        userId,
        scopeType: "spend",
        scopeId: null,
        requestId: opts.idempotencyKey,
        amountMicro,
        settledMicro: amountMicro,
        status: "settled",
        expiresAt: now,
        createdAt: now,
      };
      this.db
        .prepare(
          "INSERT INTO credit_holds (id, user_id, scope_type, scope_id, request_id, amount_micro, settled_micro, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(hold.id, hold.userId, hold.scopeType, hold.scopeId, hold.requestId, hold.amountMicro, hold.settledMicro, hold.status, hold.expiresAt, hold.createdAt);
      const debit = this.debitBuckets(userId, amountMicro, {
        allowOverdraft: opts.allowOverdraft === true,
      });
      if (!debit.ok) {
        this.db.exec("ROLLBACK TO credit_spend");
        this.db.exec("RELEASE credit_spend");
        return { status: "insufficient", chargedMicro: 0, balance };
      }
      this.db.exec("RELEASE credit_spend");
      return { status: "spent", chargedMicro: amountMicro, balance: debit.balance };
    } catch (err) {
      this.db.exec("ROLLBACK TO credit_spend");
      this.db.exec("RELEASE credit_spend");
      throw err;
    }
  }

  /** 把过期未结算的 hold 标记 expired；返回处理数量。 */
  sweepExpiredCreditHolds(now = Date.now()): number {
    const info = this.db.prepare("UPDATE credit_holds SET status = 'expired' WHERE status = 'held' AND expires_at <= ?").run(now);
    return Number(info.changes);
  }

  // ---- relay 计费（31-relay-billing）：节点累计计量 → 增量扣减 ----

  /**
   * 按中转流量增量扣减点数。节点上报「当日累计值」（MAX 合并、幂等），此处扣「字节增量」再换微单位：
   * delta = max(0, up-lastUp) + max(0, down-lastDown)，micro = floor(delta*10000/bytesPerCredit)。
   * 水位存**字节**（lastUp/lastDown），与费率解耦 —— 改 bytesPerCredit 不会追溯重算历史用量。
   * 重复/重放/乱序上报自然幂等（delta ≤ 0 即跳过）；字节水位用 MAX 只进不退。
   * allowOverdraft=true 允许透支，欠费下限由闸门层强制（原语不拦）。
   */
  chargeRelayBytes(userId: number, hostId: string, instanceId: string, date: string, bytesUp: number, bytesDown: number, bytesPerCredit: number = RELAY_BYTES_PER_CREDIT, isFree: boolean = false, overdraftFloorPoints: number = RELAY_OVERDRAFT_FLOOR_POINTS): { chargedMicro: number } {
    this.db.exec("SAVEPOINT relay_charge");
    try {
      const wm = this.getRelayCharge(userId, hostId, date, instanceId);
      const deltaBytes = Math.max(0, bytesUp - wm.lastUp) + Math.max(0, bytesDown - wm.lastDown);
      const micro = relayBytesToMicro(deltaBytes, bytesPerCredit);
      let charged = 0;
      // 免计费（试用/专属）：不扣点。否则扣点，但钳制到欠费下限：余额最多透支到 floor，不再往下
      //（兜底闸门之外的第二道防线——长流越过下限也不会无限透支）。
      if (micro > 0 && !isFree) {
        const balance = this.getCreditBalances(userId).total;
        const floorMicro = overdraftFloorPoints * 10000; // 点数 → 微单位
        charged = Math.min(micro, Math.max(0, balance - floorMicro));
        if (charged > 0) {
          this.spendCredits(userId, charged, {
            idempotencyKey: `relay:${instanceId}:${userId}:${hostId}:${date}:${bytesUp}:${bytesDown}`,
            allowOverdraft: true,
          });
        }
      }
      this.bumpRelayCharge(userId, hostId, date, instanceId, bytesUp, bytesDown, charged);
      this.db.exec("RELEASE relay_charge");
      return { chargedMicro: charged };
    } catch (e) {
      this.db.exec("ROLLBACK TO relay_charge");
      this.db.exec("RELEASE relay_charge");
      throw e;
    }
  }

  private getRelayCharge(userId: number, hostId: string, date: string, instanceId: string): { lastUp: number; lastDown: number } {
    const row = this.db
      .prepare("SELECT last_up, last_down FROM relay_charge WHERE user_id = ? AND host_id = ? AND date = ? AND instance_id = ?")
      .get(userId, hostId, date, instanceId) as { last_up: number; last_down: number } | undefined;
    return row === undefined ? { lastUp: 0, lastDown: 0 } : { lastUp: Number(row.last_up), lastDown: Number(row.last_down) };
  }

  /** 字节水位只前进不后退（MAX，防乱序回退重复扣）；charged_micro 累加本批实际扣减。 */
  private bumpRelayCharge(userId: number, hostId: string, date: string, instanceId: string, bytesUp: number, bytesDown: number, chargedMicro: number): void {
    this.db
      .prepare(
        "INSERT INTO relay_charge (user_id, host_id, date, instance_id, last_up, last_down, charged_micro) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, host_id, date, instance_id) DO UPDATE SET last_up = MAX(last_up, excluded.last_up), last_down = MAX(last_down, excluded.last_down), charged_micro = relay_charge.charged_micro + excluded.charged_micro",
      )
      .run(userId, hostId, date, instanceId, bytesUp, bytesDown, chargedMicro);
  }

  /** relay 消耗查询（31 R5）：累计已扣微单位 + 按日序列（节点区域日，同 B5）。 */
  listRelayConsumption(userId: number, from: string, to: string): { totalMicro: number; days: Array<{ date: string; micro: number }> } {
    const rows = this.db
      .prepare("SELECT date, SUM(charged_micro) AS micro FROM relay_charge WHERE user_id = ? AND date >= ? AND date <= ? GROUP BY date ORDER BY date")
      .all(userId, from, to) as unknown as Array<{ date: string; micro: number }>;
    const days = rows.map((r) => ({ date: String(r.date), micro: Number(r.micro) }));
    return { totalMicro: days.reduce((a, d) => a + d.micro, 0), days };
  }

  /** 每日总点数消耗（relay + LLM + voice 三表按天聚合，微单位）。 */
  listDailySpend(userId: number, from: string, to: string): { totalMicro: number; days: Array<{ date: string; micro: number }> } {
    const rows = this.db
      .prepare(`SELECT date, SUM(micro) AS micro FROM (
        SELECT date, SUM(charged_micro) AS micro FROM relay_charge WHERE user_id = ? AND date >= ? AND date <= ? GROUP BY date
        UNION ALL
        SELECT date, SUM(charged_micro) AS micro FROM llm_usage_daily WHERE user_id = ? AND date >= ? AND date <= ? GROUP BY date
        UNION ALL
        SELECT date, SUM(charged_micro) AS micro FROM voice_usage_daily WHERE user_id = ? AND date >= ? AND date <= ? GROUP BY date
      ) t GROUP BY date ORDER BY date`)
      .all(userId, from, to, userId, from, to, userId, from, to) as unknown as Array<{ date: string; micro: number }>;
    const days = rows.map((r) => ({ date: String(r.date), micro: Number(r.micro) }));
    return { totalMicro: days.reduce((a, d) => a + d.micro, 0), days };
  }

  /**
   * 语音按天累计计费（55）：`cumulative` 是单调水位（识别=秒 / 朗读=字符），
   * 只对增量扣费，重试/乱序/重复天然幂等（MAX 只进不退）。
   * 扣费不写逐笔 credits_ledger（语音的账在 voice_usage_daily.charged_micro），
   * 三桶按 bonus_carried → bonus_current → purchased 顺序扣，允许 purchased 透支，
   * 但钳制到欠费下限（余额最多透支到 floor，不再往下）。
   */
  chargeVoiceUsage(
    userId: number,
    date: string,
    kind: string,
    service: string,
    provider: string,
    cumulative: number,
    priceMicroPerUnit: number,
    overdraftFloorPoints: number = VOICE_OVERDRAFT_FLOOR_POINTS,
  ): { chargedMicro: number; balance: CreditBalances; storedCumulative: number } {
    if (!Number.isSafeInteger(cumulative) || cumulative < 0) throw new Error("voice cumulative must be a non-negative integer");
    if (!Number.isSafeInteger(priceMicroPerUnit) || priceMicroPerUnit < 0) throw new Error("voice priceMicroPerUnit must be a non-negative integer");
    this.db.exec("SAVEPOINT voice_charge");
    try {
      const row = this.db
        .prepare("SELECT cumulative, charged_micro FROM voice_usage_daily WHERE user_id = ? AND date = ? AND kind = ? AND service = ?")
        .get(userId, date, kind, service) as { cumulative: number; charged_micro: number } | undefined;
      const stored = row === undefined ? 0 : Number(row.cumulative);
      const deltaUnits = Math.max(0, cumulative - stored);
      const micro = deltaUnits * priceMicroPerUnit;
      let charged = 0;
      if (micro > 0) {
        const balance = this.getCreditBalances(userId).total;
        const floorMicro = overdraftFloorPoints * 10000; // 点数 → 微单位
        charged = Math.min(micro, Math.max(0, balance - floorMicro));
        if (charged > 0) this.debitVoiceBuckets(userId, charged);
      }
      const newCumulative = Math.max(stored, cumulative);
      this.db
        .prepare(
          "INSERT INTO voice_usage_daily (user_id, date, kind, service, provider, cumulative, charged_micro, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, date, kind, service) DO UPDATE SET cumulative = MAX(cumulative, excluded.cumulative), charged_micro = voice_usage_daily.charged_micro + excluded.charged_micro, provider = excluded.provider, updated_at = excluded.updated_at",
        )
        .run(userId, date, kind, service, provider, newCumulative, charged, Date.now());
      this.db.exec("RELEASE voice_charge");
      return { chargedMicro: charged, balance: this.getCreditBalances(userId), storedCumulative: newCumulative };
    } catch (e) {
      this.db.exec("ROLLBACK TO voice_charge");
      this.db.exec("RELEASE voice_charge");
      throw e;
    }
  }

  /** 语音日累计查询（用量页 / 对账用；不含任何逐笔明细）。 */
  getVoiceUsageDaily(userId: number, from: string, to: string): Array<{ date: string; kind: string; service: string; provider: string; cumulative: number; chargedMicro: number }> {
    const rows = this.db
      .prepare("SELECT date, kind, service, provider, cumulative, charged_micro FROM voice_usage_daily WHERE user_id = ? AND date >= ? AND date <= ? ORDER BY date, kind, service")
      .all(userId, from, to) as unknown as Array<{ date: string; kind: string; service: string; provider: string; cumulative: number; charged_micro: number }>;
    return rows.map((r) => ({ date: String(r.date), kind: String(r.kind), service: String(r.service ?? ""), provider: String(r.provider), cumulative: Number(r.cumulative), chargedMicro: Number(r.charged_micro) }));
  }

  /** 三桶扣减但不写 credits_ledger（语音的日累计行本身就是账）。顺序与 debitBuckets 一致。 */
  private debitVoiceBuckets(userId: number, amountMicro: number): void {
    const balances = this.getCreditBalances(userId);
    const order: Array<{ col: string; bal: number }> = [
      { col: "bonus_carried", bal: balances.bonusCarried },
      { col: "bonus_current", bal: balances.bonusCurrent },
      { col: "purchased_credits", bal: balances.purchased },
    ];
    let remaining = amountMicro;
    for (const e of order) {
      if (remaining <= 0) break;
      const take = Math.min(Math.max(0, e.bal), remaining);
      if (take > 0) {
        this.db.prepare(`UPDATE users SET ${e.col} = ${e.col} - ? WHERE id = ?`).run(take, userId);
        remaining -= take;
      }
    }
    // 三桶耗尽仍有余量 → purchased 透支（负）；深度由调用方按欠费下限钳制。
    if (remaining > 0) {
      this.db.prepare("UPDATE users SET purchased_credits = purchased_credits - ? WHERE id = ?").run(remaining, userId);
    }
  }

  private assertMicroAmount(amountMicro: number, positive: boolean): void {
    if (!Number.isSafeInteger(amountMicro) || (positive ? amountMicro <= 0 : amountMicro < 0)) {
      throw new Error(`invalid credit micro amount: ${amountMicro}`);
    }
  }

  private mapCreditHold(row: Record<string, unknown>): CreditHoldRow {
    return {
      id: String(row.id),
      userId: Number(row.user_id),
      scopeType: String(row.scope_type),
      scopeId: row.scope_id === null || row.scope_id === undefined ? null : String(row.scope_id),
      requestId: String(row.request_id),
      amountMicro: Number(row.amount_micro),
      settledMicro: Number(row.settled_micro),
      status: String(row.status) as CreditHoldStatus,
      expiresAt: Number(row.expires_at),
      createdAt: Number(row.created_at),
    };
  }

  private getCreditHoldById(holdId: string): CreditHoldRow | null {
    const row = this.db.prepare("SELECT * FROM credit_holds WHERE id = ?").get(holdId);
    return row === undefined ? null : this.mapCreditHold(row as unknown as Record<string, unknown>);
  }

  private activeHeldMicro(userId: number, now: number, excludeId?: string): number {
    const row = excludeId === undefined
      ? this.db
          .prepare("SELECT COALESCE(SUM(amount_micro), 0) AS s FROM credit_holds WHERE user_id = ? AND status = 'held' AND expires_at > ?")
          .get(userId, now) as { s: number }
      : this.db
          .prepare("SELECT COALESCE(SUM(amount_micro), 0) AS s FROM credit_holds WHERE user_id = ? AND status = 'held' AND expires_at > ? AND id != ?")
          .get(userId, now, excludeId) as { s: number };
    return Number(row.s);
  }

  private availableCreditMicro(userId: number, now: number): number {
    const balances = this.getCreditBalances(userId);
    return balances.total - this.activeHeldMicro(userId, now);
  }

  /** 事务内多桶扣减；调用方负责 SAVEPOINT/锁。 */
  private debitBuckets(
    userId: number,
    amountMicro: number,
    opts: {
      allowOverdraft: boolean;
    },
  ): { ok: boolean; chargedMicro: number; balance: CreditBalances } {
    const balances = this.getCreditBalances(userId);
    if (amountMicro === 0) return { ok: true, chargedMicro: 0, balance: balances };
    const order: Array<{ bucket: string; balance: number }> = [
      { bucket: "bonus_carried", balance: balances.bonusCarried },
      { bucket: "bonus_current", balance: balances.bonusCurrent },
      { bucket: "purchased", balance: balances.purchased },
    ];
    let remaining = amountMicro;
    const parts: Array<{ bucket: string; amount: number }> = [];
    for (const entry of order) {
      if (remaining <= 0) break;
      const take = Math.min(Math.max(0, entry.balance), remaining);
      if (take > 0) {
        parts.push({ bucket: entry.bucket, amount: take });
        remaining -= take;
      }
    }
    if (remaining > 0) {
      if (!opts.allowOverdraft) return { ok: false, chargedMicro: 0, balance: balances };
      const purchasedPart = parts.find((p) => p.bucket === "purchased");
      if (purchasedPart !== undefined) {
        purchasedPart.amount += remaining;
      } else {
        parts.push({ bucket: "purchased", amount: remaining });
      }
      remaining = 0;
    }
    const columns: Record<string, string> = {
      purchased: "purchased_credits",
      bonus_carried: "bonus_carried",
      bonus_current: "bonus_current",
    };
    for (const part of parts) {
      const col = columns[part.bucket];
      if (col === undefined) throw new Error(`invalid credit bucket: ${part.bucket}`);
      this.db.prepare(`UPDATE users SET ${col} = ${col} - ? WHERE id = ?`).run(part.amount, userId);
    }
    return { ok: true, chargedMicro: amountMicro, balance: this.getCreditBalances(userId) };
  }

  /** 管理面：某用户账本流水（按 id 倒序）。 */
  listCreditLedger(userId: number): CreditLedgerRow[] {
    const rows = this.db.prepare("SELECT * FROM credits_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 1000").all(userId) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCreditLedger(r));
  }

  /** 读 meta 键值（点数结转标记等持久化状态）。 */
  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row === undefined ? null : String(row.value);
  }

  /** 写 meta 键值（upsert）。 */
  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  // ---- 内部服务令牌（49-llm-router 前置）----

  private mapServiceToken(row: Record<string, unknown>): ServiceTokenRow {
    return {
      id: String(row.id),
      name: String(row.name),
      tokenHash: String(row.token_hash),
      scopes: String(row.scopes),
      createdAt: Number(row.created_at),
      revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
    };
  }

  createServiceToken(id: string, name: string, tokenHash: string, scopes: string, createdAt = Date.now()): ServiceTokenRow {
    this.db.prepare("INSERT INTO service_tokens (id, name, token_hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)").run(id, name, tokenHash, scopes, createdAt);
    const row = this.db.prepare("SELECT * FROM service_tokens WHERE id = ?").get(id);
    return this.mapServiceToken(row as unknown as Record<string, unknown>);
  }

  findServiceTokenByHash(tokenHash: string): ServiceTokenRow | null {
    const row = this.db.prepare("SELECT * FROM service_tokens WHERE token_hash = ?").get(tokenHash);
    return row === undefined ? null : this.mapServiceToken(row as unknown as Record<string, unknown>);
  }

  listServiceTokens(): ServiceTokenRow[] {
    const rows = this.db.prepare("SELECT * FROM service_tokens ORDER BY created_at").all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapServiceToken(r));
  }

  revokeServiceToken(id: string, now = Date.now()): boolean {
    const info = this.db.prepare("UPDATE service_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now, id);
    return info.changes > 0;
  }

  // ---- LLM key（per-agent 虚拟 key）----

  private mapLlmKey(row: Record<string, unknown>): LlmKeyRow {
    return {
      id: String(row.id),
      userId: Number(row.user_id),
      agentId: row.agent_id === null || row.agent_id === undefined ? null : String(row.agent_id),
      hostId: row.host_id === null || row.host_id === undefined ? null : String(row.host_id),
      tokenHash: String(row.token_hash),
      name: String(row.name),
      tokenHead4: row.token_head4 === null || row.token_head4 === undefined ? "" : String(row.token_head4),
      tokenTail4: row.token_tail4 === null || row.token_tail4 === undefined ? "" : String(row.token_tail4),
      modelAllowlist: row.model_allowlist === null || row.model_allowlist === undefined ? null : String(row.model_allowlist),
      budgetMicro: Number(row.budget_micro),
      spentMicro: Number(row.spent_micro),
      status: String(row.status) as LlmKeyStatus,
      expiresAt: row.expires_at === null || row.expires_at === undefined ? null : Number(row.expires_at),
      createdAt: Number(row.created_at),
      lastUsedAt: row.last_used_at === null || row.last_used_at === undefined ? null : Number(row.last_used_at),
    };
  }

  createLlmKey(input: {
    id: string; userId: number; agentId: string | null; hostId: string | null; tokenHash: string; name: string; tokenHead4: string; tokenTail4: string;
    modelAllowlist?: string | null; budgetMicro?: number; expiresAt?: number | null; now?: number;
  }): LlmKeyRow {
    const now = input.now ?? Date.now();
    this.db
      .prepare("INSERT INTO llm_keys (id, user_id, agent_id, host_id, token_hash, name, token_head4, token_tail4, model_allowlist, budget_micro, spent_micro, status, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?)")
      .run(input.id, input.userId, input.agentId, input.hostId, input.tokenHash, input.name, input.tokenHead4, input.tokenTail4, input.modelAllowlist ?? null, input.budgetMicro ?? 0, input.expiresAt ?? null, now);
    const row = this.db.prepare("SELECT * FROM llm_keys WHERE id = ?").get(input.id);
    return this.mapLlmKey(row as unknown as Record<string, unknown>);
  }

  findLlmKeyByHash(tokenHash: string): LlmKeyRow | null {
    const row = this.db.prepare("SELECT * FROM llm_keys WHERE token_hash = ?").get(tokenHash);
    return row === undefined ? null : this.mapLlmKey(row as unknown as Record<string, unknown>);
  }

  getLlmKeyById(id: string): LlmKeyRow | null {
    const row = this.db.prepare("SELECT * FROM llm_keys WHERE id = ?").get(id);
    return row === undefined ? null : this.mapLlmKey(row as unknown as Record<string, unknown>);
  }

  listLlmKeysByUser(userId: number): LlmKeyRow[] {
    const rows = this.db.prepare("SELECT * FROM llm_keys WHERE user_id = ? ORDER BY created_at DESC").all(userId) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapLlmKey(r));
  }

  revokeLlmKey(id: string, _now = Date.now()): boolean {
    const info = this.db.prepare("UPDATE llm_keys SET status = 'revoked' WHERE id = ? AND status = 'active'").run(id);
    return info.changes > 0;
  }

  updateLlmKeyName(id: string, name: string): boolean {
    const info = this.db.prepare("UPDATE llm_keys SET name = ? WHERE id = ?").run(name, id);
    return info.changes > 0;
  }

  deleteLlmKey(id: string): boolean {
    const info = this.db.prepare("DELETE FROM llm_keys WHERE id = ?").run(id);
    return info.changes > 0;
  }

  /** 吊销某 host 名下所有 active 的 key（host 吊销时调用；保留审计记录）。 */
  revokeLlmKeysByHost(hostId: string, _now = Date.now()): number {
    const info = this.db.prepare("UPDATE llm_keys SET status = 'revoked' WHERE host_id = ? AND status = 'active'").run(hostId);
    return Number(info.changes);
  }

  /** 删除某 host 名下所有 key（重签前调用；避免每次 provision 堆积 revoked 垃圾）。 */
  deleteLlmKeysByHost(hostId: string): number {
    const info = this.db.prepare("DELETE FROM llm_keys WHERE host_id = ?").run(hostId);
    return Number(info.changes);
  }

  addLlmKeySpent(id: string, micro: number): void {
    this.db.prepare("UPDATE llm_keys SET spent_micro = spent_micro + ?, last_used_at = ? WHERE id = ?").run(micro, Date.now(), id);
  }

  /** 按天聚合的 LLM 用量（llm_usage_daily）：写时 UPSERT，读用量页用。 */
  upsertLlmUsageDaily(r: { userId: number; agentId: string; keyId: string; modelAlias: string; date: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number; chargedMicro: number; now: number }): void {
    this.db.prepare(
      "INSERT INTO llm_usage_daily (user_id, agent_id, key_id, model_alias, date, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, requests, charged_micro, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT (user_id, agent_id, key_id, model_alias, date) DO UPDATE SET input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens, cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens, cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens, reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens, requests = requests + 1, charged_micro = charged_micro + excluded.charged_micro, updated_at = excluded.updated_at",
    ).run(r.userId, r.agentId, r.keyId, r.modelAlias, r.date, r.inputTokens, r.outputTokens, r.cacheReadTokens, r.cacheWriteTokens, r.reasoningTokens, r.chargedMicro, r.now);
  }

  /** 69：上游成本价目表（provider × upstream_model）。 */
  listUpstreamPrices(): Array<{ provider: string; upstreamModel: string; unit: string; rates: string; updatedAt: number }> {
    const rows = this.db.prepare("SELECT * FROM upstream_prices ORDER BY provider, upstream_model").all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({ provider: String(r.provider), upstreamModel: String(r.upstream_model), unit: String(r.unit), rates: String(r.rates), updatedAt: Number(r.updated_at) }));
  }

  getUpstreamPrice(provider: string, upstreamModel: string): { provider: string; upstreamModel: string; unit: string; rates: string; updatedAt: number } | null {
    const r = this.db.prepare("SELECT * FROM upstream_prices WHERE provider = ? AND upstream_model = ?").get(provider, upstreamModel) as unknown as Record<string, unknown> | undefined;
    if (r === undefined) return null;
    return { provider: String(r.provider), upstreamModel: String(r.upstream_model), unit: String(r.unit), rates: String(r.rates), updatedAt: Number(r.updated_at) };
  }

  upsertUpstreamPrice(input: { provider: string; upstreamModel: string; unit: string; rates: string; now?: number }): void {
    this.db.prepare("INSERT INTO upstream_prices (provider, upstream_model, unit, rates, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(provider, upstream_model) DO UPDATE SET unit = excluded.unit, rates = excluded.rates, updated_at = excluded.updated_at").run(input.provider, input.upstreamModel, input.unit, input.rates, input.now ?? Date.now());
  }

  /** 69：LLM 上游用量（含成本），按 (provider, upstream_model, model_alias, date) 聚合。 */
  upsertUpstreamUsageDaily(r: { provider: string; upstreamModel: string; modelAlias: string; date: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number; costMicro: number; now: number }): void {
    this.db.prepare(
      "INSERT INTO upstream_usage_daily (provider, upstream_model, model_alias, date, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, requests, cost_micro, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT (provider, upstream_model, model_alias, date) DO UPDATE SET input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens, cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens, cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens, reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens, requests = requests + 1, cost_micro = cost_micro + excluded.cost_micro, updated_at = excluded.updated_at",
    ).run(r.provider, r.upstreamModel, r.modelAlias, r.date, r.inputTokens, r.outputTokens, r.cacheReadTokens, r.cacheWriteTokens, r.reasoningTokens, r.costMicro, r.now);
  }

  listUpstreamUsageDaily(opts: { provider?: string; upstreamModel?: string; modelAlias?: string; from?: string; to?: string } = {}): Array<{ provider: string; upstreamModel: string; modelAlias: string; date: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number; requests: number; costMicro: number }> {
    const conds: string[] = [];
    const params: Array<string> = [];
    if (opts.provider !== undefined) { conds.push("provider = ?"); params.push(opts.provider); }
    if (opts.upstreamModel !== undefined) { conds.push("upstream_model = ?"); params.push(opts.upstreamModel); }
    if (opts.modelAlias !== undefined) { conds.push("model_alias = ?"); params.push(opts.modelAlias); }
    if (opts.from !== undefined) { conds.push("date >= ?"); params.push(opts.from); }
    if (opts.to !== undefined) { conds.push("date <= ?"); params.push(opts.to); }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM upstream_usage_daily ${where} ORDER BY date ASC, provider ASC, upstream_model ASC`).all(...params) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({ provider: String(r.provider), upstreamModel: String(r.upstream_model), modelAlias: String(r.model_alias ?? ""), date: String(r.date), inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), cacheReadTokens: Number(r.cache_read_tokens), cacheWriteTokens: Number(r.cache_write_tokens), reasoningTokens: Number(r.reasoning_tokens), requests: Number(r.requests), costMicro: Number(r.cost_micro) }));
  }

  /** 69：语音上游用量（水位 + 成本），按 (provider, kind, service, date) 聚合。 */
  upsertVoiceUpstreamUsageDaily(r: { provider: string; kind: string; service: string; date: string; cumulative: number; perUnitMicro: number; now: number }): { delta: number; costMicro: number; storedCumulative: number } {
    const row = this.db.prepare("SELECT cumulative, cost_micro, unit_micro FROM voice_upstream_usage_daily WHERE provider = ? AND kind = ? AND service = ? AND date = ?").get(r.provider, r.kind, r.service, r.date) as unknown as { cumulative: number; cost_micro: number; unit_micro: number } | undefined;
    const stored = row === undefined ? 0 : Number(row.cumulative);
    const storedCost = row === undefined ? 0 : Number(row.cost_micro);
    const storedUnit = row === undefined ? 0 : Number(row.unit_micro);
    const delta = Math.max(0, r.cumulative - stored);
    const newCumulative = Math.max(stored, r.cumulative);
    // 单价为 0（缺价）时只推水位、不动成本，避免把已记成本清零（P2-1）。
    let newCost = storedCost;
    let unitMicro = storedUnit;
    if (r.perUnitMicro > 0) {
      if (storedUnit === r.perUnitMicro) {
        // 同价：按累计水位整体取整，避免按 delta 分段取整的漂移（P3-3）。
        newCost = Math.round(newCumulative * r.perUnitMicro);
      } else {
        // 改价：只对本次增量按新价计，保留历史成本。
        newCost = storedCost + Math.round(delta * r.perUnitMicro);
      }
      unitMicro = r.perUnitMicro;
    }
    const costMicro = newCost - storedCost;
    this.db.prepare("INSERT INTO voice_upstream_usage_daily (provider, kind, service, date, cumulative, cost_micro, unit_micro, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(provider, kind, service, date) DO UPDATE SET cumulative = MAX(cumulative, excluded.cumulative), cost_micro = excluded.cost_micro, unit_micro = excluded.unit_micro, updated_at = excluded.updated_at").run(r.provider, r.kind, r.service, r.date, newCumulative, newCost, unitMicro, r.now);
    return { delta, costMicro: Math.max(0, costMicro), storedCumulative: newCumulative };
  }

  listVoiceUpstreamUsageDaily(opts: { provider?: string; kind?: string; service?: string; from?: string; to?: string } = {}): Array<{ provider: string; kind: string; service: string; date: string; cumulative: number; costMicro: number }> {
    const conds: string[] = [];
    const params: Array<string> = [];
    if (opts.provider !== undefined) { conds.push("provider = ?"); params.push(opts.provider); }
    if (opts.kind !== undefined) { conds.push("kind = ?"); params.push(opts.kind); }
    if (opts.service !== undefined) { conds.push("service = ?"); params.push(opts.service); }
    if (opts.from !== undefined) { conds.push("date >= ?"); params.push(opts.from); }
    if (opts.to !== undefined) { conds.push("date <= ?"); params.push(opts.to); }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM voice_upstream_usage_daily ${where} ORDER BY date ASC, provider ASC`).all(...params) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({ provider: String(r.provider), kind: String(r.kind), service: String(r.service), date: String(r.date), cumulative: Number(r.cumulative), costMicro: Number(r.cost_micro) }));
  }

  listLlmUsageDaily(opts: { userId?: number; agentId?: string; keyId?: string; from?: string; to?: string } = {}): LlmUsageDailyRow[] {
    const conds: string[] = [];
    const params: Array<number | string> = [];
    if (opts.userId !== undefined) { conds.push("user_id = ?"); params.push(opts.userId); }
    if (opts.agentId !== undefined) { conds.push("agent_id = ?"); params.push(opts.agentId); }
    if (opts.keyId !== undefined) { conds.push("key_id = ?"); params.push(opts.keyId); }
    if (opts.from !== undefined) { conds.push("date >= ?"); params.push(opts.from); }
    if (opts.to !== undefined) { conds.push("date <= ?"); params.push(opts.to); }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = this.db.prepare(`SELECT * FROM llm_usage_daily ${where} ORDER BY date ASC`).all(...params) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      userId: Number(r.user_id),
      agentId: String(r.agent_id ?? ""),
      keyId: String(r.key_id ?? ""),
      modelAlias: String(r.model_alias ?? ""),
      date: String(r.date),
      inputTokens: Number(r.input_tokens ?? 0),
      outputTokens: Number(r.output_tokens ?? 0),
      cacheReadTokens: Number(r.cache_read_tokens ?? 0),
      cacheWriteTokens: Number(r.cache_write_tokens ?? 0),
      reasoningTokens: Number(r.reasoning_tokens ?? 0),
      requests: Number(r.requests ?? 0),
      chargedMicro: Number(r.charged_micro ?? 0),
    }));
  }

  // ---- 51：模型目录 + 上游 key 池 + Router 注册 ----

  private mapLlmModel(row: Record<string, unknown>): LlmModelRow {
    return {
      id: String(row.id),
      displayName: String(row.display_name),
      provider: String(row.provider),
      upstreamModel: String(row.upstream_model),
      inputPriceMicro: Number(row.input_price_micro),
      outputPriceMicro: Number(row.output_price_micro),
      cacheReadPriceMicro: Number(row.cache_read_price_micro),
      cacheWritePriceMicro: Number(row.cache_write_price_micro),
      contextWindow: Number(row.context_window),
      maxTokens: Number(row.max_tokens),
      effortLevels: row.effort_levels === null || row.effort_levels === undefined ? null : String(row.effort_levels),
      effortDefault: row.effort_default === null || row.effort_default === undefined ? null : String(row.effort_default),
      inputModalities: row.input_modalities === null || row.input_modalities === undefined ? null : String(row.input_modalities),
      inputSource: String(row.input_source ?? "upstream") as LlmModelInputSource,
      inputSyncedAt: row.input_synced_at === null || row.input_synced_at === undefined ? null : Number(row.input_synced_at),
      nameSource: String(row.name_source) as LlmModelNameSource,
      nameSyncedAt: row.name_synced_at === null || row.name_synced_at === undefined ? null : Number(row.name_synced_at),
      enabled: Number(row.enabled ?? 1) === 1,
      sortOrder: Number(row.sort_order),
      updatedAt: Number(row.updated_at),
    };
  }

  private mapLlmUpstreamKey(row: Record<string, unknown>): LlmUpstreamKeyRow {
    return {
      id: String(row.id),
      provider: String(row.provider),
      service: row.service === null || row.service === undefined || row.service === "" ? "llm" : String(row.service),
      credentialType: row.credential_type === null || row.credential_type === undefined || row.credential_type === "" ? null : String(row.credential_type),
      label: String(row.label),
      keyCipher: String(row.key_cipher),
      dekWrapped: String(row.dek_wrapped),
      kekVersion: Number(row.kek_version),
      weight: Number(row.weight ?? 1),
      enabled: Number(row.enabled ?? 1) === 1,
      capabilities: row.capabilities === null || row.capabilities === undefined || row.capabilities === "" ? null : String(row.capabilities),
      maxConcurrency: Number(row.max_concurrency ?? 0),
      createdAt: Number(row.created_at),
      lastAssignedAt: row.last_assigned_at === null || row.last_assigned_at === undefined ? null : Number(row.last_assigned_at),
      revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
    };
  }

  private mapLlmRouterJoinToken(row: Record<string, unknown>): LlmRouterJoinTokenRow {
    return {
      id: String(row.id),
      service: row.service === null || row.service === undefined || row.service === "" ? "llm" : String(row.service),
      label: String(row.label),
      tokenHash: String(row.token_hash),
      expiresAt: Number(row.expires_at),
      usedAt: row.used_at === null || row.used_at === undefined ? null : Number(row.used_at),
      createdBy: row.created_by === null || row.created_by === undefined ? null : String(row.created_by),
      createdAt: Number(row.created_at),
    };
  }

  private mapLlmRouter(row: Record<string, unknown>): LlmRouterRow {
    return {
      id: String(row.id),
      service: row.service === null || row.service === undefined || row.service === "" ? "llm" : String(row.service),
      name: String(row.name),
      tokenId: String(row.token_id),
      status: String(row.status) as LlmRouterStatus,
      lastIp: row.last_ip === null || row.last_ip === undefined ? null : String(row.last_ip),
      publicBaseUrl: row.public_base_url === null || row.public_base_url === undefined ? null : String(row.public_base_url),
      createdAt: Number(row.created_at),
      approvedAt: row.approved_at === null || row.approved_at === undefined ? null : Number(row.approved_at),
      approvedBy: row.approved_by === null || row.approved_by === undefined ? null : String(row.approved_by),
      lastSeenAt: row.last_seen_at === null || row.last_seen_at === undefined ? null : Number(row.last_seen_at),
    };
  }

  listLlmModels(opts: { enabledOnly?: boolean } = {}): LlmModelRow[] {
    const where = opts.enabledOnly === true ? "WHERE enabled = 1" : "";
    const rows = this.db.prepare(`SELECT * FROM llm_models ${where} ORDER BY sort_order, id`).all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapLlmModel(r));
  }

  getLlmModel(id: string): LlmModelRow | null {
    const row = this.db.prepare("SELECT * FROM llm_models WHERE id = ?").get(id);
    return row === undefined ? null : this.mapLlmModel(row as unknown as Record<string, unknown>);
  }

  createLlmModel(input: {
    id: string; displayName: string; provider: string; upstreamModel: string;
    inputPriceMicro?: number; outputPriceMicro?: number; cacheReadPriceMicro?: number; cacheWritePriceMicro?: number;
    contextWindow?: number; maxTokens?: number; effortLevels?: string | null; effortDefault?: string | null;
    inputModalities?: string | null; inputSource?: LlmModelInputSource;
    sortOrder?: number; now?: number;
  }): LlmModelRow {
    const now = input.now ?? Date.now();
    this.db.prepare(
      "INSERT INTO llm_models (id, display_name, provider, upstream_model, input_price_micro, output_price_micro, cache_read_price_micro, cache_write_price_micro, context_window, max_tokens, effort_levels, effort_default, input_modalities, input_source, name_source, enabled, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', 1, ?, ?)",
    ).run(input.id, input.displayName, input.provider, input.upstreamModel, input.inputPriceMicro ?? 0, input.outputPriceMicro ?? 0, input.cacheReadPriceMicro ?? 0, input.cacheWritePriceMicro ?? 0, input.contextWindow ?? 0, input.maxTokens ?? 0, input.effortLevels ?? null, input.effortDefault ?? null, input.inputModalities ?? null, input.inputSource ?? "upstream", input.sortOrder ?? 0, now);
    const row = this.db.prepare("SELECT * FROM llm_models WHERE id = ?").get(input.id);
    return this.mapLlmModel(row as unknown as Record<string, unknown>);
  }

  updateLlmModel(id: string, patch: {
    displayName?: string; provider?: string; upstreamModel?: string;
    inputPriceMicro?: number; outputPriceMicro?: number; cacheReadPriceMicro?: number; cacheWritePriceMicro?: number;
    contextWindow?: number; maxTokens?: number; effortLevels?: string | null; effortDefault?: string | null;
    inputModalities?: string | null; inputSource?: LlmModelInputSource; inputSyncedAt?: number | null;
    enabled?: boolean; sortOrder?: number; nameSource?: LlmModelNameSource; now?: number;
  }): LlmModelRow | null {
    const cur = this.getLlmModel(id);
    if (cur === null) return null;
    const now = patch.now ?? Date.now();
    const displayName = patch.displayName ?? cur.displayName;
    const provider = patch.provider ?? cur.provider;
    const upstreamModel = patch.upstreamModel ?? cur.upstreamModel;
    const inputPriceMicro = patch.inputPriceMicro ?? cur.inputPriceMicro;
    const outputPriceMicro = patch.outputPriceMicro ?? cur.outputPriceMicro;
    const cacheReadPriceMicro = patch.cacheReadPriceMicro ?? cur.cacheReadPriceMicro;
    const cacheWritePriceMicro = patch.cacheWritePriceMicro ?? cur.cacheWritePriceMicro;
    const contextWindow = patch.contextWindow ?? cur.contextWindow;
    const maxTokens = patch.maxTokens ?? cur.maxTokens;
    const effortLevels = patch.effortLevels === undefined ? cur.effortLevels : patch.effortLevels;
    const effortDefault = patch.effortDefault === undefined ? cur.effortDefault : patch.effortDefault;
    // `null` is a meaningful override here (clear back to unknown), so only `undefined` means "keep".
    const inputModalities = patch.inputModalities === undefined ? cur.inputModalities : patch.inputModalities;
    const inputSource = patch.inputSource ?? cur.inputSource;
    const inputSyncedAt = patch.inputSyncedAt === undefined ? cur.inputSyncedAt : patch.inputSyncedAt;
    const enabled = patch.enabled === undefined ? cur.enabled : patch.enabled;
    const sortOrder = patch.sortOrder ?? cur.sortOrder;
    const nameSource = patch.nameSource ?? cur.nameSource;
    this.db.prepare(
      "UPDATE llm_models SET display_name = ?, provider = ?, upstream_model = ?, input_price_micro = ?, output_price_micro = ?, cache_read_price_micro = ?, cache_write_price_micro = ?, context_window = ?, max_tokens = ?, effort_levels = ?, effort_default = ?, input_modalities = ?, input_source = ?, input_synced_at = ?, name_source = ?, enabled = ?, sort_order = ?, updated_at = ? WHERE id = ?",
    ).run(displayName, provider, upstreamModel, inputPriceMicro, outputPriceMicro, cacheReadPriceMicro, cacheWritePriceMicro, contextWindow, maxTokens, effortLevels, effortDefault, inputModalities, inputSource, inputSyncedAt, nameSource, enabled ? 1 : 0, sortOrder, now, id);
    return this.getLlmModel(id);
  }

  syncLlmModelMeta(id: string, displayName: string, contextWindow: number, maxTokens: number, effortLevels: string | null, effortDefault: string | null, now: number): boolean {
    const info = this.db.prepare("UPDATE llm_models SET display_name = ?, context_window = ?, max_tokens = ?, effort_levels = ?, effort_default = ?, name_synced_at = ?, updated_at = ? WHERE id = ? AND name_source = 'upstream'").run(displayName, contextWindow, maxTokens, effortLevels, effortDefault, now, now, id);
    return info.changes > 0;
  }

  /**
   * Store the input modalities upstream declared for one model.
   *
   * Deliberately independent of `name_source`: an operator overriding the display
   * name must not freeze capability sync. `inputModalities` is a CSV of known
   * modalities ("" = explicitly none of them); the caller only passes a value when
   * the upstream listing actually carried the field, so an absent declaration
   * never overwrites a known capability.
   */
  syncLlmModelInput(id: string, inputModalities: string, now: number): boolean {
    const info = this.db.prepare("UPDATE llm_models SET input_modalities = ?, input_synced_at = ?, updated_at = ? WHERE id = ? AND input_source = 'upstream'").run(inputModalities, now, now, id);
    return info.changes > 0;
  }

  deleteLlmModel(id: string, now = Date.now()): boolean {
    const info = this.db.prepare("UPDATE llm_models SET enabled = 0, updated_at = ? WHERE id = ?").run(now, id);
    return info.changes > 0;
  }

  listLlmUpstreamKeys(): LlmUpstreamKeyRow[] {
    const rows = this.db.prepare("SELECT * FROM llm_upstream_keys ORDER BY created_at").all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapLlmUpstreamKey(r));
  }

  getLlmUpstreamKey(id: string): LlmUpstreamKeyRow | null {
    const row = this.db.prepare("SELECT * FROM llm_upstream_keys WHERE id = ?").get(id);
    return row === undefined ? null : this.mapLlmUpstreamKey(row as unknown as Record<string, unknown>);
  }

  createLlmUpstreamKey(input: { id: string; provider: string; label: string; keyCipher: string; dekWrapped: string; kekVersion: number; service?: string; credentialType?: string | null; weight?: number; capabilities?: string | null; maxConcurrency?: number; now?: number }): LlmUpstreamKeyRow {
    const now = input.now ?? Date.now();
    this.db.prepare("INSERT INTO llm_upstream_keys (id, provider, service, credential_type, label, key_cipher, dek_wrapped, kek_version, weight, enabled, capabilities, max_concurrency, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)").run(input.id, input.provider, input.service ?? "llm", input.credentialType ?? null, input.label, input.keyCipher, input.dekWrapped, input.kekVersion, input.weight ?? 1, input.capabilities ?? null, input.maxConcurrency ?? 0, now);
    const row = this.db.prepare("SELECT * FROM llm_upstream_keys WHERE id = ?").get(input.id);
    return this.mapLlmUpstreamKey(row as unknown as Record<string, unknown>);
  }

  updateLlmUpstreamKey(id: string, patch: { enabled?: boolean; weight?: number; label?: string; keyCipher?: string; dekWrapped?: string; capabilities?: string | null; maxConcurrency?: number }): LlmUpstreamKeyRow | null {
    const cur = this.getLlmUpstreamKey(id);
    if (cur === null || cur.revokedAt !== null) return null;
    const enabled = patch.enabled === undefined ? cur.enabled : patch.enabled;
    const weight = patch.weight ?? cur.weight;
    const label = patch.label === undefined ? cur.label : patch.label;
    const keyCipher = patch.keyCipher === undefined ? cur.keyCipher : patch.keyCipher;
    const dekWrapped = patch.dekWrapped === undefined ? cur.dekWrapped : patch.dekWrapped;
    const capabilities = patch.capabilities === undefined ? cur.capabilities : patch.capabilities;
    const maxConcurrency = patch.maxConcurrency === undefined ? cur.maxConcurrency : patch.maxConcurrency;
    this.db.prepare("UPDATE llm_upstream_keys SET enabled = ?, weight = ?, label = ?, key_cipher = ?, dek_wrapped = ?, capabilities = ?, max_concurrency = ? WHERE id = ?").run(enabled ? 1 : 0, weight, label, keyCipher, dekWrapped, capabilities, maxConcurrency, id);
    return this.getLlmUpstreamKey(id);
  }

  revokeLlmUpstreamKey(id: string, now = Date.now()): boolean {
    const info = this.db.prepare("UPDATE llm_upstream_keys SET revoked_at = ?, enabled = 0 WHERE id = ?").run(now, id);
    return info.changes > 0;
  }

  touchLlmUpstreamKeyAssigned(id: string, now = Date.now()): void {
    this.db.prepare("UPDATE llm_upstream_keys SET last_assigned_at = ? WHERE id = ?").run(now, id);
  }

  createLlmRouterJoinToken(id: string, label: string, tokenHash: string, expiresAt: number, createdBy: string | null, service = "llm", now = Date.now()): LlmRouterJoinTokenRow {
    this.db.prepare("INSERT INTO llm_router_join_tokens (id, service, label, token_hash, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, service, label, tokenHash, expiresAt, createdBy, now);
    const row = this.db.prepare("SELECT * FROM llm_router_join_tokens WHERE id = ?").get(id);
    return this.mapLlmRouterJoinToken(row as unknown as Record<string, unknown>);
  }

  findLlmRouterJoinTokenByHash(tokenHash: string): LlmRouterJoinTokenRow | null {
    const row = this.db.prepare("SELECT * FROM llm_router_join_tokens WHERE token_hash = ?").get(tokenHash);
    return row === undefined ? null : this.mapLlmRouterJoinToken(row as unknown as Record<string, unknown>);
  }

  markLlmRouterJoinTokenUsed(id: string, now = Date.now()): boolean {
    const info = this.db.prepare("UPDATE llm_router_join_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL").run(now, id);
    return info.changes > 0;
  }

  listLlmRouterJoinTokens(): LlmRouterJoinTokenRow[] {
    const rows = this.db.prepare("SELECT * FROM llm_router_join_tokens ORDER BY created_at DESC").all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapLlmRouterJoinToken(r));
  }

  createLlmRouter(id: string, name: string, tokenId: string, lastIp: string | null, publicBaseUrl: string | null, service = "llm", now = Date.now()): LlmRouterRow {
    this.db.prepare("INSERT INTO llm_routers (id, service, name, token_id, status, last_ip, public_base_url, created_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)").run(id, service, name, tokenId, lastIp, publicBaseUrl, now);
    const row = this.db.prepare("SELECT * FROM llm_routers WHERE id = ?").get(id);
    return this.mapLlmRouter(row as unknown as Record<string, unknown>);
  }

  getLlmRouter(id: string): LlmRouterRow | null {
    const row = this.db.prepare("SELECT * FROM llm_routers WHERE id = ?").get(id);
    return row === undefined ? null : this.mapLlmRouter(row as unknown as Record<string, unknown>);
  }

  getLlmRouterByTokenId(tokenId: string): LlmRouterRow | null {
    const row = this.db.prepare("SELECT * FROM llm_routers WHERE token_id = ?").get(tokenId);
    return row === undefined ? null : this.mapLlmRouter(row as unknown as Record<string, unknown>);
  }

  listLlmRouters(): LlmRouterRow[] {
    const rows = this.db.prepare("SELECT * FROM llm_routers ORDER BY created_at DESC").all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapLlmRouter(r));
  }

  /**
   * Newest active router of `service` that has reported a public base URL.
   * `llm_routers` stores both llm and voice rows, so the service is mandatory:
   * callers must name the kind they mean instead of taking the first match.
   */
  getActiveRouter(service: "llm" | "voice"): LlmRouterRow | null {
    const row = this.db.prepare(
      "SELECT * FROM llm_routers WHERE service = ? AND status = 'active' AND public_base_url IS NOT NULL AND public_base_url <> '' ORDER BY created_at DESC, id DESC LIMIT 1",
    ).get(service);
    return row === undefined ? null : this.mapLlmRouter(row as unknown as Record<string, unknown>);
  }

  setLlmRouterStatus(id: string, status: LlmRouterStatus, actor: string | null, now = Date.now()): boolean {
    const info = status === "active"
      ? this.db.prepare("UPDATE llm_routers SET status = 'active', approved_at = ?, approved_by = ? WHERE id = ?").run(now, actor, id)
      : this.db.prepare("UPDATE llm_routers SET status = ? WHERE id = ?").run(status, id);
    return info.changes > 0;
  }

  setLlmRouterEnabled(id: string, enabled: boolean, _now = Date.now()): boolean {
    const status = enabled ? "active" : "disabled";
    return this.db.prepare("UPDATE llm_routers SET status = ? WHERE id = ?").run(status, id).changes > 0;
  }

  touchLlmRouterSeen(id: string, lastIp: string | null, now = Date.now()): void {
    this.db.prepare("UPDATE llm_routers SET last_seen_at = ?, last_ip = ? WHERE id = ?").run(now, lastIp, id);
  }

  private mapVoiceProviderConfig(row: Record<string, unknown>): VoiceProviderConfigRow {
    return {
      provider: String(row.provider),
      params: String(row.params),
      updatedAt: Number(row.updated_at),
    };
  }

  listVoiceProviderConfigs(): VoiceProviderConfigRow[] {
    const rows = this.db.prepare("SELECT * FROM voice_provider_configs ORDER BY provider").all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapVoiceProviderConfig(r));
  }

  getVoiceProviderConfig(provider: string): VoiceProviderConfigRow | null {
    const row = this.db.prepare("SELECT * FROM voice_provider_configs WHERE provider = ?").get(provider);
    return row === undefined ? null : this.mapVoiceProviderConfig(row as unknown as Record<string, unknown>);
  }

  upsertVoiceProviderConfig(provider: string, params: string, now = Date.now()): VoiceProviderConfigRow {
    this.db.prepare("INSERT INTO voice_provider_configs (provider, params, updated_at) VALUES (?, ?, ?) ON CONFLICT(provider) DO UPDATE SET params = excluded.params, updated_at = excluded.updated_at").run(provider, params, now);
    return this.getVoiceProviderConfig(provider)!;
  }

  // ---- 68 多服务提供商：provider_configs / services / service_pool ----

  private mapProviderConfig(row: Record<string, unknown>): ProviderConfigRow {
    return { provider: String(row.provider), params: String(row.params), updatedAt: Number(row.updated_at) };
  }

  listProviderConfigs(): ProviderConfigRow[] {
    const rows = this.db.prepare("SELECT * FROM provider_configs ORDER BY provider").all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProviderConfig(r));
  }

  getProviderConfig(provider: string): ProviderConfigRow | null {
    const row = this.db.prepare("SELECT * FROM provider_configs WHERE provider = ?").get(provider);
    return row === undefined ? null : this.mapProviderConfig(row as unknown as Record<string, unknown>);
  }

  upsertProviderConfig(provider: string, params: string, now = Date.now()): ProviderConfigRow {
    this.db.prepare("INSERT INTO provider_configs (provider, params, updated_at) VALUES (?, ?, ?) ON CONFLICT(provider) DO UPDATE SET params = excluded.params, updated_at = excluded.updated_at").run(provider, params, now);
    return this.getProviderConfig(provider)!;
  }

  private mapService(row: Record<string, unknown>): ServiceRow {
    return {
      service: String(row.service),
      capability: String(row.capability),
      displayName: row.display_name === null || row.display_name === undefined ? null : String(row.display_name),
      params: row.params === null || row.params === undefined ? null : String(row.params),
      unit: String(row.unit),
      prices: String(row.prices),
      enabled: Number(row.enabled ?? 1) === 1,
      updatedAt: Number(row.updated_at),
    };
  }

  listServices(): ServiceRow[] {
    const rows = this.db.prepare("SELECT * FROM services ORDER BY capability, service").all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapService(r));
  }

  getService(service: string): ServiceRow | null {
    const row = this.db.prepare("SELECT * FROM services WHERE service = ?").get(service);
    return row === undefined ? null : this.mapService(row as unknown as Record<string, unknown>);
  }

  upsertService(input: { service: string; capability: string; displayName?: string | null; params?: string | null; unit: string; prices: string; enabled?: boolean; now?: number }): ServiceRow {
    const now = input.now ?? Date.now();
    this.db.prepare("INSERT INTO services (service, capability, display_name, params, unit, prices, enabled, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(service) DO UPDATE SET capability = excluded.capability, display_name = excluded.display_name, params = excluded.params, unit = excluded.unit, prices = excluded.prices, enabled = excluded.enabled, updated_at = excluded.updated_at").run(input.service, input.capability, input.displayName ?? null, input.params ?? null, input.unit, input.prices, input.enabled === false ? 0 : 1, now);
    return this.getService(input.service)!;
  }

  deleteService(service: string, now = Date.now()): boolean {
    const info = this.db.prepare("UPDATE services SET enabled = 0, updated_at = ? WHERE service = ?").run(now, service);
    return info.changes > 0;
  }

  private mapServicePool(row: Record<string, unknown>): ServicePoolRow {
    return {
      id: String(row.id),
      service: String(row.service),
      provider: String(row.provider),
      upstreamModel: row.upstream_model === null || row.upstream_model === undefined ? null : String(row.upstream_model),
      params: row.params === null || row.params === undefined ? null : String(row.params),
      enabled: Number(row.enabled ?? 1) === 1,
      updatedAt: Number(row.updated_at),
    };
  }

  listServicePool(): ServicePoolRow[] {
    const rows = this.db.prepare("SELECT * FROM service_pool ORDER BY service, provider").all() as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapServicePool(r));
  }

  listServicePoolByService(service: string): ServicePoolRow[] {
    const rows = this.db.prepare("SELECT * FROM service_pool WHERE service = ? ORDER BY provider").all(service) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapServicePool(r));
  }

  getServicePoolEntry(id: string): ServicePoolRow | null {
    const row = this.db.prepare("SELECT * FROM service_pool WHERE id = ?").get(id);
    return row === undefined ? null : this.mapServicePool(row as unknown as Record<string, unknown>);
  }

  /** 幂等 upsert：按 (service, provider) 唯一，原子 ON CONFLICT（并发安全）。 */
  upsertServicePoolEntry(input: { id: string; service: string; provider: string; upstreamModel?: string | null; params?: string | null; enabled?: boolean; now?: number }): ServicePoolRow {
    const now = input.now ?? Date.now();
    this.db.prepare("INSERT INTO service_pool (id, service, provider, upstream_model, params, enabled, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(service, provider) DO UPDATE SET upstream_model = excluded.upstream_model, params = excluded.params, enabled = excluded.enabled, updated_at = excluded.updated_at").run(input.id, input.service, input.provider, input.upstreamModel ?? null, input.params ?? null, input.enabled === false ? 0 : 1, now);
    const row = this.db.prepare("SELECT * FROM service_pool WHERE service = ? AND provider = ?").get(input.service, input.provider) as unknown as Record<string, unknown>;
    return this.mapServicePool(row);
  }

  deleteServicePoolEntry(id: string): boolean {
    const info = this.db.prepare("DELETE FROM service_pool WHERE id = ?").run(id);
    return info.changes > 0;
  }

  /** 68：初始数据（idempotent，不覆盖管理员已改过的行）。Key 不在 seed 内（加密走应用层）。 */
  private seedServiceProviders(): void {
    const now = Date.now();
    const providers: Array<[string, string]> = [
      ["deepseek", JSON.stringify({
        llm: { models: ["deepseek-flash", "deepseek-v4-pro"], modelFamilies: { "deepseek-flash": "deepseek", "deepseek-v4-pro": "deepseek" }, protocols: { "anthropic-messages": { baseURL: "https://api.deepseek.com/anthropic" } } },
        asr: { url: "", protocol: "deepseek-asr-multipart", modelFamilies: { "ds.asr": "deepseek" } },
        tts: { url: "", protocol: "deepseek-tts-json" },
      })],
      ["volcengine", JSON.stringify({
        asr: { url: "wss://openspeech.bytedance.com/api/v3/sauc/bigmodel", protocol: "volc-sauc-ws", models: ["volc.seedasr.sauc.duration"], modelFamilies: { "volc.seedasr.sauc.duration": "doubao" } },
        tts: { url: "https://openspeech.bytedance.com/api/v3/tts/unidirectional", protocol: "volc-tts-unidirectional", models: ["seed-tts-2.0"], modelFamilies: { "seed-tts-2.0": "doubao" }, voices: [{ id: "zh_female_vv_uranus_bigtts", name: "Vivi 2.0", gender: "female" }] },
      })],
      ["aliyun", JSON.stringify({
        llm: { models: ["deepseek-v4.1-flash", "deepseek-v4-pro"], modelFamilies: { "deepseek-v4.1-flash": "deepseek", "deepseek-v4-pro": "deepseek" }, protocols: { "anthropic-messages": { baseURL: "https://maas.qianwenaiapi.com/apps/anthropic" } } },
      })],
    ];
    for (const [provider, params] of providers) {
      this.db.prepare("INSERT INTO provider_configs (provider, params, updated_at) VALUES (?, ?, ?) ON CONFLICT(provider) DO NOTHING").run(provider, params, now);
    }
    const services: Array<[string, string, string, string, string, string | null, number]> = [
      ["deepseek-asr", "asr", "DeepSeek ASR", "per_second", JSON.stringify({ price: 2000 }), JSON.stringify({ family: "deepseek", aliases: ["ds.asr"] }), 1],
      ["doubao-asr", "asr", "豆包 ASR", "per_second", JSON.stringify({ price: 2000 }), JSON.stringify({ family: "doubao", aliases: ["volc.bigmodel"] }), 1],
      ["deepseek-tts", "tts", "DeepSeek TTS", "per_char", JSON.stringify({ price: 1200 }), JSON.stringify({ family: "deepseek", voices: ["ds.stella", "ds.tide"] }), 1],
      ["doubao-tts", "tts", "豆包 TTS", "per_char", JSON.stringify({ price: 1200 }), JSON.stringify({ family: "doubao", voices: ["volc.zh_female_vv_uranus_bigtts"] }), 1],
    ];
    for (const [service, capability, displayName, unit, prices, params, enabled] of services) {
      this.db.prepare("INSERT INTO services (service, capability, display_name, params, unit, prices, enabled, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(service) DO NOTHING").run(service, capability, displayName, params, unit, prices, enabled, now);
    }
    const pool: Array<[string, string, string, string | null, string | null, number]> = [
      ["sp-deepseek-flash-deepseek", "deepseek-flash", "deepseek", "deepseek-flash", null, 1],
      ["sp-deepseek-flash-aliyun", "deepseek-flash", "aliyun", "deepseek-v4.1-flash", null, 0],
      ["sp-deepseek-v4-pro-deepseek", "deepseek-v4-pro", "deepseek", "deepseek-v4-pro", null, 1],
      ["sp-deepseek-asr-deepseek", "deepseek-asr", "deepseek", "ds.asr", null, 1],
      ["sp-doubao-asr-volcengine", "doubao-asr", "volcengine", "volc.seedasr.sauc.duration", null, 1],
      ["sp-deepseek-tts-deepseek", "deepseek-tts", "deepseek", null, JSON.stringify({ voiceMap: { "ds.stella": "stella", "ds.tide": "tide" } }), 1],
      ["sp-doubao-tts-volcengine", "doubao-tts", "volcengine", null, JSON.stringify({ voiceMap: { "volc.zh_female_vv_uranus_bigtts": "zh_female_vv_uranus_bigtts" } }), 1],
    ];
    for (const [id, service, provider, upstreamModel, params, enabled] of pool) {
      this.db.prepare("INSERT INTO service_pool (id, service, provider, upstream_model, params, enabled, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(service, provider) DO NOTHING").run(id, service, provider, upstreamModel, params, enabled, now);
    }
  }

  /** 69：上游成本价目表 seed（micro：1 元 = 1,000,000）。ON CONFLICT DO NOTHING，管理员可改。 */
  private seedUpstreamPrices(): void {
    const now = Date.now();
    const rows: Array<[string, string, string, string]> = [
      ["deepseek", "deepseek-flash", "per_mtok", JSON.stringify({
        peak: { input: 2000000, cacheRead: 40000, cacheWrite: 0, output: 8000000 },
        offPeak: { input: 1000000, cacheRead: 20000, cacheWrite: 0, output: 4000000 },
      })],
      ["deepseek", "deepseek-v4-pro", "per_mtok", JSON.stringify({
        peak: { input: 9000000, cacheRead: 300000, cacheWrite: 0, output: 27000000 },
        offPeak: { input: 4500000, cacheRead: 150000, cacheWrite: 0, output: 13500000 },
      })],
      ["aliyun", "deepseek-v4.1-flash", "per_mtok", JSON.stringify({
        busy: { input: 2000000, cacheRead: 200000, cacheWrite: 0, output: 8000000 },
        idle: { input: 1000000, cacheRead: 100000, cacheWrite: 0, output: 4000000 },
      })],
      ["aliyun", "deepseek-v4-pro", "per_mtok", JSON.stringify({
        busy: { input: 9000000, cacheRead: 900000, cacheWrite: 0, output: 27000000 },
        idle: { input: 4500000, cacheRead: 450000, cacheWrite: 0, output: 13500000 },
      })],
      ["deepseek", "ds.asr", "per_second", JSON.stringify({ perSecond: 216.6667 })],
      ["volcengine", "volc.seedasr.sauc.duration", "per_second", JSON.stringify({ perSecond: 277.7778 })],
      ["deepseek", "deepseek-tts", "per_char", JSON.stringify({ perChar: 300 })],
      ["volcengine", "seed-tts-2.0", "per_char", JSON.stringify({ perChar: 280 })],
    ];
    const stmt = this.db.prepare("INSERT INTO upstream_prices (provider, upstream_model, unit, rates, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(provider, upstream_model) DO NOTHING");
    for (const [provider, model, unit, rates] of rows) stmt.run(provider, model, unit, rates, now);
  }

  /** 68：一次性迁移（meta 标记防重跑）：旧语音参数 → provider_configs；llm_models 价格 → services。 */
  private migrateLegacyToServiceProviders(): void {
    const done = this.db.prepare("SELECT value FROM meta WHERE key = ?").get("68_service_providers_migrated");
    if (done !== undefined) return;
    const now = Date.now();

    // (a) voice_provider_configs 的 url/resourceId 合并进 provider_configs（协议由 seed 提供，不迁移）。
    const vcs = this.db.prepare("SELECT provider, params FROM voice_provider_configs").all() as unknown as Array<{ provider: string; params: string }>;
    for (const vc of vcs) {
      let vp: Record<string, unknown>;
      try { vp = JSON.parse(vc.params) as Record<string, unknown>; } catch { continue; }
      const pcfg = this.getProviderConfig(vc.provider);
      if (pcfg === null) continue;
      let pp: Record<string, unknown>;
      try { pp = JSON.parse(pcfg.params) as Record<string, unknown>; } catch { pp = {}; }
      const asr = (pp.asr ?? {}) as Record<string, unknown>;
      const tts = (pp.tts ?? {}) as Record<string, unknown>;
      if (typeof vp.asrUrl === "string" && vp.asrUrl !== "") asr.url = vp.asrUrl;
      if (typeof vp.ttsUrl === "string" && vp.ttsUrl !== "") tts.url = vp.ttsUrl;
      if (typeof vp.ttsResourceId === "string" && vp.ttsResourceId !== "") tts.resourceId = vp.ttsResourceId;
      if (Object.keys(asr).length) pp.asr = asr;
      if (Object.keys(tts).length) pp.tts = tts;
      this.upsertProviderConfig(vc.provider, JSON.stringify(pp), now);
    }

    // (b) llm_models → services（LLM 模型代理：价格/显示/容量；family 取 provider）。
    const models = this.db.prepare("SELECT * FROM llm_models").all() as unknown as Array<Record<string, unknown>>;
    for (const m of models) {
      const id = String(m.id);
      if (this.db.prepare("SELECT 1 FROM services WHERE service = ?").get(id) !== undefined) continue;
      const prices = JSON.stringify({
        input: Number(m.input_price_micro), output: Number(m.output_price_micro),
        cacheRead: Number(m.cache_read_price_micro), cacheWrite: Number(m.cache_write_price_micro),
      });
      this.upsertService({
        service: id, capability: "llm", displayName: String(m.display_name),
        params: JSON.stringify({ family: String(m.provider || "deepseek") }),
        unit: "per_mtok", prices, enabled: Number(m.enabled ?? 1) === 1, now,
      });
    }

    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING").run("68_service_providers_migrated", "1");
  }

  // ---- 账号删除（R7：墓碑化，保留 orders/payments 账务 + audit 留痕）----

  deleteAccount(id: number): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM sms_codes WHERE user_id = ?").run(id);
      this.db.prepare("DELETE FROM email_codes WHERE user_id = ?").run(id);
      this.db.prepare("DELETE FROM host_share WHERE user_id = ?").run(id);
      this.db.prepare("DELETE FROM host_share WHERE host_id IN (SELECT id FROM hosts WHERE owner_id = ?)").run(id);
      this.db.prepare("DELETE FROM join_tokens WHERE owner_id = ?").run(id);
      this.db.prepare("DELETE FROM refresh_tokens WHERE user_id = ?").run(id);
      this.db.prepare("DELETE FROM hosts WHERE owner_id = ?").run(id);
      this.db.prepare("DELETE FROM subscriptions WHERE user_id = ?").run(id);
      this.db.prepare("DELETE FROM apple_tokens WHERE user_id = ?").run(id);
      // 墓碑：抹除个人数据 + 释放 name（可重注册）；orders/payments/audit 保留（账务与留痕）
      this.db
        .prepare(
          "UPDATE users SET name = ?, password_hash = '!deleted', email = NULL, phone = NULL, email_verified = 0, phone_verified = 0, totp_secret = NULL, account_status = 'deleted', plan_status = NULL, plan_expires_at = NULL, trial_started_at = NULL, wxapp_openid = NULL, apple_sub = NULL, apple_email = NULL, apple_full_name = NULL WHERE id = ?",
        )
        .run(`deleted-${id}`, id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }
}
