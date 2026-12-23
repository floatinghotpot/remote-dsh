/**
 * join.ts — `rdsh join <hub-url>`：出站隧道客户端（公网模式，M3）。
 *
 * 流程：spawn dsh（复用）→ 注册（join token → host token）→ WSS 隧道（?token=）
 * → 帧循环（OPEN http/ws → 本地 dsh 转发 → 响应帧回传）→ 断线指数退避重连。
 *
 * 安全：只出站（不监听任何入站端口）；hub 认证在层 1，gateway 侧只认隧道内来源。
 *
 * 06-dsh-plugin 重构（D13 钩子落地）：`join()`（CLI 形态，spawn dsh + 信号退出）
 * 拆出 `startJoin()`（no-spawn、外部 target、可停止、onState/onLog）——插件复用。
 */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { hostname as osHostname } from "node:os";
import { randomUUID, verify as edVerify, createPublicKey } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { WebSocket } from "ws";
import { FrameParser, FRAME_TYPE, encodeFrame, jsonPayload, parseJsonPayload, FLAG_E2E, MAX_PAYLOAD_LENGTH, isUnknownCoreType } from "rdsh-tunnel";
import type { Frame } from "rdsh-tunnel";
import { findDsh, spawnDsh, exchangeDshSessionCookie, detectDshVersion, dshVersionWarning, checkRemotePickerGraph, remotePickerWarning } from "./spawn-dsh.ts";
import { provisionLlm } from "./llm-provision.ts";
import { rewriteHeadersForDsh } from "./proxy.ts";
import type { ProxyTarget } from "./proxy.ts";
import { clearPersistedToken, persistToken, readPersistedToken, readJoinMeta, persistJoinMeta } from "./token-store.ts";
import { decodeBody, encodeBody, firstEncoding } from "./http-encoding.ts";
import { UsageMeter, localDate } from "./usage.ts";
import type { UsageSnapshot } from "./usage.ts";
import { acquireJoinLock, releaseJoinLock, readJoinLock } from "./lock.ts";
import type { JoinLockRole } from "./lock.ts";
import { responderHandshake, Aead } from "./e2ee.ts";
import type { KeyPair, E2eeKeys } from "./e2ee.ts";
import { loadOrCreateDeviceId } from "./device-id.ts";
import { defaultHostMetaPath, readHostMeta } from "./host-meta.ts";
import { loadOrCreateE2eeKeyPair } from "./e2ee-key-store.ts";
import { GATE_COOKIE, signGateCookie, verifyGateCookie, verifyGateCode } from "./access-gate.ts";
import { startDirect, directBootstrapScript } from "./direct.ts";
import type { DirectHandle } from "./direct.ts";
import { createDirectTicketManager } from "./direct-ticket.ts";
import { loadOrCreateDirectSecret } from "./direct-secret.ts";
import { RDSH_WEBVIEW_API, injectHtmlScript } from "./rdsh-webview-api.ts";
import {
  DIRECT_CANDIDATES_MAX_BODY,
  DirectCandidatesError,
  openDirectCandidatesRequest,
  sealDirectCandidatesResponse,
} from "./direct-candidates-crypto.ts";

/**
 * 页面授权脚本（plain 与 raw 两条 inner dispatcher 共用，禁止各写一份）：
 * 直连 bootstrap + （设了口令时）raw 门禁解锁 token。
 *
 * 为什么 raw 通道也**必须**注入：raw（E2EE）流按设计不向 host 转发任何 cookie，
 * 页面只能靠这段脚本带 token 请求 `/__rdsh/authorize` 才能把 rawAuthorized 置真；
 * 漏注入 ⇒ raw 门禁（accessCode 非空时为 fail-closed）永远无法满足 ⇒ 经 E2EE 的
 * 客户端每个请求都被 CLOSE 403、表现为"一直 connecting"。
 * （24-direct-first 首版只在 plain 注入，E2EE 客户端因此被锁死；本函数即该回归的单一来源。）
 */
export function pageAuthorizeScript(accessCode: string | null): string {
  return directBootstrapScript(accessCode === null ? null : signGateCookie(accessCode).value);
}

export interface JoinOptions {
  hubUrl: string;
  /** join token（用户级，register 换 host token） */
  token?: string;
  /** 清除持久化 token 并强制重新配对 */
  reset?: boolean;
  /** `dsh` 可执行文件路径；只有 `join()`（CLI）据此 spawn，`startJoin()`（插件路径）忽略。 */
  dshPath?: string;
  /** 跳过 TLS 证书校验（自签 hub 用；正式证书无需，缺省自动检测） */
  insecure?: boolean;
  /** 主机名（注册命名 / host.json） */
  name?: string;
  /** DSH UI 兼容（透传 host.json dshUiCompat；缺省 true） */
  dshUiCompat?: { trustE2EEAsLoopback?: boolean };
  /** 网关访问口令（feature 15；accessCode null = 关闭） */
  gateway?: { accessCode?: string | null };
  /** 52：自动配置 DSH 的 rdsh-llm-router provider + key（缺省开启；false 关闭） */
  llm?: { provision?: boolean };
  /** 直连口（24-direct-first，A 案）：host/port 来自 host.json；缺省不监听 */
  direct?: { host?: string; port?: number };
  /** host E2EE 静态密钥对目录（缺省 ~/.rdsh；**仅供测试注入**，生产不要传 —— 见 e2ee-key-store.ts） */
  e2eeKeyDir?: string;
  /** device-id 目录（缺省 ~/.rdsh；**仅供测试注入**，生产不要传 —— 见 device-id.ts） */
  deviceIdDir?: string;
}

/** 注册/接入结果：解析出的 host token + 是否需 insecure + 生效的主机名（缺省=机器 hostname）。 */
export interface RegisterOutcome {
  token: string;
  insecure: boolean;
  name: string;
  /** 本机 hostId（REDIRECT 验签用）。 */
  hostId: string;
  /** 账号服务 host-cookie 公钥 hex（REDIRECT 验签用，R17）。 */
  hostCookiePubKey: string;
}

/** 隧道状态机（onState 事件值）。 */
export type JoinState = "connecting" | "connected" | "reconnecting" | "rejected" | "stopped" | "superseded";

/** join 核心事件钩子（插件面板实时状态 + 日志预留）。 */
export interface JoinHooks {
  onState?(state: JoinState, detail?: { message?: string; delayMs?: number }): void;
  onLog?(level: "info" | "warn" | "error", message: string): void;
}

/** no-spawn、外部 target 的 join 隧道启动参数（CLI 与插件共用）。 */
export interface StartJoinOptions {
  hubUrl: string;
  /** 已解析的 host token（registerJoin 结果） */
  token: string;
  insecure: boolean;
  /** 转发目标（no-spawn：外部 dsh 的 loopback 地址） */
  target: ProxyTarget;
  /** pid 锁 role：cli / plugin */
  role: JoinLockRole;
  /** 锁文件路径（缺省 ~/.rdsh/join.lock；测试可注入临时路径） */
  lockPath?: string;
  /** E2EE 静态密钥对目录（缺省 ~/.rdsh；**仅供测试注入**，见 e2ee-key-store.ts） */
  e2eeKeyDir?: string;
  hooks?: JoinHooks;
  /** DSH UI 兼容（缺省 trustE2EEAsLoopback=true；false 关闭 JS patch） */
  dshUiCompat?: { trustE2EEAsLoopback?: boolean };
  /** 网关访问口令（feature 15；accessCode null = 关闭） */
  gateway?: { accessCode?: string | null };
  /** 52：自动配置 DSH 的 rdsh-llm-router provider + key（缺省开启；false 关闭） */
  llm?: { provision?: boolean };
  /** 直连相关回调（24-direct-first；提供时启用 raw 门禁 + 候选/直连票端点） */
  direct?: {
    candidates: () => { host: string; port: number }[];
    mintTicket: () => string;
  };
  /** 主机名（challenge 页展示；缺省「本主机」） */
  name?: string;
  /** 宿主代持的 dsh 浏览器会话 cookie（`dsh-auth-*`，0.1.2+）；有值时注入隧道→本地转发 */
  dshAuthCookieHeader?: string | null;
  /** 本机 hostId（REDIRECT 验签用）。 */
  hostId?: string;
  /** 账号服务 host-cookie 公钥 hex（REDIRECT 验签用，R17）。 */
  hostCookiePubKey?: string;
  /**
   * 心跳间隔（缺省 30s，协议 PROTOCOL.md「心跳与重连」）。
   * 测试可注入毫秒级小值以快速验证超时判定。
   */
  heartbeatMs?: number;
  /**
   * 发出 PING 后等待对端任何帧的上限（缺省 10s）；超时即判连接已死并主动断开。
   * 测试可注入小值。
   */
  pongTimeoutMs?: number;
  /**
   * 用量上报器（可选）：需要在**隧道生命周期之外**独立上报时传入
   * （例：插件的直连口比隧道活得久，重连换 handle 不能换 reporter，且隧道断开期间
   * 直连口仍在服务、仍需继续上报）。缺省由 `startJoin` 新建一个并自行 start/stop。
   */
  reporter?: UsageReporter;
}

/** 可停止的 join 隧道句柄。 */
export interface JoinHandle {
  stop(opts?: { flushTimeoutMs?: number }): Promise<void>;
  /**
   * 用量计量器（CLI 与插件**共用同一份**实现，见 `startJoin` 内注释）。
   * 直连口把它传给自己（`startDirect({ meter })`）后，direct 字节才会被计量上报。
   */
  meter: UsageMeter;
  /** 运行中切换 DSH UI 兼容（trustE2EEAsLoopback）；下一个请求即生效。 */
  setUiCompat(trustE2EEAsLoopback: boolean): void;
  /** 运行中设置/清除访问口令（null = 关闭 gate）；下一个请求即生效。 */
  setAccessCode(code: string | null): void;
}

/** 判断错误是否为 TLS 证书类错误（自签/过期/域名不匹配）。 */
function isCertError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code ?? "";
  return (
    code.includes("CERT_") ||
    code.includes("TLS") ||
    code.includes("SELF_SIGNED") ||
    code.includes("UNABLE_TO_VERIFY") ||
    code.includes("DEPTH_ZERO")
  );
}

/** 探测 hub 是否需 insecure：以严格校验握手一次；证书错误 → true（需 insecure）。 */
export async function detectInsecure(hubUrl: string): Promise<boolean> {
  try {
    await hubRequest(hubUrl, "/api/auth/login", { method: "GET", insecure: false });
    return false; // TLS 握手成功
  } catch (err) {
    return isCertError(err);
  }
}

const HEARTBEAT_MS = 30_000;
/** 发出 PING 后等待对端任何帧的上限：超时即判连接已死并主动断开（协议 PROTOCOL.md）。 */
const PONG_TIMEOUT_MS = 10_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;

