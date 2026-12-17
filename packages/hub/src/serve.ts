/**
 * serve.ts — `rdsh-hub serve` 编排：config → DB → JWT 密钥 → TLS → 服务器 → 生命周期。
 *
 * 43b：支持两种后端——sqlite（默认，HubDb）与 postgres（pg 连接池 + createPgStore）。
 * 定时任务全部走异步 store；SQLite 专属的 VACUUM 备份仅在 sqlite 后端启用。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { loadHubConfig, resolveHubConfigPath } from "./config.ts";
import { HubDb } from "./db.ts";
import type { UserRow } from "./db.ts";
import { Jwt } from "./jwt.ts";
import { HubAuth } from "./auth.ts";
import { TunnelRegistry } from "./tunnel.ts";
import { EventHub } from "./events.ts";
import { startHubServer, loadHubTls } from "./server.ts";
import { createSqliteStore, type HubStore } from "./store.ts";
import { createPgPool, migratePg } from "./pg.ts";
import { createPgStore } from "./pg-store/index.ts";
import { defaultPortalDir } from "./portal.ts";
import { backupNow, pruneBackups } from "./backup.ts";
import { loadHostCookieSigner } from "./hostcookie.ts";
import { loadKek } from "./crypto-upstream-keys.ts";
import { backfillDisplayNames } from "./display-name.ts";

/**
 * Q9：用户缓存同步失效——包装用户写方法，写后回读最新 UserRow 写回缓存。
 * verifyAccess 只依赖 ver + accountStatus，故改密/封禁/解锁/删除即时生效。
 * 封号/删除时额外关闭该用户的事件订阅（A3 §7：events 鉴权只在 upgrade 一次）。
 */
function wrapUserMutations(store: HubStore, cache: Map<number, UserRow>, closeUser: (id: number) => void): HubStore {
  const MUTATE: Array<keyof HubStore> = [
    "setPassword", "bumpVersion", "setAccountStatus", "deleteAccount", "removeUser",
    "setTotpSecret", "clearTotpSecret", "setRole", "lockAccount", "unlockAccount",
    "setDisplayName",
    "setEmail", "setPhone", "bindWechat", "bindWechatApp", "bindApple",
    "clearWechat", "clearEmail", "clearPhone", "clearApple", "setPlan", "setFreeSince",
    "setEmailVerified", "setPhoneVerified",
  ];
  const wrapped = { ...store } as HubStore;
  for (const m of MUTATE) {
    const orig = (store as unknown as Record<string, unknown>)[m];
    if (typeof orig !== "function") continue;
    (wrapped as unknown as Record<string, unknown>)[m] = async (...args: unknown[]) => {
      const result = await (orig as (...a: unknown[]) => Promise<unknown>).apply(store, args);
      const id = args[0];
      if (typeof id === "number") {
        const fresh = await store.getUserById(id);
        if (fresh !== null) cache.set(id, fresh);
        else cache.delete(id);
        // 硬删（fresh=null）/ 软删（deleted）/ 封号（banned）→ 关闭事件订阅。
        if (fresh === null || fresh.accountStatus === "deleted" || fresh.accountStatus === "banned") closeUser(id);
      }
      return result;
    };
  }
  return wrapped;
}

export interface HubServeOptions {
  configPath?: string;
  host?: string;
  port?: number;
}