/** hub HTTP 调用（node:https 支持自签跳过校验 —— undici fetch 不受 NODE_TLS_REJECT_UNAUTHORIZED 影响）。 */
export function hubRequest(
  baseUrl: string,
  path: string,
  opts: { method: string; insecure: boolean; body?: unknown; signal?: AbortSignal },
  timeoutMs = 10_000,
): Promise<{ ok: boolean; status: number; body: Record<string, unknown> }> {
  const url = new URL(baseUrl + path);
  const lib = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    /** 幂等结算：无论超时 / 响应 / 错误 / 中止哪条路径先到，都只结算一次并清掉超时定时器与中止监听。 */
    const done = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (onAbort !== undefined && opts.signal !== undefined) opts.signal.removeEventListener("abort", onAbort);
      fn();
    };
    const req = lib(
      {
        host: url.hostname,
        port: url.port === "" ? undefined : Number(url.port),
        path: url.pathname + url.search,
        method: opts.method,
        headers: { "content-type": "application/json" },
        rejectUnauthorized: !opts.insecure,
        // 不进入全局 keep-alive 连接池：hub 调用低频（用量上报/控制面），池化 socket 会在
        // 响应后残留 ~5s，把收尾后的宿主进程再拉几秒；按请求新建 agent，响应完即关。
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          done(() => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let body: Record<string, unknown> = {};
            try {
              body = JSON.parse(raw) as Record<string, unknown>;
            } catch {
              // 非 JSON（如反代/LB 返回的 HTML 错误页）：保留原始片段到日志，否则错误细节全丢、无从诊断。
              console.warn(`rdsh: hub ${path} returned non-JSON (status ${res.statusCode ?? 0}): ${raw.slice(0, 256)}`);
            }
            resolve({ ok: res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode ?? 0, body });
          }),
        );
        res.on("error", (err) => done(() => reject(err)));
      },
    );
    // 超时兜底：`req.destroy(err)` 连同底层 socket 一起断掉（避免 hub 黑洞挂半开连接），
    // 再**直接结算**——`destroy` 触发的 error 事件未必每次都会冒到 `req.on("error")`
    //（响应头已到、body 挂起时，res 可能只发 aborted/close 而不发 error）。
    timer = setTimeout(() => {
      const err = new Error(`hub request timed out after ${timeoutMs}ms: ${path}`);
      req.destroy(err);
      done(() => reject(err));
    }, timeoutMs);
    timer.unref();
    req.on("error", (err) => done(() => reject(err)));
    req.end(opts.method === "POST" ? JSON.stringify(opts.body ?? {}) : undefined);
    // 中止支持：在 end() 之后接线，保证「信号已中止」时 destroy 发生在请求已发送之后（否则 end() 会作用在已销毁的请求上）。
    if (opts.signal !== undefined) {
      onAbort = (): void => {
        const err = new Error(`hub request aborted: ${path}`);
        req.destroy(err);
        done(() => reject(err));
      };
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/** 调用 hub self-revoke 注销本机（host 持自己的 host token）。`rdsh leave` 使用。 */
export async function selfRevoke(hubUrl: string, token: string, insecure: boolean): Promise<void> {
  const res = await hubRequest(hubUrl, "/api/hosts/self-revoke", { method: "POST", insecure, body: { token } });
  if (!res.ok) {
    const msg = (res.body as { error?: { message?: string } }).error?.message ?? `HTTP ${res.status}`;
    throw new Error(`hub rejected self-revoke: ${msg}`);
  }
}

/**
 * 用量上报器（11-usage-analytics T3b）—— CLI 与插件**共用**的一份实现。
 *
 * 它只负责「定时 + 停止时上报」；meter 可由调用方提供（插件要让直连口与隧道共享
 * 同一个 meter，且直连口比隧道活得久）。生命周期**完全由调用方控制**：
 * - CLI：进程级。`start()` 后 60s 定时上报，退出前 `stop()` 带上限最终上报。
 * - 插件：进程级。`start()` 一次；重连/换 hub 时 `setTarget()` 更新上报目标——这样即便
 *   隧道断开、只有直连口在服务，它也能继续上报直连字节（不再依赖隧道活着）。
 *
 * 设备端**只报 direct**：转发（relay）计量归 Relay（否则 `usage_daily` 按天 SUM 会双计）。
 */
const META_INTERVAL_MS = 30 * 60 * 1000;

export class UsageReporter {
  readonly meter: UsageMeter;
  private hubUrl: string;
  private token: string;
  private insecure: boolean;
  private readonly instanceId: string;
  private timer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> | null = null;
  private pendingFlush = false;
  /** 在途上报的中止句柄：`flush(更短)` / `stop()` 用它中止旧请求，保证收尾有界。 */
  private inFlightAbort: AbortController | null = null;
  /** 在途 flush 链使用的超时；`flush(更短)` 据此决定是否中止在途重跑。 */
  private inFlightTimeoutMs = 10_000;

  private readonly role: JoinLockRole;
  /** `rdsh-meta.json`：外层写的形态与版本快照，本类只读。 */
  private readonly hostMetaPath: string;
  private readonly versionsOverride: Record<string, string> | null;
  private readonly metaIntervalMs: number;
  /** meta 上报的下次到期时刻（0 = 立即）；404/401/400 后置 metaDisabled。 */
  private metaDueAt = 0;
  private metaDisabled = false;
  private metaInFlight: Promise<void> | null = null;

  constructor(opts: {
    hubUrl: string;
    token: string;
    insecure: boolean;
    instanceId?: string;
    meter?: UsageMeter;
    /** 网关形态：cli（rdsh serve）/ plugin（dsh-web-remote）。缺省 cli。 */
    role?: JoinLockRole;
    /** 元数据文件路径（缺省与 `~/.rdsh/host.json` 同目录）。 */
    hostMetaPath?: string;
    /** 版本覆盖（仅测试注入；缺省读 `hostMetaPath`）。 */
    versions?: Record<string, string>;
    /** meta 上报节流（缺省 30 分钟，测试可调小）。 */
    metaIntervalMs?: number;
  }) {
    this.meter = opts.meter ?? new UsageMeter();
    this.hubUrl = opts.hubUrl;
    this.token = opts.token;
    this.insecure = opts.insecure;
    this.instanceId = opts.instanceId ?? randomUUID();
    this.role = opts.role ?? "cli";
    this.hostMetaPath = opts.hostMetaPath ?? defaultHostMetaPath();
    this.versionsOverride = opts.versions ?? null;
    this.metaIntervalMs = opts.metaIntervalMs ?? META_INTERVAL_MS;
  }

  /**
   * 上报设备类型与版本（63-bind-agent-box）。
   *
   * 幂等、按 `metaIntervalMs` 节流；hub 无该端点（404）/ token 失效（401）/ 请求不合法（400）
   * 时**永久停用**，避免每个周期都打日志、刷失败计入。网络错误只跳过本次。
   */
  async reportMeta(force = false): Promise<void> {
    if (this.metaDisabled) return;
    if (!force && Date.now() < this.metaDueAt) return;
    if (this.metaInFlight !== null) return this.metaInFlight;
    this.metaDueAt = Date.now() + this.metaIntervalMs;
    const run = this.reportMetaOnce();
    this.metaInFlight = run;
    try {
      await run;
    } finally {
      this.metaInFlight = null;
    }
  }

  private async reportMetaOnce(): Promise<void> {
    // 只读一个文件：形态与版本都由外层（CLI / 插件 / 盒子安装流程）写好，这里不探测、不猜。
    const meta = readHostMeta(this.hostMetaPath);
    const versions = this.versionsOverride ?? meta?.versions ?? {};
    const body: Record<string, unknown> = { token: this.token };
    if (Object.keys(versions).length > 0) body.versions = versions;
    const deviceKind = meta?.deviceKind;
    if (deviceKind !== undefined) body.deviceKind = deviceKind;
    const res = await hubRequest(this.hubUrl, "/api/hosts/self/meta", {
      method: "POST",
      insecure: this.insecure,
      body,
    }).catch(() => null);
    if (res === null) return;
    if (res.status === 404 || res.status === 401 || res.status === 400) {
      this.metaDisabled = true;
      console.warn(`rdsh: host meta report disabled (HTTP ${res.status})`);
    }
  }

  /** 更新上报目标（插件重连/换 hub 时调用）。换到不同 hub 时清零 meter，避免把旧 hub 的累计误报到新 hub。 */
  setTarget(hubUrl: string, token: string, insecure: boolean): void {
    const hubChanged = hubUrl !== this.hubUrl;
    this.hubUrl = hubUrl;
    this.token = token;
    this.insecure = insecure;
    // 换 hub：旧 hub 的累计再报给新 hub = 跨 hub 错账，清零（丢弃最后一小段直连字节，远好过错账）。
    // 同 hub 重连不重置（累计保留，测试已锁）。
    if (hubChanged) this.meter.reset();
  }

  /** 启动 60s 定时上报（幂等）。 */
  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      void this.flush();
      void this.reportMeta();
    }, 60_000);
    this.timer.unref();
    // 启动即报一次：覆盖「刚接入」「升级后重启」两个场景。
    void this.reportMeta(true);
  }

  /** 上报当前累计；跨日则先按旧日报、再清零并推进到新日。加并发互斥：定时与 stop()/finalize
   * 同时触发时只跑一轮在途 flush、收尾补刷（否则同一段累计被重复上报，且与 reset() 竞态丢账）。
   * 若在途链的超时比请求的长（如 60s 周期的 10s vs 收尾的 1.5s），先中止在途再以更短超时重跑。 */
  async flush(timeoutMs = 10_000): Promise<void> {
    if (this.flushing !== null) {
      // 并发（定时与 stop/finalize 撞车）：标记 pending 并等当前在途链收尾补刷完成。
      this.pendingFlush = true;
      if (timeoutMs < this.inFlightTimeoutMs) {
        // 更短超时需求：中止在途长请求，pendingFlush 循环下一轮改用更短超时（见 flushLoop）。
        this.inFlightAbort?.abort();
        this.inFlightTimeoutMs = timeoutMs;
      }
      return this.flushing;
    }
    this.inFlightTimeoutMs = timeoutMs;
    const run = this.flushLoop(timeoutMs);
    this.flushing = run;
    try {
      await run;
    } finally {
      this.flushing = null;
    }
  }

  private async flushLoop(timeoutMs: number): Promise<void> {
    do {
      this.pendingFlush = false;
      await this.flushOnce(timeoutMs);
      // 期间若有更短超时的 flush 请求（如收尾 1.5s），下一轮改用更短超时。
      if (this.inFlightTimeoutMs < timeoutMs) timeoutMs = this.inFlightTimeoutMs;
    } while (this.pendingFlush);
  }

  private async flushOnce(timeoutMs: number): Promise<void> {
    const today = localDate();
    const snap = this.meter.snapshot();
    const hasUsage =
      snap.relayBytesUp + snap.relayBytesDown + snap.directBytesUp + snap.directBytesDown + snap.relaySeconds + snap.sessions > 0;
    if (today !== this.meter.currentDay) {
      if (hasUsage) {
        this.inFlightAbort = new AbortController();
        try {
          await this.report(this.meter.currentDay, snap, timeoutMs).catch(() => undefined);
        } finally {
          this.inFlightAbort = null;
        }
      }
      this.meter.reset();
      return;
    }
    if (hasUsage) {
      this.inFlightAbort = new AbortController();
      try {
        await this.report(today, snap, timeoutMs).catch(() => undefined);
      } finally {
        this.inFlightAbort = null;
      }
    }
  }

  /** 停止：清定时器，再以 `timeoutMs` 做一次有界最终上报（`flush` 会在在途超时更长时先中止它）。 */
  async stop(timeoutMs = 10_000): Promise<void> {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.flush(timeoutMs).catch(() => undefined);
  }

  private async report(day: string, snap: UsageSnapshot, timeoutMs: number): Promise<void> {
    await hubRequest(this.hubUrl, "/api/host/usage/report", {
      method: "POST",
      insecure: this.insecure,
      signal: this.inFlightAbort?.signal,
      body: {
        token: this.token,
        date: day,
        instanceId: this.instanceId,
        relaySeconds: snap.relaySeconds,
        relayBytesUp: snap.relayBytesUp,
        relayBytesDown: snap.relayBytesDown,
        directBytesUp: snap.directBytesUp,
        directBytesDown: snap.directBytesDown,
        cloudAsrSeconds: 0,
        localAsrSeconds: 0,
        sessions: snap.sessions,
      },
    }, timeoutMs);
  }
}

/** 解析 host token（--token 注册 > 持久化复用）+ 自动检测证书；供 CLI 配置命令与 join() 复用。 */
export async function registerJoin(opts: JoinOptions): Promise<RegisterOutcome> {
  const insecure = opts.insecure === true || (await detectInsecure(opts.hubUrl));
  // 主机名缺省 = 机器 hostname（CLI / service install / 插件三条路径统一；--name 可覆盖）
  const name = opts.name !== undefined && opts.name.trim() !== "" ? opts.name.trim() : osHostname();
  let token: string;
  let hostId = "";
  let hostCookiePubKey = "";
  if (opts.token !== undefined) {
    // --token = join token（或旧 host token）→ register 端点换 host token
    const e2eeKeyPair = loadOrCreateE2eeKeyPair(opts.e2eeKeyDir);
    // device-id：hub 据此识别"同一台设备重绑"，复用旧的 host 记录。
    const deviceId = loadOrCreateDeviceId(opts.deviceIdDir);
    const r = await register(
      opts.hubUrl,
      opts.token,
      name,
      insecure,
      e2eeKeyPair.publicRaw.toString("base64url"),
      deviceId,
    );
    token = r.hostToken;
    hostId = r.hostId;
    hostCookiePubKey = r.hostCookiePubKey;
    persistToken(opts.hubUrl, token);
    persistJoinMeta(opts.hubUrl, { hostId, hostCookiePubKey });
  } else {
    if (opts.reset === true) clearPersistedToken(opts.hubUrl);
    const persisted = readPersistedToken(opts.hubUrl);
    if (persisted !== null) {
      token = persisted;
      const meta = readJoinMeta(opts.hubUrl);
      hostId = meta?.hostId ?? "";
      hostCookiePubKey = meta?.hostCookiePubKey ?? "";
      console.log("rdsh join: reusing persisted host token");
    } else {
      throw new Error("未接入：无持久化 session 且未提供 --token；先 `rdsh join <hub>` 生成/粘贴 join token");
    }
  }
  return { token, insecure, name, hostId, hostCookiePubKey };
}

/** 调 register 端点：join token → host token（对旧 host token 幂等返回同一 token）。 */
async function register(
  hubUrl: string,
  joinToken: string,
  name: string | undefined,
  insecure: boolean,
  e2eePublicKey?: string,
  deviceId?: string,
): Promise<{ hostId: string; hostToken: string; hostCookiePubKey: string }> {
  const body: Record<string, unknown> = { token: joinToken, name };
  if (e2eePublicKey !== undefined) body.e2eePublicKey = e2eePublicKey;
  // device-id 只做身份匹配（hub 不对外返回）；老 hub 忽略未知字段，故后端升级可独立进行。
  if (deviceId !== undefined) body.deviceId = deviceId;
  const res = await hubRequest(hubUrl, "/api/hosts/register", { method: "POST", insecure, body });
  if (!res.ok) {
    const msg = (res.body as { error?: { message?: string } }).error?.message ?? `HTTP ${res.status}`;
    throw new Error(`hub rejected register: ${msg}`);
  }
  const b = res.body as { hostId?: string; hostToken?: string; hostCookiePubKey?: string };
  if (typeof b.hostId !== "string" || typeof b.hostToken !== "string") {
    throw new Error("hub register returned malformed response");
  }
  return { hostId: b.hostId, hostToken: b.hostToken, hostCookiePubKey: typeof b.hostCookiePubKey === "string" ? b.hostCookiePubKey : "" };
}

/**
 * 启动 join 隧道（no-spawn）：转发到外部 `opts.target`，不 spawn dsh、不 process.exit。
 * 获取 pid 锁（opts.role）；返回 `JoinHandle`，`stop()` 干净停止（关 WS/清 heartbeat/释放锁）。
 */
/**
 * 上游失败分类。
 *
 * 旧实现把所有 `up.on("error")` 都报成 `UPSTREAM_UNREACHABLE: dsh not reachable`，
 * 于是"dsh 已接受连接、但在读请求体阶段就断开（常见于 401/413）"被伪装成部署故障，
 * 掩盖真实原因（2026-09-14 实测：上传大文件得到 502 "dsh not reachable"，与事实不符）。
 */
export function classifyUpstreamFailure(
  code: string | undefined,
  responded: boolean,
  message?: string,
): { kind: "error" | "close"; code: string; message: string } {
  const reason = code !== undefined && code !== "" ? code : (message ?? "unknown");
  if (responded) {
    // 客户端已拿到状态头/部分 body：此时只能发 CLOSE 表示"响应体被截断"
    return { kind: "close", code: "UPSTREAM_ABORTED", message: `upstream aborted mid-response (${reason})` };
  }
  const unreachable =
    code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EHOSTUNREACH" || code === "ENETUNREACH";
  if (unreachable) {
    return { kind: "error", code: "UPSTREAM_UNREACHABLE", message: `dsh not reachable (${reason})` };
  }
  return { kind: "error", code: "UPSTREAM_ABORTED", message: `upstream closed before responding (${reason})` };
}

/** JS 响应判定（content-type 含 javascript）。 */
export function isJsContentType(headers: IncomingHttpHeaders): boolean {
  const ct = headers["content-type"];
  const s = Array.isArray(ct) ? ct.join(";") : (ct ?? "");
  return /javascript/i.test(s);
}

/** HTML 响应判定（content-type 含 text/html）。 */
export function isHtmlContentType(headers: IncomingHttpHeaders): boolean {
  const ct = headers["content-type"];
  const s = Array.isArray(ct) ? ct.join(";") : (ct ?? "");
  return /text\/html/i.test(s);
}

/**
 * 最小 patch：把 DSH 客户端 bundle 里的前端 isLoopback 判定替换为 true
 * （持久设置/API key 输入只对 loopback 开放；E2EE 流上信任基础等同 loopback）。
 * fail-open：未命中目标串 → 返回 null，调用方原样透传（DSH 升级不炸）。
 */
export function patchLoopbackJs(body: Buffer): Buffer | null {
  const src = body.toString("utf8");
  const target = "isLoopbackHostname(pageLocation.hostname)";
  if (!src.includes(target)) return null;
  return Buffer.from(src.split(target).join("true"), "utf8");
}

/** gate challenge 错误态（语言中立 key，gateChallengeHtml 内本地化）。 */
type GateError = "wrong" | "locked" | null;

/** 从转发头里取 Accept-Language（数组取首个，缺失 undefined）。 */
function headerAcceptLanguage(headers: Record<string, string | string[]>): string | undefined {
  const al = headers["accept-language"];
  return Array.isArray(al) ? al.join(",") : typeof al === "string" ? al : undefined;
}

/** HTML 转义（challenge 页内插 hostName/actionPath 防注入；actionPath 经 hub URL 解析已 percent-encoded，此处为纵深防御）。 */
function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** 访问口令 challenge 页（内联，零外部依赖；经隧道在 hub 域名下展示；Accept-Language 含 zh → 中文，否则英文兜底）。 */
function gateChallengeHtml(hostName: string, actionPath: string, error: GateError, acceptLanguage?: string): string {
  const safeHost = escapeHtml(hostName);
  const safePath = escapeHtml(actionPath);
  const zh = typeof acceptLanguage === "string" && /zh/i.test(acceptLanguage);
  const t = zh
    ? { title: "访问密码", heading: `主机「${safeHost}」受访问密码保护`, note: "此密码由主机所有者设置，hub 无法绕过。", placeholder: "请输入访问密码", submit: "进入", wrong: "访问密码错误", locked: "尝试次数过多，请稍后再试" }
    : { title: "Access code", heading: `Host "${safeHost}" is protected by an access code`, note: "This code is set by the host owner; the hub cannot bypass it.", placeholder: "Enter access code", submit: "Enter", wrong: "Incorrect access code", locked: "Too many attempts — please try again later" };
  const errHtml = error === null ? "" : `<p style="color:#dc2626;font-size:13px;margin:10px 0 0">${error === "wrong" ? t.wrong : t.locked}</p>`;
  return (
    `<!doctype html><html lang="${zh ? "zh-CN" : "en"}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>${t.title}</title>` +
    `<body style="font-family:system-ui,sans-serif;background:#f6f7f9;margin:0">` +
    `<div style="max-width:360px;margin:64px auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:24px">` +
    `<h1 style="font-size:18px;margin:0 0 8px">${t.heading}</h1>` +
    `<p style="font-size:13px;color:#6b7280;margin:0 0 16px">${t.note}</p>` +
    `<form method="POST" action="${safePath}">` +
    `<input name="gate_code" type="password" autocomplete="off" autofocus placeholder="${t.placeholder}" style="width:100%;box-sizing:border-box;height:38px;border:1px solid #d1d5db;border-radius:8px;padding:0 12px;font-size:14px">` +
    `<button type="submit" style="width:100%;margin-top:12px;height:38px;border:none;border-radius:8px;background:#2563eb;color:#fff;font-size:14px;cursor:pointer">${t.submit}</button>` +
    `</form>${errHtml}</div></body></html>`
  );
}

/** http 响应体的分片发送上限：单帧超过隧道 16 MiB 会让 `encodeFrame` 抛 `ProtocolError`，
 *  抛点在响应回调里未捕获 ⇒ 打死 host（gateway）进程（P1，2026-09-14 复审发现）。1 MiB 远低于上限，
 *  且给 E2EE 方向（密文 = 内层帧 + 28 B nonce/tag）也留足余量。 */
const DATA_FRAME_CHUNK = 1 << 20;

/**
 * E2EE 包装的固定开销：内层帧 15 B 头（MAGIC4+ver1+flags1+type1+streamId4+len4）+ AEAD
 * nonce 12 B + GCM tag 16 B = **43 B**。WS 消息判界必须预留它，否则"明文 ≤16 MiB"的 WS 消息
 * 经 E2EE 加密后刚好超出隧道上限，`encodeFrame` 在加密发送器里抛 `ProtocolError` 打死 host
 *（2026-09-14 第三审发现的 28 B 窗口，加上内层帧头实为 43 B）。
 */
export const E2EE_FRAME_OVERHEAD = 15 + 12 + 16;

/** 按 DATA_FRAME_CHUNK 分片发送响应体（多 DATA 帧在 hub/浏览器侧天然拼回同一个 body）。 */
function sendChunkedBody(send: (frame: Buffer) => void, streamId: number, body: Buffer): void {
  if (body.length === 0) return;
  for (let off = 0; off < body.length; off += DATA_FRAME_CHUNK) {
    send(encodeFrame(FRAME_TYPE.DATA, streamId, body.subarray(off, Math.min(off + DATA_FRAME_CHUNK, body.length))));
  }
}

/**
 * WS 消息转发：**一条消息 = 一帧，不能分片**（分片会破坏 host 侧的消息边界）。
 * 超限（>16 MiB − E2EE_FRAME_OVERHEAD）时发 CLOSE(1009) 给客户端并返回 false，由调用方关掉上游
 * —— 绝不让 `encodeFrame` 的 `ProtocolError` 逃逸到 ws 回调打死 host 进程。
 */
function sendWsData(send: (frame: Buffer) => void, streamId: number, buf: Buffer): boolean {
  if (buf.length > MAX_PAYLOAD_LENGTH - E2EE_FRAME_OVERHEAD) {
    send(encodeFrame(FRAME_TYPE.CLOSE, streamId, jsonPayload({ code: 1009, message: "upstream ws message too large" })));
    return false;
  }
  send(encodeFrame(FRAME_TYPE.DATA, streamId, buf));
  return true;
}

/** 发送合成的 HTTP 响应帧（gateway 不触达 dsh）。headers 统一 string[]（对齐 Go relay 的 map[string][]string wire 契约）。 */
function sendSyntheticHttp(send: (frame: Buffer) => void, streamId: number, status: number, headers: Record<string, string[]>, body: Buffer): void {
  send(encodeFrame(FRAME_TYPE.OPEN, streamId, jsonPayload({ kind: "http", status, reason: undefined, headers })));
  sendChunkedBody(send, streamId, body);
  send(encodeFrame(FRAME_TYPE.CLOSE, streamId, jsonPayload({ code: 0 })));
}