/** 读取或生成 JWT 签名密钥（0600，自动创建）。 */
export async function loadJwtKey(path: string, opts: { allowCreate?: boolean } = {}): Promise<Buffer> {
  try {
    return Buffer.from(await readFile(path, "utf8"), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    if (opts.allowCreate !== true) {
      throw new Error(`missing JWT key: ${path} (run "rdsh-hub init")`);
    }
    await mkdir(dirname(path), { recursive: true });
    const key = randomBytes(32);
    await writeFile(path, key.toString("base64url"), { mode: 0o600 });
    return key;
  }
}

/** 启动 hub 服务器。进程常驻：SIGINT/SIGTERM 优雅退出。 */
export async function serveHub(opts: HubServeOptions): Promise<void> {
  const configPath = resolveHubConfigPath(opts.configPath);
  const config = await loadHubConfig(configPath);
  const host = opts.host ?? config.host;
  const port = opts.port ?? config.port;

  // behindProxy：反代终止 TLS，hub 监听 http（无需证书）
  const tls = config.behindProxy ? undefined : await loadHubTls(config.tls);

  // ---- 后端选择：sqlite（默认） / postgres ----
  const driver = config.db?.driver ?? "sqlite";
  let db: HubDb | undefined;
  let store: HubStore;
  let cache: Map<number, UserRow> | undefined;
  let lookupUser: (id: number) => UserRow | null;
  let dbLabel: string;
  let dbSize: (() => Promise<number>) | undefined;
  const events = new EventHub();
  let pgPool: ReturnType<typeof createPgPool> | undefined;
  if (driver === "postgres") {
    const pool = createPgPool(config.db?.dsn ?? "");
    pgPool = pool;
    await migratePg(pool, "serve");
    dbSize = async () => Number((await pool.query<{ s: string }>("SELECT pg_database_size(current_database()) AS s")).rows[0]!.s);
    // Q9：用户缓存（预加载 + 5s 增量刷新 + 写路径同步失效）。
    // 70 A1：reload 从全表改增量（change_seq > lastSeq），CPU/GC 从 O(注册数) 降为 O(变化量)。
    cache = new Map<number, UserRow>();
    const cacheRef = cache;
    store = wrapUserMutations(createPgStore(pool), cacheRef, (id) => events.closeUser(id));
    let lastSeq = 0;
    const reload = async (): Promise<void> => {
      const changed = await store.listUsersSince(lastSeq);
      const deleted = await store.listUserDeletionsSince(lastSeq);
      if (changed.length === 0 && deleted.length === 0) return;
      let maxSeq = lastSeq;
      for (const u of changed) {
        cacheRef.set(u.id, u);
        if (u.changeSeq > maxSeq) maxSeq = u.changeSeq;
      }
      for (const d of deleted) {
        cacheRef.delete(d.userId);
        if (d.changeSeq > maxSeq) maxSeq = d.changeSeq;
      }
      lastSeq = maxSeq;
    };
    await reload();
    // 定时刷新失败不能变成 unhandled rejection 崩进程（PG 瞬时错误）；只记日志，下轮重试。
    setInterval(() => void reload().catch((err) => console.error("[hub] user cache reload failed:", err instanceof Error ? err.message : err)), 5000).unref();
    lookupUser = (id) => cacheRef.get(id) ?? null;
    dbLabel = config.db?.dsn?.replace(/(\/\/[^:]+:)[^@]*@/, "$1***@") ?? "";
  } else {
    db = new HubDb(config.dbPath);
    store = createSqliteStore(db);
    lookupUser = (id) => db!.getUserById(id);
    dbLabel = config.dbPath;
  }

  // 账号展示名存量回填（一次性；meta 标记防重跑），在开始服务前完成。
  try {
    await backfillDisplayNames(store);
  } catch (err) {
    console.error("[hub] display_name backfill failed:", err instanceof Error ? err.message : err);
  }

  // ---- 定时任务（异步 store）----
  const auditRetentionMs = (config.security?.auditRetentionDays ?? 90) * 24 * 3600 * 1000;
  const pruneAudit = async (): Promise<void> => { await store.pruneAudit(Date.now() - auditRetentionMs); };
  void pruneAudit();
  setInterval(() => void pruneAudit(), 24 * 3600 * 1000).unref();
  // 产品分析事件明细保留 90 天（57-retention-analytics R8；日聚合长期不清理）
  const analyticsRetentionMs = 90 * 24 * 3600 * 1000;
  const pruneAnalytics = async (): Promise<void> => { await store.pruneAnalyticsEvents(Date.now() - analyticsRetentionMs); };
  void pruneAnalytics();
  setInterval(() => void pruneAnalytics(), 24 * 3600 * 1000).unref();
  const markNodesOffline = async (): Promise<void> => { await store.markNodesOffline(Date.now() - 90_000); };
  setInterval(() => void markNodesOffline(), 30_000).unref();
  const pruneBindSessions = async (): Promise<void> => { await store.pruneExpiredBindSessions(); };
  void pruneBindSessions();
  setInterval(() => void pruneBindSessions(), 10 * 60 * 1000).unref();
  const pruneJoinTokens = async (): Promise<void> => { await store.pruneExpiredJoinTokens(); };
  void pruneJoinTokens();
  setInterval(() => void pruneJoinTokens(), 24 * 3600 * 1000).unref();
  // 71 B2：算术验证码过期清理（5 分钟 TTL；10 分钟扫一次足够）。
  const pruneCaptcha = async (): Promise<void> => { await store.pruneExpiredCaptchaChallenges(); };
  setInterval(() => void pruneCaptcha(), 10 * 60 * 1000).unref();
  // 71 B3：微信流程态过期清理（10 分钟 TTL）。
  const pruneWechatFlows = async (): Promise<void> => { await store.pruneExpiredWechatFlows(); };
  setInterval(() => void pruneWechatFlows(), 10 * 60 * 1000).unref();
  // 71 B6：node_metrics 保留 7 天（原表无 prune；广播会放大写入）。
  const pruneNodeMetrics = async (): Promise<void> => { await store.pruneNodeMetrics(Date.now() - 7 * 24 * 3600 * 1000); };
  setInterval(() => void pruneNodeMetrics(), 24 * 3600 * 1000).unref();
  // 71 B5：吊销表保留 1 小时（N5 下发 TTL 5 分钟，留足重试余量）。
  const pruneRevocations = async (): Promise<void> => { await store.pruneRevocations(Date.now() - 3600_000); };
  setInterval(() => void pruneRevocations(), 10 * 60 * 1000).unref();
  // 71 B6：宕机实例清理（>7 天无心跳的实例行；读时另有 90s 活跃判定过滤）。
  const pruneHubInstances = async (): Promise<void> => { await store.pruneHubInstances(Date.now() - 7 * 24 * 3600 * 1000); };
  setInterval(() => void pruneHubInstances(), 24 * 3600 * 1000).unref();

  // 每日快照备份（SQLite 专属 VACUUM INTO；postgres 走托管 pg_dump / 43c）
  const backupDir = config.backup?.dir ?? join(dirname(config.dbPath), "backups");
  const backupKeepDays = config.backup?.keepDays ?? 7;
  if (db !== undefined) {
    const runBackup = (): void => {
      try {
        backupNow(db!, backupDir);
        pruneBackups(backupDir, backupKeepDays);
      } catch (err) {
        console.error(`[hub] backup failed:`, err instanceof Error ? err.message : err);
      }
    };
    setInterval(runBackup, 24 * 3600 * 1000).unref();
  }

  // 51：配置了 llm.upstreamKeyPool 时，启动即校验 KEK（缺失/长度错误 → 拒绝启动）
  if (config.llm?.upstreamKeyPool !== undefined) {
    const kekDir = process.env.RDSH_LLM_UPSTREAM_KEK_DIR ?? config.llm.upstreamKeyPool.kekDir;
    loadKek(kekDir, config.llm.upstreamKeyPool.kekVersion ?? 1);
  }

  const allowKeyCreate = config.security?.allowKeyCreate === true;
  const jwt = new Jwt(await loadJwtKey(config.jwtKeyPath, { allowCreate: allowKeyCreate }));
  const hostCookieSigner = loadHostCookieSigner(join(dirname(config.jwtKeyPath), "hub-hostcookie.key"), { allowCreate: allowKeyCreate });
  config.hostCookiePubKey = hostCookieSigner.publicKeyHex;
  const auth = new HubAuth(store, lookupUser, jwt, config.security, hostCookieSigner, driver === "postgres" ? (u) => cache?.set(u.id, u) : undefined);
  const tunnels = new TunnelRegistry();

  const portalDir = defaultPortalDir();
  const { server, actualPort } = await startHubServer({
    host,
    port,
    tls,
    behindProxy: config.behindProxy,
    db,
    store,
    pgPool,
    configPath,
    dbSize,
    userCacheSize: () => cache?.size ?? 0,
    auth,
    tunnels,
    events,
    portalDir,
    email: config.email,
    captcha: config.captcha,
    security: config.security,
    sms: config.sms,
    registration: config.registration,
    registrationDailyLimit: config.registrationDailyLimit,
    registrationMaxUsers: config.registrationMaxUsers,
    billing: config.billing,
    site: config.site,
    wechatLogin: config.wechatLogin,
    wechatAppLogin: config.wechatAppLogin,
    appSchemes: config.appSchemes,
    appleLogin: config.appleLogin,
    e2ee: config.e2ee,
    backup: { dir: backupDir, keepDays: backupKeepDays },
    hostCookiePubKey: config.hostCookiePubKey,
    hostCookieDomain: config.hostCookieDomain,
    defaultRelayUrl: config.defaultRelayUrl,
    relay: config.relay,
    relayAllocation: config.relayAllocation,
    hostCookieSigner,
    llm: config.llm,
  });

  // 71 B6：实例自注册（relay 经 N5 拿到同区实例列表）；每 30s 刷 last_seen_at。
  if (config.instanceUrl !== undefined) {
    const region = config.instanceRegion ?? "cn";
    try {
      await store.upsertHubInstance(config.instanceUrl, region, null, Date.now());
    } catch (err) {
      // 注册失败不致命：实例仍可服务，只是暂不在广播列表（下轮 touch 不会补注册，需重启）。
      console.error("[hub] hub_instances register failed:", err instanceof Error ? err.message : err);
    }
    setInterval(() => {
      void store.touchHubInstance(config.instanceUrl!, Date.now()).catch((err) =>
        console.error("[hub] hub_instances touch failed:", err instanceof Error ? err.message : err),
      );
    }, 30_000).unref();
  }

  const scheme = tls ? "https" : "http";
  const regMode = config.registration === "open" ? "registration open" : "registration closed (admin creates users)";
  console.log(`rdsh-hub serve: hub on ${scheme}://${host === "0.0.0.0" ? "0.0.0.0" : host}:${actualPort}`);
  console.log(`rdsh-hub serve: db: ${dbLabel}`);
  console.log(`rdsh-hub serve: portal: ${portalDir}`);
  console.log(`rdsh-hub serve: users managed via 'rdsh-hub user add|rm|ls' — ${regMode}`);

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nrdsh: received ${signal}, shutting down...`);
    server.close();
    db?.close();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGHUP", () => shutdown("SIGHUP"));
  // 常驻：进程靠信号退出（shutdown 里 process.exit）；防止函数返回后
  // CLI 的 main().then(exit) 误退出服务进程
  await new Promise<void>(() => {});
}