export function startJoin(opts: StartJoinOptions): JoinHandle {
  const hubWsBase = opts.hubUrl.replace(/^https/, "wss").replace(/^http/, "ws");
  // The plugin path (dsh-whale-link) passes hubUrl/token but not hostId;
  // registerJoin persists hostId in join meta. Feature 75's App fast path
  // needs the local hostId for AAD/validation, so fill it from persisted meta
  // when missing. hostCookiePubKey is still caller-provided only; this does
  // not change the plugin's existing REDIRECT verification behavior.
  const joinMeta = opts.hostId ? null : readJoinMeta(opts.hubUrl);
  const hostId = opts.hostId || joinMeta?.hostId || "";
  const hostCookiePubKey = opts.hostCookiePubKey ?? "";
  const hooks = opts.hooks ?? {};
  // 宿主代持的 dsh 会话 cookie（0.1.2+）；null = 无认证（0.1.1）或换发失败
  const dshAuthCookie = opts.dshAuthCookieHeader ?? null;
  // DSH UI 兼容开关：缺省 true（跟随 E2EE）；可变引用 → 运行中可切换（插件面板即时生效）
  const uiCompat = { trustE2EEAsLoopback: opts.dshUiCompat?.trustE2EEAsLoopback !== false };
  // 访问口令（feature 15）：可变引用 → setAccessCode 运行中切换；null = gate off
  const gate = { accessCode: opts.gateway?.accessCode ?? null };
  /**
   * raw 门禁：页面是否已授权。**实例级共享**（原为 per-raw-stream）。
   *
   * authorize 证明的是"**页面**知道口令"，不是"某条 raw 流知道"——而页面注入脚本每页只跑一次
   * （`direct.ts` 的 `__rdshDirectBootstrapped` 守卫）。原先声明在 `makeInnerDispatcher()` 内，
   * 该方法**每条 raw 流都会调用一次**（`startRawStream`），于是新建流标志被重置为 false、
   * 页面又不会重新 authorize ⇒ 该流上所有请求被 CLOSE 403 `raw stream not authorized`。
   *
   * 放在 `startJoin` 作用域 = **每个网关进程一份**：同一进程内共享（**含隧道重连**——`connect()`
   * 嵌在 `startJoin` 内、重连不重建该作用域），跨进程仍隔离。
   * 2026-10-04 修复，详见 the internal fix record。
   */
  let rawAuthorized = false;
  // raw 门禁 + 候选（24-direct-first）：提供 direct 回调即启用候选端点；raw 门禁（authorize）仅设口令时生效
  const rawGate =
    opts.direct !== undefined
      ? { candidates: opts.direct.candidates, mintTicket: opts.direct.mintTicket }
      : undefined;
  const hostName = opts.name ?? "本主机";
  const gateFailures = { count: 0, lockedUntil: 0 };
  // Feature 75: a sealed request is one-shot. Reject replays of the same
  // (ephPub, seed) within a short window so a data-plane observer cannot mint
  // duplicate one-time tickets by re-submitting a captured request. The App
  // never retries the same envelope (fresh ephemeral key + seed per fetch).
  const directCandidatesSeen = new Map<string, number>();
  const DIRECT_CANDIDATES_REPLAY_WINDOW_MS = 60_000;
  const DIRECT_CANDIDATES_REPLAY_MAX = 1024;
  const log = (level: "info" | "warn" | "error", message: string): void => {
    hooks.onLog?.(level, message);
  };
  const setState = (state: JoinState, detail?: { message?: string; delayMs?: number }): void => {
    hooks.onState?.(state, detail);
  };

  /**
   * 用量上报器（CLI 与插件共用）—— 见 `UsageReporter`。
   *
   * 谁「拥有」报告器的定时/最终上报，取决于是否由调用方传入：
   * - 未传入（CLI）：`startJoin` 自己建一个、自己 `start()`/`stop()`；
   * - 传入（插件）：插件进程级建一个，`startJoin` 只用它的 meter，**不**替它 start/stop
   *   （插件的直连口比隧道活得久，报告器必须独立于隧道继续跑，才能覆盖「隧道断开、
   *   直连仍服务」这段）。
   */
  const ownsReporter = opts.reporter === undefined;
  const reporter = opts.reporter ?? new UsageReporter({
    hubUrl: opts.hubUrl,
    token: opts.token,
    insecure: opts.insecure,
    role: opts.role,
  });
  const meter = reporter.meter;
  if (ownsReporter) reporter.start();

  const lock = acquireJoinLock(opts.role, opts.lockPath);
  if (!lock.ok) {
    // 「同机单隧道」铁律：任何活锁都拒绝（含本进程自己的 pid —— 那是热重载时的同进程重复获取）
    throw new Error(
      "contended" in lock
        ? "join lock is contended by another instance; retry"
        : lock.heldBy.pid === process.pid
          ? "another tunnel is already running in this process"
          : `join lock held by ${lock.heldBy.role} (pid ${lock.heldBy.pid}); stop it first`,
    );
  }

  /**
   * 终态/失败收尾（token 被拒 / supersede / 构造期抛错）：
   * - 自己建的报告器 → 停掉（清定时器 + 最终上报）；
   * - 外部传入的报告器 → 只做一次最终上报，**不动**调用方的定时器（直连口还在服务）。
   */
  const finalizeUsage = (): void => {
    if (ownsReporter) void reporter.stop();
    else void reporter.flush();
  };

  /**
   * 构造期同步抛错必须把锁还回去（否则本进程再也起不来隧道，还谎报「本进程已有隧道」）。
   * 现实抛点：E2EE 密钥生成/序列化（`loadOrCreateE2eeKeyPair`）与 `connect()` 里的
   * `new WebSocket(非法 URL)`、以及 embedder 的 onState 钩子。
   */
  const releaseLockAndRethrow = (err: unknown): never => {
    if (ownsReporter) void reporter.stop();
    releaseJoinLock(opts.lockPath);
    throw err;
  };

  const parser = new FrameParser();

  let shuttingDown = false;
  let reconnectDelay = RECONNECT_BASE_MS;
  /** 已武装的退避重连定时器：`stop()` 须取消它，否则 ref'd timer 会把进程再拉最多 60s。 */
  let reconnectTimer: NodeJS.Timeout | undefined;
  let heartbeat: NodeJS.Timeout | undefined;
  /** 发出 PING 后的存活死线：期间收到**任何**入站帧即撤销（PROTOCOL.md 心跳与重连）。 */
  let livenessDeadline: NodeJS.Timeout | undefined;
  let currentClient: WebSocket | undefined;
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  const pongTimeoutMs = opts.pongTimeoutMs ?? PONG_TIMEOUT_MS;
  /** 日志用人类可读单位：生产 30000ms → "30s"；测试注入的毫秒值原样显示。 */
  const heartbeatLabel = heartbeatMs % 1000 === 0 ? `${heartbeatMs / 1000}s` : `${heartbeatMs}ms`;

  /** 发送一个隧道帧（走当前隧道 WS；flags 由调用方在 encodeFrame 时给定）。 */
  function sendTunnelFrame(frame: Buffer): void {
    if (currentClient !== undefined && currentClient.readyState === currentClient.OPEN) {
      currentClient.send(frame);
    }
  }

  // Host E2EE static key pair (persisted in ~/.rdsh/e2ee-key.json; its
  // fingerprint is registered on join). Load before the inner dispatcher:
  // feature 75's App fast path (plain dispatcher) needs it too.
  let hostE2eeKeypair: KeyPair;
  try {
    hostE2eeKeypair = loadOrCreateE2eeKeyPair(opts.e2eeKeyDir);
  } catch (err) {
    releaseLockAndRethrow(err);
  }

  /** 内层帧分发器（plain 与 raw 共用）：OPEN http/ws + DATA → DSH 转发，响应帧经 `send` 回传。 */
  function makeInnerDispatcher(
    send: (frame: Buffer) => void,
    dio?: {
      jsPatch?: () => boolean;
      gate?: boolean;
      htmlInject?: string | (() => string);
      /** raw 门禁（仅 raw inner dispatcher 传入；定义即启用 raw 门禁） */
      rawGate?: { candidates: () => { host: string; port: number }[]; mintTicket: () => string };
      /**
       * 直连候选 + 一次性票回调（24-direct-first）。**两条路径都要传**：
       * raw 在 raw 门禁之后、plain 在访问口令 gate 之后，由下方统一端点提供。
       * 缺省则不提供该端点（未配置 direct 时）。
       */
      directCandidates?: { candidates: () => { host: string; port: number }[]; mintTicket: () => string };
    },
  ) {
    const httpStreams = new Map<number, { up: ReturnType<typeof httpRequest> }>();
    const wsStreams = new Map<number, { upstream: WebSocket; queue: Buffer[] }>();
    // gate 未过、等待 code 提交的 http 流（OPEN 后缓冲 DATA，CLOSE 时校验）
    const gatedHttp = new Map<number, { method: string; path: string; body: Buffer[]; size: number; acceptLanguage?: string }>();
    // Feature 75: POST body buffer for the App fast-path endpoint (plain-only;
    // handled before the access-code gate).
    const directCandidatesHttp = new Map<number, { body: Buffer[]; size: number }>();
    /** 已报告过"loopback 补丁未命中"的路径（每个路径只报一次，避免日志刷屏）。 */
    const patchMissReported = new Set<string>();
    /** 已报告过"loopback 补丁命中"的路径（与 miss 对称：只看得到 miss 会让人误判"补丁从未生效"）。 */
    const patchHitReported = new Set<string>();
    /**
     * 已确认**不含**补丁目标串的 URL（键为完整 path，含 query）——命中过一次 miss 后直接走流式，
     * 不再每次页面加载都缓冲 + 解压 + 全量扫描（DSH 前端壳资源 2 个就 ~1.3 MB）。
     * 键含 query 且不截断：combo 路由用 query 选内容，资源 URL 由内容决定（rev/hash），内容一变 URL 就变。
     */
    const patchSkipped = new Set<string>();
    /** rdsh WebView API 是否已注入过（每个进程只打一次日志，避免页面加载刷屏）。 */
    let adapterInjectionLogged = false;

    /** 从转发头里取 rdsh_gate cookie（hub D12 白名单透传）。 */
    function gateCookie(headers: Record<string, string | string[]>): string | null {
      const ck = headers["cookie"];
      const s = Array.isArray(ck) ? ck.join(";") : typeof ck === "string" ? ck : "";
      for (const part of s.split(";")) {
        const idx = part.indexOf("=");
        if (idx <= 0) continue;
        if (part.slice(0, idx).trim() === GATE_COOKIE) return part.slice(idx + 1).trim();
      }
      return null;
    }

    /** gate 开启时的失败计数：全局封顶，达限短时锁定（隧道流量无真实客户端 IP）。 */
    function gateBlocked(): boolean {
      if (gateFailures.lockedUntil > Date.now()) return true;
      if (gateFailures.lockedUntil !== 0) gateFailures.lockedUntil = 0;
      return false;
    }

    /** 发送 challenge 页（或带错误）响应。 */
    function sendChallenge(streamId: number, path: string, error: GateError, acceptLanguage?: string): void {
      const html = gateChallengeHtml(hostName, path, error, acceptLanguage);
      sendSyntheticHttp(send, streamId, 200, { "content-type": ["text/html; charset=utf-8"] }, Buffer.from(html));
    }

    /** 校验 code 提交（POST gate_code）→ 303 回跳 + 发 cookie，或回 challenge 错误。 */
    function handleGateSubmit(streamId: number, state: { method: string; path: string; body: Buffer[]; acceptLanguage?: string }): void {
      const code = gate.accessCode;
      if (code === null) {
        sendSyntheticHttp(send, streamId, 303, { location: [state.path] }, Buffer.alloc(0));
        return;
      }
      if (gateBlocked()) {
        sendChallenge(streamId, state.path, "locked", state.acceptLanguage);
        return;
      }
      const raw = Buffer.concat(state.body).toString("utf8");
      let input: string | null = null;
      try {
        const params = new URLSearchParams(raw);
        input = params.get("gate_code");
      } catch {
        input = null;
      }
      if (input !== null && verifyGateCode(input, code)) {
        gateFailures.count = 0;
        const { value } = signGateCookie(code);
        sendSyntheticHttp(send, streamId, 303, { location: [state.path], "set-cookie": [`${GATE_COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7 * 24 * 3600}`] }, Buffer.alloc(0));
      } else {
        gateFailures.count += 1;
        if (gateFailures.count >= 10) gateFailures.lockedUntil = Date.now() + 60_000;
        sendChallenge(streamId, state.path, "wrong", state.acceptLanguage);
      }
    }

    /** Send a synthetic JSON response. */
    function sendJson(streamId: number, status: number, payload: unknown): void {
      sendSyntheticHttp(send, streamId, status, { "content-type": ["application/json"] }, Buffer.from(JSON.stringify(payload)));
    }

    /**
     * Feature 75: handle an App fast-path candidates request.
     *
     * Authorization: the data-plane edge has already validated membership via
     * the host cookie (same as the page path); the gateway does not validate
     * the host cookie independently (relay strips it), and only enforces the
     * host access-code gate. A gate-on host never mints a ticket.
     */
    function handleDirectCandidatesSubmit(streamId: number, state: { body: Buffer[]; size: number }): void {
      if (gate.accessCode !== null) {
        sendJson(streamId, 403, { error: { code: "GATE_REQUIRED", message: "host access code required" } });
        return;
      }
      if (dio?.directCandidates === undefined) {
        sendJson(streamId, 501, { error: { code: "UNSUPPORTED", message: "direct candidates not configured" } });
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(Buffer.concat(state.body).toString("utf8"));
      } catch {
        sendJson(streamId, 400, { error: { code: "BAD_REQUEST", message: "invalid JSON" } });
        return;
      }
      let ctx: ReturnType<typeof openDirectCandidatesRequest>;
      try {
        ctx = openDirectCandidatesRequest(hostE2eeKeypair, hostId, raw);
      } catch (err) {
        if (err instanceof DirectCandidatesError) {
          sendJson(streamId, err.code === "UNSUPPORTED" ? 501 : 400, {
            error: { code: err.code, message: err.message },
          });
        } else {
          sendJson(streamId, 400, { error: { code: "BAD_REQUEST", message: "invalid request" } });
        }
        return;
      }
      const replayKey = `${ctx.ephPub}|${ctx.seed}`;
      const now = Date.now();
      const prev = directCandidatesSeen.get(replayKey);
      if (prev !== undefined && now - prev < DIRECT_CANDIDATES_REPLAY_WINDOW_MS) {
        sendJson(streamId, 409, { error: { code: "REPLAY", message: "duplicate request" } });
        return;
      }
      if (directCandidatesSeen.size >= DIRECT_CANDIDATES_REPLAY_MAX) {
        for (const [key, ts] of directCandidatesSeen) {
          if (now - ts >= DIRECT_CANDIDATES_REPLAY_WINDOW_MS) directCandidatesSeen.delete(key);
        }
      }
      directCandidatesSeen.set(replayKey, now);
      const candidates = dio.directCandidates.candidates();
      if (candidates.length === 0) {
        sendJson(streamId, 503, { error: { code: "DIRECT_UNAVAILABLE", message: "no direct candidates" } });
        return;
      }
      const ticket = dio.directCandidates.mintTicket();
      const response = sealDirectCandidatesResponse(ctx, { candidates, ticket });
      sendJson(streamId, 200, response);
    }

    /**
     * CLOSE 帧是否表示「中止」而非「请求体已发完」。
     * 协议（hub/src/tunnel.ts）：endRequest → CLOSE {code:0}（半关，响应还在来）；
     * abortStream → CLOSE {code:1}（客户端中断）；ERROR 恒为中止。
     * code 解析失败时保守走 false（= 半关，与旧行为一致）。
     */
    function isAbortClose(frame: Frame): boolean {
      if (frame.type === FRAME_TYPE.ERROR) return true;
      try {
        const code = parseJsonPayload(frame).code;
        return typeof code === "number" && code !== 0;
      } catch {
        return false;
      }
    }

    function closeStream(streamId: number, abort: boolean): void {
      const ws = wsStreams.get(streamId);
      if (ws !== undefined) {
        wsStreams.delete(streamId);
        try {
          ws.upstream.terminate();
        } catch {
          /* 已关闭 */
        }
        return;
      }
      const http = httpStreams.get(streamId);
      if (http !== undefined) {
        if (abort) {
          // 客户端中断 → 立即释放上游 socket，并删 map（流生命周期结束）。
          httpStreams.delete(streamId);
          http.up.destroy();
        } else {
          // 半关（CLOSE 0 = 请求体发完）→ 只 end()，不删 map：响应还在来，
          // 之后由 upRes end/error、abort(CLOSE 1)、up error 之一清理。
          // （2026-10-07 泄漏根因：旧代码在半关时就 delete，导致 SSE 响应中
          //   abort 时取不到 up → destroy() 永不执行 → 上游 socket 遗留。）
          http.up.end();
        }
      }
    }

    function openWsStream(streamId: number, path: string, headers: Record<string, string | string[]>): void {
      const upstream = new WebSocket(`ws://${opts.target.host}:${opts.target.port}${path}`, {
        headers: rewriteHeadersForDsh(headers, opts.target, dshAuthCookie),
        // ws 库的 Origin 走独立 option，不从 headers 取；DSH WS 围栏要求 loopback Origin
        origin: `http://${opts.target.host}:${opts.target.port}`,
      });
      const queue: Buffer[] = [];
      wsStreams.set(streamId, { upstream, queue });

      upstream.on("open", () => {
        for (const q of queue) upstream.send(q, { binary: false });
        queue.length = 0;
      });
      upstream.on("message", (data) => {
        const buf = Array.isArray(data)
          ? Buffer.concat(data as Buffer[])
          : Buffer.isBuffer(data)
            ? (data as Buffer)
            : Buffer.from(data as ArrayBuffer);
        if (!sendWsData(send, streamId, buf)) {
          // 超限：已发 CLOSE(1009) 给客户端，这里关掉上游 dsh 连接，绝不让异常逃逸
          console.error(`[join] upstream ws message too large (${buf.length}B), closing stream ${streamId}`);
          try {
            upstream.close(1009, "message too big");
          } catch {
            /* 已关闭 */
          }
        }
      });
      const cleanup = (): void => {
        wsStreams.delete(streamId);
        send(encodeFrame(FRAME_TYPE.CLOSE, streamId, jsonPayload({ code: 0 })));
      };
      upstream.on("close", cleanup);
      upstream.on("error", cleanup);
    }

    function handleOpen(frame: Frame): void {
      let kind: string | undefined;
      let method = "GET";
      let path = "/";
      let headers: Record<string, string | string[]> = {};
      try {
        const p = parseJsonPayload(frame);
        kind = p.kind as string;
        if (typeof p.method === "string") method = p.method;
        if (typeof p.path === "string") path = p.path;
        if (typeof p.headers === "object" && p.headers !== null) headers = p.headers as Record<string, string | string[]>;
      } catch {
        send(encodeFrame(FRAME_TYPE.ERROR, frame.streamId, jsonPayload({ code: "BAD_OPEN", message: "malformed open" })));
        return;
      }

      // ---- Feature 75: App fast-path candidates (plain dispatcher only; handled before the access-code gate) ----
      // Must stay before the gate so a gate-on host returns a clear
      // GATE_REQUIRED and never mints a ticket.
      // The data-plane edge (Hub/relay node) already validated the host cookie;
      // the gateway cannot see it.
      if (
        dio?.gate === true &&
        kind === "http" &&
        method === "POST" &&
        path === "/__rdsh/direct-candidates/app"
      ) {
        directCandidatesHttp.set(frame.streamId, { body: [], size: 0 });
        return;
      }

      // ---- raw 门禁（仅 raw inner dispatcher：dio.rawGate 定义时）----
      if (dio?.rawGate !== undefined && gate.accessCode !== null && !rawAuthorized) {
        // 授权前只接受 authorize 请求，否则 fail-closed 关流（修 raw 绕过，R7）
        if (path.startsWith("/__rdsh/authorize")) {
          const token = new URL(path, "http://rdsh.local").searchParams.get("token") ?? "";
          if (token !== "" && verifyGateCookie(gate.accessCode, token)) {
            rawAuthorized = true;
            sendSyntheticHttp(send, frame.streamId, 204, {}, Buffer.alloc(0));
            return;
          }
        }
        send(encodeFrame(FRAME_TYPE.CLOSE, frame.streamId, jsonPayload({ code: 403, message: "raw stream not authorized" })));
        return;
      }

      // ---- 访问口令 gate（仅 plain dispatcher：dio.gate=true 且已设 accessCode）----
      if (dio?.gate === true && gate.accessCode !== null) {
        const code = gate.accessCode;
        const authed = verifyGateCookie(code, gateCookie(headers) ?? "");
        if (kind === "ws") {
          if (!authed) {
            send(encodeFrame(FRAME_TYPE.CLOSE, frame.streamId, jsonPayload({ code: 403, message: "access code required" })));
            return;
          }
          openWsStream(frame.streamId, path, headers);
          return;
        }
        if (!authed) {
          if (method === "POST") {
            // 可能是 code 提交：缓冲 body，CLOSE 时校验（见 handleFrame）
            gatedHttp.set(frame.streamId, { method, path, body: [], size: 0, acceptLanguage: headerAcceptLanguage(headers) });
            return;
          }
          sendChallenge(frame.streamId, path, null, headerAcceptLanguage(headers));
          return;
        }
      }

      // ---- 直连候选 + 一次性票（**raw 与 plain 两条路径都要提供**）----
      // 位置在**两道门禁之后**：raw 已过 rawGate，plain 已过访问口令（未过则上面已 return），
      // 因此既不会泄露内网候选地址、也不会在未授权时签发直连票（R3/R4/R7）。
      // 为什么 plain 也要提供：plain 页同样注入了直连 bootstrap（见 plainDispatcher 的 htmlInject），
      // 缺了这个端点，页面里的 fetch("/__rdsh/direct-candidates") 会被转发给 dsh web → 404，
      // 于是 window.__rdshDirectInfo 永不赋值 —— 即 2026-10-04 真机 "no __rdshDirectInfo" 的根因。
      if (
        dio?.directCandidates !== undefined &&
        (path === "/__rdsh/direct-candidates" || path.startsWith("/__rdsh/direct-candidates?"))
      ) {
        const body = Buffer.from(
          JSON.stringify({
            candidates: dio.directCandidates.candidates(),
            ticket: dio.directCandidates.mintTicket(),
          }),
        );
        sendSyntheticHttp(send, frame.streamId, 200, { "content-type": ["application/json"] }, body);
        return;
      }

      if (kind === "ws") {
        openWsStream(frame.streamId, path, headers);
        return;
      }
      if (kind !== "http") {
        send(encodeFrame(FRAME_TYPE.ERROR, frame.streamId, jsonPayload({ code: "BAD_OPEN", message: "unknown kind" })));
        return;
      }

      const streamId = frame.streamId;
      /** 响应头是否已发给客户端（决定失败时能回 ERROR 还是只能用 CLOSE 表示截断）。 */
      let responded = false;
      const up = httpRequest(
        {
          host: opts.target.host,
          port: opts.target.port,
          path,
          method,
          headers: rewriteHeadersForDsh(headers, opts.target, dshAuthCookie),
        },
        (upRes) => {
          responded = true;
          const status = upRes.statusCode ?? 502;
          const baseHeaders = normalizeRespHeaders(upRes.headers);
          // 已确认该 URL 不含目标串（DSH 前端壳资源就属此类）→ 直接流式，省掉白解压与全量扫描
          const wantsPatch =
            dio?.jsPatch?.() === true && isJsContentType(upRes.headers) && !patchSkipped.has(path);
          const wantsInject =
            dio?.htmlInject !== undefined && isHtmlContentType(upRes.headers) && upRes.headers["content-encoding"] === undefined;

          // HTML + 注入：缓冲后注入（htmlInject 会改 body 长度，须先处理再发 OPEN 并重算 content-length）
          if (wantsInject) {
            const htmlChunks: Buffer[] = [];
            upRes.on("data", (chunk: Buffer) => htmlChunks.push(chunk));
            upRes.on("end", () => {
              const inject = typeof dio!.htmlInject === "function" ? dio!.htmlInject() : dio!.htmlInject!;
              const html = injectHtmlScript(Buffer.concat(htmlChunks).toString("utf8"), inject);
              const outHeaders: Record<string, string[]> = {
                ...baseHeaders,
                "content-length": [String(Buffer.byteLength(html))],
              };
              delete outHeaders["transfer-encoding"];
              if (!adapterInjectionLogged) {
                adapterInjectionLogged = true;
                // 按**实际注入的内容**打日志：raw 路径只注入直连 bootstrap，不含 WebView API。
                // （旧文案一律说 "webview api injected"，在 raw 路径上是假的，曾误导排查。）
                console.log(
                  inject.includes("__rdshWebViewApi")
                    ? "[rdsh] html inject: webview api + direct bootstrap (plain path)"
                    : "[rdsh] html inject: direct bootstrap only (raw/E2EE path)",
                );
              }
              send(
                encodeFrame(
                  FRAME_TYPE.OPEN,
                  streamId,
                  jsonPayload({ kind: "http", status, reason: upRes.statusMessage, headers: outHeaders }),
                ),
              );
              sendChunkedBody(send, streamId, Buffer.from(html));
              send(encodeFrame(FRAME_TYPE.CLOSE, streamId, jsonPayload({ code: 0 })));
              httpStreams.delete(streamId);
            });
            upRes.on("error", () => {
              send(encodeFrame(FRAME_TYPE.CLOSE, streamId, jsonPayload({ code: 502, message: "upstream error" })));
              httpStreams.delete(streamId);
            });
            return;
          }

          // 非 JS / 未开补丁：保持原流式路径（OPEN 立即发，body 边到边发）
          if (!wantsPatch) {
            send(
              encodeFrame(
                FRAME_TYPE.OPEN,
                streamId,
                jsonPayload({ kind: "http", status, reason: upRes.statusMessage, headers: baseHeaders }),
              ),
            );
            upRes.on("data", (chunk: Buffer) => {
              sendChunkedBody(send, streamId, chunk);
            });
            upRes.on("end", () => {
              send(encodeFrame(FRAME_TYPE.CLOSE, streamId, jsonPayload({ code: 0 })));
              httpStreams.delete(streamId);
            });
            upRes.on("error", () => {
              send(encodeFrame(FRAME_TYPE.CLOSE, streamId, jsonPayload({ code: 502, message: "upstream error" })));
              httpStreams.delete(streamId);
            });
            return;
          }

          // JS + 补丁：**必须先缓冲/处理再发 OPEN** —— patch 与"按原编码重压"都会改变 body 长度，
          // 而 OPEN 帧里的 content-length 必须与实际字节一致（否则浏览器截断或一直等）。
          // dsh 会按 accept-encoding 压缩 JS（gzip 等），所以这里必须先解码再补丁、再按原编码重压。
          const chunks: Buffer[] = [];
          upRes.on("data", (chunk: Buffer) => chunks.push(chunk));
          upRes.on("end", () => {
            const raw = Buffer.concat(chunks);
            const encoding = firstEncoding(upRes.headers["content-encoding"]);
            const decoded = decodeBody(raw, encoding);
            let body: Buffer = raw;
            let outHeaders = baseHeaders;
            let hit = false;
            /** 解码成功、且明文里确实**没有**目标串 → 该 URL 可以永久短路（换编码回来也一样没有）。 */
            let targetAbsent = false;
            if (decoded !== null) {
              const patched = patchLoopbackJs(decoded);
              targetAbsent = patched === null;
              const recoded = patched === null ? null : encodeBody(patched, encoding);
              if (recoded !== null) {
                body = recoded;
                hit = true;
                outHeaders = { ...baseHeaders, "content-length": [String(body.length)] };
                delete outHeaders["transfer-encoding"];
                // 不能沿用上游的 `immutable` / 长 max-age：补丁改了 body 但 URL(rev) 由上游内容决定，
                // 浏览器会把"旧的未补丁 bundle"缓存很久 ⇒ 修复无法生效（2026-09-14 实测踩到）。
                outHeaders["cache-control"] = ["public, max-age=300"];
              }
            }
            // 命中与未命中都必须留痕（每个路径一次）：fail-open 是刻意设计，但"补丁是否生效"不能靠猜。
            // 两次误判都源于只看得到一半日志：2026-09-14 gzip 事故（只见 miss）、2026-09-17
            // 「补丁在 0.1.5-rc.2 上永不命中」（把前端壳资源的 miss 当成了判据所在的 bundle）。
            const logKey = (path.split("?")[0] ?? path).slice(0, 120);
            if (hit) {
              if (!patchHitReported.has(logKey) || process.env.RDSH_DEBUG_PATCH === "1") {
                patchHitReported.add(logKey);
                console.log(
                  `[patch] hit: ${logKey} (${raw.length}B → ${body.length}B, ${encoding === "" ? "identity" : encoding})`,
                );
              }
            } else {
              const firstMiss = !patchMissReported.has(logKey);
              patchMissReported.add(logKey);
              // 只有"解码后确实没有目标串"才永久短路；编码不支持（decoded === null）时并没看过明文，
              // 保持每次尝试（同一 URL 换个编码回来仍能被补丁）；重压失败同理不算。
              if (targetAbsent) patchSkipped.add(path);
              if (firstMiss) {
                console.log(
                  `[patch] miss: ${logKey} (${raw.length}B, content-encoding=${encoding === "" ? "identity" : encoding}) — fail-open${
                    targetAbsent ? "；此 URL 后续不再尝试补丁" : ""
                  }`,
                );
              }
            }
            send(
              encodeFrame(
                FRAME_TYPE.OPEN,
                streamId,
                jsonPayload({ kind: "http", status, reason: upRes.statusMessage, headers: outHeaders }),
              ),
            );
            sendChunkedBody(send, streamId, body);
            send(encodeFrame(FRAME_TYPE.CLOSE, streamId, jsonPayload({ code: 0 })));
            httpStreams.delete(streamId);
          });
          upRes.on("error", () => {
            send(encodeFrame(FRAME_TYPE.CLOSE, streamId, jsonPayload({ code: 502, message: "upstream error" })));
            httpStreams.delete(streamId);
          });
        },
      );
      up.on("error", (err: NodeJS.ErrnoException) => {
        const outcome = classifyUpstreamFailure(err.code, responded, err.message);
        const type = outcome.kind === "close" ? FRAME_TYPE.CLOSE : FRAME_TYPE.ERROR;
        send(encodeFrame(type, streamId, jsonPayload({ code: outcome.code, message: outcome.message })));
        httpStreams.delete(streamId);
      });
      httpStreams.set(streamId, { up });
    }

    function handleFrame(frame: Frame): void {
      switch (frame.type) {
        case FRAME_TYPE.OPEN: {
          handleOpen(frame);
          return;
        }
        case FRAME_TYPE.DATA: {
          const direct = directCandidatesHttp.get(frame.streamId);
          if (direct !== undefined) {
            direct.body.push(frame.payload);
            direct.size += frame.payload.length;
            if (direct.size > DIRECT_CANDIDATES_MAX_BODY) {
              directCandidatesHttp.delete(frame.streamId);
              // Return a real HTTP 413 (the generic CLOSE frame is not mapped
              // to an HTTP status by the Hub/relay when no response OPEN came).
              sendSyntheticHttp(
                send,
                frame.streamId,
                413,
                { "content-type": ["application/json"] },
                Buffer.from(JSON.stringify({ error: { code: "TOO_LARGE", message: "request body too large" } })),
              );
            }
            return;
          }
          const gated = gatedHttp.get(frame.streamId);
          if (gated !== undefined) {
            gated.body.push(frame.payload);
            gated.size += frame.payload.length;
            if (gated.size > 64 * 1024) {
              gatedHttp.delete(frame.streamId);
              send(encodeFrame(FRAME_TYPE.CLOSE, frame.streamId, jsonPayload({ code: 413, message: "body too large" })));
            }
            return;
          }
          const ws = wsStreams.get(frame.streamId);
          if (ws !== undefined) {
            if (ws.upstream.readyState === ws.upstream.OPEN) ws.upstream.send(frame.payload, { binary: false }); // DSH WS 为 text(JSON)
            else ws.queue.push(frame.payload);
            return;
          }
          const http = httpStreams.get(frame.streamId);
          if (http !== undefined) http.up.write(frame.payload);
          return;
        }
        case FRAME_TYPE.CLOSE:
        case FRAME_TYPE.ERROR: {
          const direct = directCandidatesHttp.get(frame.streamId);
          if (direct !== undefined) {
            directCandidatesHttp.delete(frame.streamId);
            if (frame.type === FRAME_TYPE.CLOSE && !isAbortClose(frame)) {
              handleDirectCandidatesSubmit(frame.streamId, direct);
            }
            return;
          }
          const gated = gatedHttp.get(frame.streamId);
          if (gated !== undefined) {
            gatedHttp.delete(frame.streamId);
            if (frame.type === FRAME_TYPE.CLOSE) handleGateSubmit(frame.streamId, gated);
            return;
          }
          closeStream(frame.streamId, isAbortClose(frame));
          return;
        }
        default:
          return;
      }
    }

    function cleanup(): void {
      for (const s of httpStreams.values()) {
        try {
          s.up.destroy();
        } catch {
          /* 已断 */
        }
      }
      httpStreams.clear();
      for (const s of wsStreams.values()) {
        try {
          s.upstream.terminate();
        } catch {
          /* 已断 */
        }
      }
      wsStreams.clear();
      gatedHttp.clear();
      directCandidatesHttp.clear();
    }

    return { handleFrame, cleanup };
  }

  const plainDispatcher = makeInnerDispatcher(sendTunnelFrame, {
    jsPatch: () => uiCompat.trustE2EEAsLoopback,
    gate: true,
    // plain 页也要能取直连候选：它同样注入了直连 bootstrap，端点由下方统一提供
    directCandidates: rawGate,
    htmlInject: () => {
      // 直连 bootstrap 始终注入（join 模式）；页面授权 token 仅设口令时生成（无口令则跳过 raw 授权、只取候选）
      return RDSH_WEBVIEW_API + pageAuthorizeScript(gate.accessCode);
    },
  });

  /** E2EE raw 流状态（Noise 响应方 + 内层分发）。 */
  interface RawStreamState {
    handshakeBuf: Buffer;
    keys: E2eeKeys | null;
    decryptor: Aead | null;
    encryptor: Aead | null;
    innerParser: FrameParser;
    inner: ReturnType<typeof makeInnerDispatcher>;
  }
  const rawStreams = new Map<number, RawStreamState>();

  function startRawStream(streamId: number): void {
    const inner = makeInnerDispatcher(
      (frame) => {
        const raw = rawStreams.get(streamId);
        if (raw?.encryptor === null || raw?.encryptor === undefined) return;
        try {
          const ct = raw.encryptor.encrypt(frame, Buffer.alloc(0));
          if (ct.length > MAX_PAYLOAD_LENGTH) {
            // 结构兜底：内层帧经 E2EE 包装（+43 B）后超限。绝不能让 encodeFrame 的 ProtocolError
            // 逃逸；给该内层流回一个 ERROR（小帧，加密后必然放得下），消费方据此干净报错。
            const innerId = frame.length >= 11 ? frame.readUInt32BE(7) : 0;
            const errCt = raw.encryptor.encrypt(
              encodeFrame(FRAME_TYPE.ERROR, innerId, jsonPayload({ code: "FRAME_TOO_LARGE", message: "e2ee frame too large" })),
              Buffer.alloc(0),
            );
            console.error(`[join] e2ee frame too large (${ct.length}B) for inner stream ${innerId}`);
            sendTunnelFrame(encodeFrame(FRAME_TYPE.DATA, streamId, errCt, FLAG_E2E));
            return;
          }
          sendTunnelFrame(encodeFrame(FRAME_TYPE.DATA, streamId, ct, FLAG_E2E));
        } catch (err) {
          // 最后一道：任何加密/封帧异常只记录，绝不重抛打死 host
          console.error(`[join] e2ee send failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
      {
        jsPatch: () => uiCompat.trustE2EEAsLoopback,
        rawGate,
        directCandidates: rawGate,
        // raw 门禁的解锁脚本：与 plain 同一来源（pageAuthorizeScript）。
        // raw 流不转发 cookie，这里是页面唯一的授权入口；缺了它 raw 门禁必然 fail-closed。
        htmlInject: () => pageAuthorizeScript(gate.accessCode),
      },
    );
    rawStreams.set(streamId, {
      handshakeBuf: Buffer.alloc(0),
      keys: null,
      decryptor: null,
      encryptor: null,
      innerParser: new FrameParser(),
      inner,
    });
  }

  function handleRawData(streamId: number, state: RawStreamState, chunk: Buffer): void {
    try {
      if (state.keys === null) {
        // Noise 握手：缓冲到 32B（发起方临时公钥）→ 派生密钥
        state.handshakeBuf = Buffer.concat([state.handshakeBuf, chunk]);
        if (state.handshakeBuf.length < 32) return;
        const ephPub = state.handshakeBuf.subarray(0, 32);
        state.handshakeBuf = state.handshakeBuf.subarray(32);
        state.keys = responderHandshake(hostE2eeKeypair, ephPub);
        state.decryptor = new Aead(state.keys.initiatorToResponder);
        state.encryptor = new Aead(state.keys.responderToInitiator);
        if (state.handshakeBuf.length === 0) return;
        chunk = state.handshakeBuf; // 剩余 = 首个密文分片
        state.handshakeBuf = Buffer.alloc(0);
      }
      const dec = state.decryptor!.decrypt(chunk, Buffer.alloc(0));
      for (const f of state.innerParser.push(dec)) state.inner.handleFrame(f);
    } catch {
      // 解密失败（篡改/错序）→ 结束该 raw 流
      rawStreams.delete(streamId);
      sendTunnelFrame(encodeFrame(FRAME_TYPE.CLOSE, streamId, jsonPayload({ code: 1, message: "e2ee decrypt failed" })));
    }
  }

  /** 隧道级帧分发：PING/PONG + OPEN（http/ws/raw）+ DATA/CLOSE/ERROR（plain 或 raw 路由）。 */
  function handleFrame(frame: Frame): void {
    switch (frame.type) {
      case FRAME_TYPE.PING: {
        sendTunnelFrame(encodeFrame(FRAME_TYPE.PONG, frame.streamId, frame.payload));
        return;
      }
      case FRAME_TYPE.PONG:
        return;
      case FRAME_TYPE.OPEN: {
        let kind: string | undefined;
        try {
          const p = parseJsonPayload(frame);
          kind = typeof p.kind === "string" ? p.kind : undefined;
        } catch {
          /* 交给 plain dispatcher 报 BAD_OPEN */
        }
        if (kind === "raw") {
          startRawStream(frame.streamId);
          return;
        }
        plainDispatcher.handleFrame(frame);
        return;
      }
      case FRAME_TYPE.DATA: {
        const raw = rawStreams.get(frame.streamId);
        if (raw !== undefined) {
          handleRawData(frame.streamId, raw, frame.payload);
          return;
        }
        plainDispatcher.handleFrame(frame);
        return;
      }
      case FRAME_TYPE.CLOSE:
      case FRAME_TYPE.ERROR: {
        if (rawStreams.has(frame.streamId)) {
          rawStreams.delete(frame.streamId);
          return;
        }
        plainDispatcher.handleFrame(frame);
        return;
      }
      case FRAME_TYPE.REDIRECT: {
        // P1.5：节点→gateway 迁移指令（账号服务签发，验签通过后重连新节点）
        try {
          const p = parseJsonPayload(frame);
          const nodeUrl = typeof p.nodeUrl === "string" ? p.nodeUrl : "";
          const expiresAt = typeof p.expiresAt === "number" ? p.expiresAt : 0;
          const sig = typeof p.sig === "string" ? p.sig : "";
          if (nodeUrl.startsWith("wss://") && expiresAt > Date.now() && sig !== "" && hostCookiePubKey !== "" && hostId !== "") {
            const payload = `${hostId}.${nodeUrl}.${expiresAt}`;
            const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(hostCookiePubKey, "hex")]);
            const pub = createPublicKey({ key: spki, format: "der", type: "spki" });
            if (edVerify(null, Buffer.from(payload), pub, Buffer.from(sig, "hex"))) {
              log("info", `migration: redirecting to ${nodeUrl}`);
              redirectTarget = nodeUrl;
              currentClient?.terminate();
            }
          }
        } catch {
          /* 忽略畸形 REDIRECT */
        }
        return;
      }
      default:
        // 帧分域（A1）：核心帧未知 = 协议错误（发 ERROR + 断开）；扩展帧（≥0x80）未知 = 忽略（向前兼容）
        if (isUnknownCoreType(frame.type)) {
          sendTunnelFrame(encodeFrame(FRAME_TYPE.ERROR, 0, jsonPayload({ code: "UNKNOWN_FRAME", message: `unknown core frame type 0x${frame.type.toString(16)}` })));
          if (currentClient !== undefined) {
            try {
              currentClient.terminate();
            } catch {
              /* 已关闭 */
            }
          }
        }
        return;
    }
  }

  /** 清空本地 http/ws/raw 流 + heartbeat（断线/停止时）。 */
  function cleanupStreams(): void {
    if (heartbeat !== undefined) {
      clearInterval(heartbeat);
      heartbeat = undefined;
    }
    if (livenessDeadline !== undefined) {
      clearTimeout(livenessDeadline);
      livenessDeadline = undefined;
    }
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    plainDispatcher.cleanup();
    for (const raw of rawStreams.values()) raw.inner.cleanup();
    rawStreams.clear();
  }

  /** 一次性重定向目标（R35/R35a）：连接时被账号服务 307 指定到某节点；连接成功后清空，
   *  之后断线重连仍回 hubWsBase（不持久化节点地址）。 */
  let redirectTarget: string | null = null;

  function connect(): void {
    if (shuttingDown) return;
    // 认证走 Authorization 头（不入 URL，避免 token 进日志）
    const url = redirectTarget !== null ? redirectTarget : `${hubWsBase}/tunnel`;
    redirectTarget = null; // 一次性消费：失败/断线重连都回 hubWsBase（自愈）
    // x-rdsh-relay-follow 声明本 gateway 能跟随节点分配的 307 重定向；hub 据此决定是否把隧道 307 到 relay 节点
    //（老 gateway 不带此头 → hub 直接兜底直连，避免老 gateway 拿到 307 连不上而循环重试）。
    const client = new WebSocket(url, { headers: { authorization: `Bearer ${opts.token}`, "x-rdsh-relay-follow": "1" }, rejectUnauthorized: !opts.insecure });
    currentClient = client;

    // 307 = 账号服务动态分配节点（R35）；401/403 = 拒绝。**只有 hub 显式声明
    // HOST_TOKEN_REVOKED 才是权威吊销**（永久停）；其余（ASSIGN_INVALID 分配层失败、
    // 或反代/WAF/旧版服务端的裸 401/403）一律按瞬时处理、退避重试，绝不永久停。
    // 监听此事件后 ws 不再自动 abort，需手动 terminate → 触发 close → 决定「重定向 / 拒绝 / 普通重连」。
    let rejectSource: "none" | "hub" | "transient" | "relay-disabled" = "none";
    client.on("unexpected-response", (_req, res) => {
      if (res.statusCode === 307) {
        const loc = res.headers.location;
        // 只接受 ws/wss 重定向目标（节点隧道地址）；其余一律视为不可信、按普通失败处理。
        if (typeof loc === "string" && (loc.startsWith("wss://") || loc.startsWith("ws://"))) {
          redirectTarget = loc;
        }
      } else if (res.statusCode === 401 || res.statusCode === 403) {
        const hdr = res.headers["x-rdsh-error"];
        const code = Array.isArray(hdr) ? hdr[0] : hdr;
        rejectSource = code === "HOST_TOKEN_REVOKED" ? "hub" : "transient";
      } else if (res.statusCode === 503) {
        // 71 B5：hub 多实例模式（relay.builtin=false）且无可分配中继节点。
        const hdr = res.headers["x-rdsh-error"];
        const code = Array.isArray(hdr) ? hdr[0] : hdr;
        if (code === "RELAY_BUILTIN_DISABLED") rejectSource = "relay-disabled";
      }
      try {
        client.terminate();
      } catch {
        /* 已关闭 */
      }
    });

    client.on("open", () => {
      reconnectDelay = RECONNECT_BASE_MS;
      meter.sessionStart();
      setState("connected");
      log("info", `tunnel established (heartbeat ${heartbeatLabel})`);
      if (heartbeat !== undefined) clearInterval(heartbeat);
      heartbeat = setInterval(() => {
        if (client.readyState === client.OPEN) {
          client.send(encodeFrame(FRAME_TYPE.PING, 0, jsonPayload({ ts: Date.now() })));
          // 发出 PING 后武装死线：pongTimeoutMs 内收到任何入站帧即撤销（下方 message 处理）。
          // 只在**没有未决死线**时武装——上一发 PING 未获回应时原死线继续计时，不重置。
          if (livenessDeadline === undefined) {
            livenessDeadline = setTimeout(() => {
              livenessDeadline = undefined;
              log("info", `heartbeat timeout — no frame from hub within ${pongTimeoutMs}ms; reconnecting`);
              try {
                client.terminate();
              } catch {
                /* 已关闭 */
              }
            }, pongTimeoutMs);
            livenessDeadline.unref?.();
          }
        }
      }, heartbeatMs);
    });

    client.on("message", (data, isBinary) => {
      if (!isBinary) return;
      // 任何入站帧都是存活证据 → 撤销死线（不限于 PONG）
      if (livenessDeadline !== undefined) {
        clearTimeout(livenessDeadline);
        livenessDeadline = undefined;
      }
      const chunk = Array.isArray(data)
        ? Buffer.concat(data as Buffer[])
        : Buffer.isBuffer(data)
          ? (data as Buffer)
          : Buffer.from(data as ArrayBuffer);
      let frames: Frame[];
      try {
        frames = parser.push(chunk);
      } catch {
        client.terminate();
        return;
      }
      for (const frame of frames) {
        // 单帧处理异常不能崩宿主进程：对端（含旧版客户端）可能发来不完整/不兼容的帧。
        try {
          handleFrame(frame);
        } catch (err) {
          log("error", `frame handling failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });

    client.on("close", () => {
      cleanupStreams();
      if (shuttingDown) return;
      if (rejectSource === "transient") {
        // 分配层失败（relay 验 assign 没过）或裸 401/403（反代/WAF/旧版服务端）——
        // 都不是「host token 被吊销」，绝不删凭据、绝不永久停。307 目标已消费 → 落普通重连（退避）。
        log("warn", "transient 401/403 rejected; retrying");
      } else if (rejectSource === "relay-disabled") {
        // 多实例模式 + 无可用中继节点：不是 host token 问题（不删凭据、不永久停），
        // 是拓扑/配置问题，运维修复后（启用在线中继 / 改回 relay.builtin=true）会自动恢复 → 退避重试 + 明确报错。
        const msg = "no relay node available; enable an online relay node, or set relay.builtin=true in hub.json";
        log("error", msg);
        setState("reconnecting", { message: msg });
      } else if (rejectSource === "hub") {
        // 权威拒绝（host token 被吊销/失效）：停止重试 + 明确上报。
        // 但**保留**本地 token —— 删除凭据是不可逆动作，只应发生在用户显式注销；
        // 保留它，重新入网/人工排查才有据可依。
        const msg = "host token rejected by hub (revoked or removed); re-join with a new join token";
        log("error", msg);
        setState("rejected", { message: msg });
        shuttingDown = true;
        finalizeUsage();
        releaseJoinLock(opts.lockPath);
        return;
      }
      // 重连前复查锁（T1b：强制解锁后「可见通道优先」）——锁已不在本进程（被 force-unlock 删掉
      // 或被他人接管）→ 本实例永久停止，不再重连反击，把优先权让给当前持锁的实例。
      const heldNow = readJoinLock(opts.lockPath);
      if (heldNow === null || heldNow.pid !== process.pid) {
        log("info", "tunnel superseded: join lock no longer held by this process; stopping");
        setState("superseded");
        shuttingDown = true;
        finalizeUsage();
        releaseJoinLock(opts.lockPath); // no-op（锁已不在己手），仅清 heldPaths 记账
        return;
      }
      meter.sessionEnd();
      const followingRedirect = redirectTarget !== null;
      const delay = followingRedirect ? 0 : reconnectDelay;
      setState("reconnecting", { delayMs: delay });
      log("info", followingRedirect ? "following node assignment..." : `tunnel lost — reconnecting in ${Math.round(reconnectDelay / 1000)}s...`);
      // 定时器里的异常不会被上层捕获 —— reconnectSoon 自己兜住并重排，一次重连失败不崩宿主进程。
      reconnectSoon(delay + (followingRedirect ? 0 : Math.random() * 500));
      if (!followingRedirect) reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
    });
    client.on("error", (err) => {
      // 记录真实根因（TLS/ECONNREFUSED/DNS 等）——否则持续连不上时完全不可见、无法诊断。
      log("warn", `tunnel socket error: ${err.message}`);
      try {
        client.terminate();
      } catch {
        /* 已关闭 */
      }
    });

    // 状态回调放在所有监听器挂好**之后**：embedder 的 onState 若抛错，异常会向上抛并被
    // releaseLockAndRethrow 处理；此时 socket 已有 error 监听，不会因后续连接失败变成未捕获 error 崩进程。
    setState("connecting", { message: `connecting to ${opts.hubUrl}` });
  }

  // 重连调度：connect() 同步抛错（如 307 给了畸形 wss:// URL → new WebSocket 抛）也不能
  // 杀死重连循环——否则锁占着、状态停在 reconnecting、需人工杀进程。退避重排。
  // 注：不在此处 setState —— 调用方（close handler）已 setState("reconnecting")。
  function reconnectSoon(delayMs: number): void {
    if (shuttingDown) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      try {
        connect();
      } catch (err) {
        log("error", `connect failed: ${err instanceof Error ? err.message : String(err)}`);
        reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
        reconnectSoon(reconnectDelay + Math.random() * 500);
      }
    }, delayMs);
  }

  try {
    connect();
  } catch (err) {
    releaseLockAndRethrow(err);
  }

  // 52：自动配置 DSH 的 rdsh-llm-router provider + key（缺省开启；失败降级，不阻断网关）。
  if (opts.llm?.provision !== false) {
    void provisionLlm({
      hubUrl: opts.hubUrl,
      token: opts.token,
      insecure: opts.insecure,
      target: opts.target,
      dshAuthCookie,
    }).catch((err) => log("warn", `llm provision error: ${err instanceof Error ? err.message : String(err)}`));
  }

  return {
    meter,
    setUiCompat(trustE2EEAsLoopback: boolean): void {
      uiCompat.trustE2EEAsLoopback = trustE2EEAsLoopback;
      console.log(`rdsh join: dshUiCompat.trustE2EEAsLoopback = ${trustE2EEAsLoopback}（运行中生效）`);
    },
    setAccessCode(code: string | null): void {
      gate.accessCode = code;
      gateFailures.count = 0;
      gateFailures.lockedUntil = 0;
      console.log(`rdsh join: accessCode = ${code === null ? "(off)" : "***"}（运行中生效）`);
    },
    async stop(stopOpts: { flushTimeoutMs?: number } = {}): Promise<void> {
      if (shuttingDown) {
        // 已提前停过（rejected / superseded）：只补一次最终上报（幂等）。
        await reporter.flush(stopOpts.flushTimeoutMs).catch(() => undefined);
        return;
      }
      shuttingDown = true;
      cleanupStreams();
      if (currentClient !== undefined) {
        try {
          currentClient.terminate();
        } catch {
          /* 已关闭 */
        }
      }
      releaseJoinLock(opts.lockPath);
      setState("stopped");
      if (ownsReporter) {
        // 自己建的报告器：清定时器 + 最终上报。
        await reporter.stop(stopOpts.flushTimeoutMs);
      } else {
        // 外部传入的报告器：只做最终上报，**不动**调用方的定时器（直连口还在服务）。
        await reporter.flush(stopOpts.flushTimeoutMs).catch(() => undefined);
      }
    },
  };
}

/** 启动状态（meta 上报的 `status`）：starting = 网关已起、dsh 未就绪；ready = 可服务。 */
type HostStatus = "starting" | "ready";

/** 上报启动状态（best effort；hub 无该端点/网络失败都忽略，不影响主流程）。 */
export async function reportHostStatus(hubUrl: string, token: string, insecure: boolean, status: HostStatus): Promise<void> {
  await hubRequest(hubUrl, "/api/hosts/self/meta", {
    method: "POST",
    insecure,
    body: { token, status },
  }).catch(() => null);
}

/** `rdsh serve`（join 模式）的 CLI 封装：spawn dsh + 信号退出 + startJoin(role:cli)。 */
export async function join(opts: JoinOptions): Promise<void> {
  const foundDsh = findDsh(opts.dshPath);
  if (foundDsh === null) {
    throw new Error("cannot find 'dsh' in PATH. Install DeepSeek Harness first, or pass --dsh <path>.");
  }

  // 先注册拿 host token：dsh 冷启动在盒子上要 ~30s，若等 spawn 完才上报，
  // APP 主机列表会在这段时间显示「离线」而不是「启动中」。
  const { token, insecure, name, hostId, hostCookiePubKey } = await registerJoin(opts);
  let lastStatus: HostStatus | null = null;
  const reportStatus = (status: HostStatus): void => {
    if (lastStatus === status) return;
    lastStatus = status;
    void reportHostStatus(opts.hubUrl, token, insecure, status);
  };
  await reportHostStatus(opts.hubUrl, token, insecure, "starting");
  lastStatus = "starting";

  // 版本窗口外 → warn（不硬拒）
  const dshVersion = await detectDshVersion(foundDsh);
  const versionWarn = dshVersionWarning(dshVersion);
  if (versionWarn !== null) console.warn(`\n⚠  ${versionWarn}\n`);

  const dsh = await spawnDsh(foundDsh);
  const target: ProxyTarget = { host: "127.0.0.1", port: dsh.port };

  // 0.1.2+：换发浏览器会话 cookie 并代持注入隧道→本地转发
  let dshAuthCookieHeader: string | null = null;
  if (dsh.authToken !== undefined) {
    dshAuthCookieHeader = await exchangeDshSessionCookie(dsh.port, dsh.authToken);
    if (dshAuthCookieHeader === null) {
      console.warn("rdsh join: dsh 0.1.2+ 会话 cookie 换发失败——远程访问将返回 401。");
    }
  }

  // 自检：目录选择器必须是浏览器内形态（否则远端浏览器只会看到弹在宿主屏幕上的原生对话框）
  if ((await checkRemotePickerGraph(dsh.port, dshAuthCookieHeader)) === false) {
    console.warn(`\n⚠  ${remotePickerWarning()}\n`);
  }

  console.log(`rdsh join: dsh web on 127.0.0.1:${dsh.port}`);
  console.log(`rdsh join: connecting to ${opts.hubUrl}...`);

  // 用量计量/上报已在 startJoin 内实现（CLI 与插件共用同一份）——
  // 这里只需从 handle.meter 取出，喂给下面自己启动的直连口。

  const accessCode = opts.gateway?.accessCode ?? null;
  // 直连密钥（per-host 随机，自动生成）+ 一次性直连票管理器（R4）：密钥独立于口令（方案 B）
  const directSecret = loadOrCreateDirectSecret();
  const ticketManager = createDirectTicketManager(directSecret);
  // 直连口句柄引用（candidates 回调在 startJoin 内被调用；直连口稍后才启动，故用可变引用）
  let directHandle: DirectHandle | undefined;

  const handle = startJoin({
    hubUrl: opts.hubUrl,
    token,
    insecure,
    hostId,
    hostCookiePubKey,
    target,
    role: "cli",
    dshUiCompat: opts.dshUiCompat,
    gateway: opts.gateway,
    llm: opts.llm,
    direct:
      opts.direct !== undefined
        ? { candidates: () => directHandle?.candidates() ?? [], mintTicket: () => ticketManager.mint() }
        : undefined,
    dshAuthCookieHeader,
    name,
    hooks: {
      onLog: (level, message) => {
        (level === "error" ? console.error : console.log)(`rdsh join: ${message}`);
      },
      onState: (state, detail) => {
        if (state === "connected") reportStatus("ready");
        else if (state === "connecting" || state === "reconnecting") reportStatus("starting");
        if (state === "rejected") {
          console.error(`rdsh join: ${detail?.message ?? "rejected"}`);
          // 权威拒绝 = 永久失败：非零退出交给 systemd/launchd 的 Restart=on-failure 重启。
          // 否则进程"活着但已死"（systemd 看 running 不重启）、主机永久离线无自愈。
          void shutdown("", 1);
        }
      },
    },
  });

  // 直连口（24-direct-first，方案 B）：join 模式**始终监听**，门禁 = ticket（可选口令为增强层）
  if (opts.direct !== undefined) {
    try {
      directHandle = await startDirect({
        dshPort: dsh.port,
        dshAuthCookieHeader,
        secret: directSecret,
        accessCode,
        consumeTicket: (t) => ticketManager.consume(t),
        host: opts.direct.host,
        port: opts.direct.port,
        dshUiCompat: { trustPairedAsLoopback: opts.dshUiCompat?.trustE2EEAsLoopback !== false },
        meter: handle.meter,
      });
      const cands = directHandle.candidates();
      console.log(`rdsh join: direct on :${directHandle.actualPort}（${accessCode === null ? "ticket 门禁" : "ticket + 口令门禁"}）—— ${cands.map((c) => `http://${c.host}:${c.port}`).join(", ") || "(无内网网卡)"}`);
    } catch (err) {
      // 直连口监听失败（端口占用等）不阻断隧道：隧道照常，仅直连不可用
      console.error(`rdsh join: direct listener failed to start: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  let shuttingDown = false;
  const shutdown = async (signal: string, code = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (signal !== "") console.log(`\nrdsh: received ${signal}, shutting down...`);
    // 先停直连口（它还在往 meter 上加字节），再 handle.stop()——后者内部做最终 flush，
    // 这样最后一笔直连字节不会漏报。
    if (directHandle !== undefined) await directHandle.stop().catch(() => undefined);
    await handle.stop();
    await dsh.stop();
    process.exit(code);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGHUP", () => void shutdown("SIGHUP"));
  // dsh 看门狗：dsh 崩溃后隧道仍转发到死端口 → 永久 502。非零退出交给 supervisor 重启（对齐 serve.ts）。
  dsh.child.on("exit", (code, signal) => {
    if (shuttingDown) return;
    console.error(`\nrdsh: dsh web exited (code=${code ?? "null"}, signal=${signal ?? "null"}) — exiting for supervisor restart`);
    void shutdown("dsh exit", 1);
  });

  // 常驻：进程靠信号退出（shutdown 里 process.exit）；防止函数返回后
  // CLI 的 main().then(exit) 误退出服务进程
  await new Promise<void>(() => {});
}

function normalizeRespHeaders(headers: IncomingHttpHeaders): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    // hop-by-hop 头由各自连接管理，不透传
    if (k === "transfer-encoding" || k === "connection" || k === "keep-alive" || k === "upgrade") continue;
    // 统一为 string[]：Go relay 的 wire 类型是 map[string][]string，混入 string 会导致 unmarshal 失败
    out[k] = Array.isArray(v) ? v : [String(v)];
  }
  return out;
}
