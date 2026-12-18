/**
 * nodes.ts — 协议 B 上行端点（节点 ↔ 账号服务，30-relay-node）。
 *
 * N1 注册 / N2 心跳 / N4 主机登记 / N5 数据同步 / leave。节点鉴权 = node token
 *（Bearer）→ token_hash 查目录（R12-N6）。
 *
 * 43a：数据访问走异步 `runtime.store`（SQLite 由 createSqliteStore 包装）。
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { sha256, randomToken } from "./jwt.ts";
import { clientIp, writeError } from "./api.ts";
import type { HubRuntime } from "./api.ts";
import { RELAY_OVERDRAFT_FLOOR_POINTS, isRelayFreeUser, relayFreePolicy, type HostRow, type NodeRow } from "./db.ts";
import { allocationConfig, effectiveHostRegion, effectiveNodeRegion, selectTargetNode } from "./allocation.ts";

/** 请求体读取结果：区分「超限」与「坏 JSON」（70 A4：超限不再静默）。 */
type BodyResult =
  | { ok: true; body: Record<string, unknown>; bytes: number }
  | { ok: false; reason: "too_large" | "bad_json" };

/** 读 JSON 请求体（超 4 MiB / 非 JSON 分别返回原因）。 */
async function readJsonBody(req: IncomingMessage): Promise<BodyResult> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    if (tooLarge) continue; // 已超限：继续排空剩余 body（不缓冲），让客户端传完再干净读到 413
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > 4 << 20) {
      // 4 MiB 上限（N2 心跳可携带数万 hostId；42 P0）。不能在此 return——for-await 提前退出会
      // destroy 流，Node 22 的 undici 会因「上传中途 socket 被关」挂起 fetch（cancelledByParent）。
      tooLarge = true;
      continue;
    }
    chunks.push(buf);
  }
  if (tooLarge) return { ok: false, reason: "too_large" };
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) return { ok: false, reason: "bad_json" };
    return { ok: true, body: parsed as Record<string, unknown>, bytes: size };
  } catch {
    return { ok: false, reason: "bad_json" };
  }
}

/** 从 Authorization: Bearer 提取 node token。 */
function bearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header === "string" && header.startsWith("Bearer ")) return header.slice(7).trim();
  return null;
}

/** 节点鉴权：token → 目录节点（未认证 → null）。 */
export async function authenticateNode(req: IncomingMessage, runtime: HubRuntime): Promise<NodeRow | null> {
  const token = bearerToken(req);
  if (token === null || token.length < 16) return null;
  return runtime.store.findNodeByTokenHash(sha256(token));
}

/** 从 advertiseUrl 取主机名（域名双匹配，R24）。 */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** N1：节点注册/入网（41-relay-node-onboarding R3/R18/R23）。
 *  鉴权二选一：joinToken（新节点自助入网 → 建目录 + 发身份，默认 disabled）或
 *  nodeToken（已有节点重注册 → 更新状态 + last_ip）。
 */
export async function handleNodeRegister(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const token = bearerToken(req);
  if (token === null || token.length < 16) {
    writeError(res, 401, "UNAUTHORIZED", "invalid token");
    return;
  }
  const r = await readJsonBody(req);
  if (!r.ok || typeof r.body.advertiseUrl !== "string") {
    writeError(res, 400, "BAD_REQUEST", "advertiseUrl required");
    return;
  }
  const body = r.body;
  const advertiseUrl = body.advertiseUrl as string;
  const srcIp = clientIp(req, runtime);

  // ① joinToken：新节点自助入网（默认 disabled，等管理员 enable）。
  const joinTok = await runtime.store.findRelayJoinTokenByHash(sha256(token));
  if (joinTok !== null) {
    if (joinTok.revokedAt !== null) {
      writeError(res, 401, "UNAUTHORIZED", "join token revoked");
      return;
    }
    const nodeId = randomUUID();
    const nodeToken = randomToken();
    const name = typeof body.name === "string" ? body.name : "";
    await runtime.store.createNode(nodeId, name, advertiseUrl, sha256(nodeToken), "", 0, 100, false, srcIp);
    await runtime.store.recordRelayJoinEvent(randomUUID(), joinTok.id, nodeId, srcIp);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ nodeId, nodeToken }));
    return;
  }

  // ② nodeToken：已有节点重注册（域名双匹配，R24）。
  const node = await runtime.store.findNodeByTokenHash(sha256(token));
  if (node === null) {
    writeError(res, 401, "UNAUTHORIZED", "invalid token");
    return;
  }
  if (hostOf(advertiseUrl) !== hostOf(node.advertiseUrl)) {
    writeError(res, 403, "DOMAIN_MISMATCH", "advertiseUrl does not match the pre-registered domain");
    return;
  }
  await runtime.store.markNodeAlive(node.id); // 只 offline→online，不覆写 draining（R39）
  await runtime.store.updateNodeLastIp(node.id, srcIp);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ nodeId: node.id, nodeToken: "" }));
}

/** N2：心跳 + 负载 + 在线 host 上报（70 A4：支持 seq + full + added/removed 增量）。 */
export async function handleNodeHeartbeat(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const node = await authenticateNode(req, runtime);
  if (node === null) {
    writeError(res, 401, "UNAUTHORIZED", "invalid node token");
    return;
  }
  const now = Date.now();
  // 心跳即存活证明：先写 last_heartbeat / online / IP，再解析 body。
  // 即便 body 超限/坏 JSON，节点仍是活的（旧行为如此；且 4 MiB 超限正是 A4 要修的场景，
  // 不能因为解析失败就把节点判离线——否则 10 万 host 的全量心跳会误杀节点）。
  // 指标表任何异常都不能把节点判离线（2026-10-21 生产事故：bytes_out 超 int4，
  // recordNodeMetric 抛错 → markNodeAlive 未执行 → relay 正常但节点被判定 offline）。
  await runtime.store.updateNodeHeartbeat(node.id, now);
  await runtime.store.markNodeAlive(node.id);
  await runtime.store.updateNodeLastIp(node.id, clientIp(req, runtime)); // R23：源 IP 随心跳更新（反代走 XFF）

  const r = await readJsonBody(req);
  if (!r.ok) {
    if (r.reason === "too_large") {
      // 70 A4：超限不再静默（旧行为是 presence 不更新、无日志）。
      console.error(`[hub] node heartbeat body too large (>4MiB) from node ${node.id}`);
      runtime.metrics.inc("node.heartbeat.tooLarge");
      writeError(res, 413, "PAYLOAD_TOO_LARGE", "heartbeat body exceeds 4 MiB");
      return;
    }
    writeError(res, 400, "BAD_REQUEST", "invalid JSON body");
    return;
  }
  const body = r.body;
  runtime.metrics.gauge("node.heartbeat.lastBodyBytes", r.bytes);

  // 70 A4：在线 host 上报 —— 全量（full / hosts 兼容）或增量（seq + added/removed）。
  const seq = typeof body.seq === "number" && Number.isInteger(body.seq) ? body.seq : undefined;
  const isFull = body.full === true || seq === undefined;
  const seqs = (runtime.nodeSeqs ??= new Map<string, number>());
  const lastSeq = seqs.get(node.id);
  let needFull = false;

  let transitions: { added: string[]; removed: string[] } = { added: [], removed: [] };
  if (isFull) {
    // 全量：以 hosts 为准替换 presence；只接受分配给本节点的 host（防伪造/串节点）。
    const hosts = body.hosts;
    if (Array.isArray(hosts)) {
      const reported = hosts.filter((h): h is string => typeof h === "string");
      const assigned = new Set((await runtime.store.listHostsByNode(node.id)).map((h) => h.id));
      transitions = runtime.presence.setNodeHosts(node.id, reported.filter((id) => assigned.has(id)));
    }
    if (seq !== undefined) seqs.set(node.id, seq);
  } else if (seq !== undefined && lastSeq !== undefined && seq === lastSeq + 1) {
    // 增量：added 逐个校验归属（批量并发查，避免串行 N 次 RTT；超上限回退全量）。
    const addedRaw: unknown[] = Array.isArray(body.added) ? body.added : [];
    const removedRaw: unknown[] = Array.isArray(body.removed) ? body.removed : [];
    const candidate = addedRaw.filter((x): x is string => typeof x === "string");
    // added 应是 30s 内的小批量新上线；超上限说明状态漂移/异常 → 要求全量（防串行 DB 放大）。
    if (candidate.length > 1000) {
      needFull = true;
    } else {
      const added: string[] = [];
      const CONCURRENCY = 50; // 与 N5 一致的并发上限
      for (let i = 0; i < candidate.length; i += CONCURRENCY) {
        const batch = candidate.slice(i, i + CONCURRENCY);
        const pairs = await Promise.all(batch.map(async (id) => ({ id, host: await runtime.store.getHostById(id) })));
        for (const { id, host } of pairs) {
          if (host !== null && host.nodeId === node.id) added.push(id); // 只接受已归属本节点（与全量路径一致，不静默补归属）
        }
      }
      const removed = removedRaw.filter((x): x is string => typeof x === "string");
      transitions = runtime.presence.applyDelta(node.id, added, removed, now);
      seqs.set(node.id, seq);
    }
  } else {
    // gap / 重复 / 无基线（节点重启 seq 归零）→ 不应用增量，要求全量。
    needFull = true;
  }

  try {
    await runtime.store.recordNodeMetric(node.id, {
      connections: Number(body.connections ?? 0),
      activeStreams: Number(body.activeStreams ?? 0),
      bytesIn: Number(body.bytesIn ?? 0),
      bytesOut: Number(body.bytesOut ?? 0),
    }, now);
  } catch (err) {
    // 指标写失败只记日志：不能让监控数据问题影响节点存活与主机路由。
    console.error(`[hub] node metric write failed for ${node.id}: ${err instanceof Error ? err.message : String(err)}`);
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(needFull ? JSON.stringify({ needFull: true }) : "{}");
  // 71 B6：事件由增量派生（只在状态翻转时推；owner 从 host 行取）。响应先回，事件后台推。
  void pushHostEvents(runtime, transitions.added, transitions.removed).catch((err) =>
    console.error("[hub] host event derive failed:", err instanceof Error ? err.message : err),
  );
}

/** 71 B6：把 presence 的真实迁移派生成 host.online/offline 事件（owner 从 host 行取；分批防串行 RTT）。 */
async function pushHostEvents(runtime: HubRuntime, added: string[], removed: string[]): Promise<void> {
  const emit = async (ids: string[], type: "host.online" | "host.offline"): Promise<void> => {
    const CONCURRENCY = 50;
    for (let i = 0; i < ids.length; i += CONCURRENCY) {
      const batch = ids.slice(i, i + CONCURRENCY);
      const hosts = await Promise.all(batch.map((id) => runtime.store.getHostById(id)));
      for (const h of hosts) {
        if (h !== null) runtime.events.pushToUser(h.ownerId, { type, hostId: h.id });
      }
    }
  };
  await emit(added, "host.online");
  await emit(removed, "host.offline");
}

/** N4：主机上线/下线登记（幂等；online → 该主机落在本节点）。 */
export async function handleNodeHosts(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const node = await authenticateNode(req, runtime);
  if (node === null) {
    writeError(res, 401, "UNAUTHORIZED", "invalid node token");
    return;
  }
  const r = await readJsonBody(req);
  if (!r.ok || typeof r.body.hostId !== "string" || typeof r.body.online !== "boolean") {
    writeError(res, 400, "BAD_REQUEST", "hostId + online required");
    return;
  }
  const body = r.body;
  const hostId = body.hostId as string;
  const online = body.online as boolean;
  const host = await runtime.store.getHostById(hostId);
  if (host === null) {
    writeError(res, 404, "NOT_FOUND", "host not found");
    return;
  }
  // 42 P0：N4 只更新内存 presence，不写 DB；node_id 归属由分配/迁移路径写一次。
  // 串节点拒绝；仅当 host 上线且尚未归属时补一次归属写（旧 relay 兼容）。
  if (host.nodeId !== null && host.nodeId !== node.id) {
    writeError(res, 409, "CONFLICT", "host not assigned to node");
    return;
  }
  if (online && host.nodeId === null) await runtime.store.setHostNode(host.id, node.id);
  runtime.presence.set(hostId, node.id, online);
  res.writeHead(200, { "content-type": "application/json" });
  res.end("{}");
}

/** 一台主机的授权条目：owner + 全部当前共享成员的 ver（N5 与 assign 共用，避免两处漂移）。 */
async function userVersOf(runtime: HubRuntime, host: HostRow): Promise<Record<string, number>> {
  const owner = await runtime.store.getUserById(host.ownerId);
  const userVers: Record<string, number> = { [String(host.ownerId)]: owner?.ver ?? 1 };
  const shares = await runtime.store.listShares(host.id);
  const shareUsers = await Promise.all(shares.map((s) => runtime.store.getUserById(s.userId)));
  for (const u of shareUsers) {
    if (u !== null) userVers[String(u.id)] = u.ver;
  }
  return userVers;
}

/** N5：数据同步 —— 本节点主机 + 归属/共享/ver + Ed25519 公钥 + draining。 */
export async function handleNodeSync(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const node = await authenticateNode(req, runtime);
  if (node === null) {
    writeError(res, 401, "UNAUTHORIZED", "invalid node token");
    return;
  }
  // P1.5 迁移（R39）：draining 节点 → 每个主机给一张账号服务签发的迁移票据。
  const draining = node.status === "draining";
  const allocCfg = allocationConfig(runtime.config);
  const expiresAt = Date.now() + 5 * 60 * 1000; // 5 分钟票据 TTL
  // 43b：并行处理 host（并发上限 50），避免 PG 下逐 host 顺序 await 的 N 次 RTT。
  const nodeHosts = await runtime.store.listHostsByNode(node.id);
  const CONCURRENCY = 50;
  const hosts: Array<Record<string, unknown>> = [];
  for (let i = 0; i < nodeHosts.length; i += CONCURRENCY) {
    const batch = nodeHosts.slice(i, i + CONCURRENCY);
    const entries = await Promise.all(batch.map(async (h) => {
      // ver 是"进入用户"的（owner 或 member 各自 ver），故给 owner + 所有 member 各一份。
      const userVers = await userVersOf(runtime, h);
      const entry: Record<string, unknown> = { hostId: h.id, ownerId: h.ownerId, online: true, userVers };
      // 74: per-host migration target by region; triggered when draining OR pending reassign (with a region mismatch).
      const hostRegion = effectiveHostRegion(h.region, allocCfg.defaultRegion);
      const regionMismatch = effectiveNodeRegion(node.region) !== hostRegion;
      const pending = h.pendingMigrateAt !== null;
      const mustLeave = draining;
      const wantReassign = pending && regionMismatch;
      if ((mustLeave || wantReassign) && runtime.hostCookieSigner !== undefined) {
        // draining: must leave this node → same-region first, then fall back via fallbackRegions;
        // reassign: same-region only (no cross-region fallback, to avoid pointless churn between cross-region nodes).
        const target = mustLeave
          ? await selectTargetNode(hostRegion, runtime.store, allocCfg)
          : await runtime.store.pickNode(hostRegion);
        if (target !== null && target.id !== node.id) {
          const nodeUrl = `wss://${hostOf(target.advertiseUrl)}/tunnel`;
          entry.migrateTo = { nodeUrl, expiresAt, sig: runtime.hostCookieSigner.sign(`${h.id}.${nodeUrl}.${expiresAt}`) };
        } else if (wantReassign) {
          // no usable target or target == current node: clear the pending marker (idempotent, avoid retry loops).
          await runtime.store.clearHostMigrate(h.id);
        }
      } else if (pending && !draining) {
        // current node region already matches the host region, no migration needed → clear the marker.
        await runtime.store.clearHostMigrate(h.id);
      }
      return entry;
    }));
    hosts.push(...entries);
  }

  // 31-relay-billing：下发「越下限且非免费」的 userId 集合，供节点闸门（准入 + 掐断）。
  const userIdSet = new Set<number>();
  for (const entry of hosts) {
    const uvs = (entry as { userVers: Record<string, number> }).userVers;
    for (const k of Object.keys(uvs)) {
      const uid = Number(k);
      if (Number.isInteger(uid) && uid > 0) userIdSet.add(uid);
    }
  }
  const policy = relayFreePolicy(runtime.config.billing);
  const floorMicro = (runtime.config.billing?.relay?.overdraftFloor ?? RELAY_OVERDRAFT_FLOOR_POINTS) * 10000;
  const blockedUserIds: number[] = [];
  for (const uid of userIdSet) {
    const user = await runtime.store.getUserById(uid);
    if (user === null || isRelayFreeUser(user, policy)) continue; // 免费用户不拦
    const balance = await runtime.store.getCreditBalances(uid);
    if (balance.total <= floorMicro) blockedUserIds.push(uid);
  }

  // 71 B6: active instances (relay pushes N2 to each; stable url order to avoid cursor churn).
  // 74: no longer filtered by node.region (placement region vs hub-cluster region are distinct; no filtering for a single hub).
  const hubInstances = await runtime.store.listHubInstances(Date.now() - 90_000);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    hosts,
    hostCookiePubKey: runtime.config.hostCookiePubKey ?? "",
    draining,
    blockedUserIds,
    // 71 B5：近期吊销（TTL 内幂等重发；relay 收到后断开对应 host；不按节点定向）。
    revokeHostIds: await runtime.store.listRecentRevocations(Date.now() - 5 * 60 * 1000),
    // 71 B6：实例列表（url 均满足 relay.builtin 的 HTTPS 约束）。
    hubInstances: hubInstances.map((i) => ({ url: i.url, region: i.region })),
  }));
}

/** leave：解除主机分配 + 删除节点。 */
export async function handleNodeLeave(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const node = await authenticateNode(req, runtime);
  if (node === null) {
    writeError(res, 401, "UNAUTHORIZED", "invalid node token");
    return;
  }
  for (const h of await runtime.store.listHostsByNode(node.id)) await runtime.store.setHostNode(h.id, null);
  await runtime.store.removeNode(node.id);
  runtime.nodeSeqs?.delete(node.id); // 清理心跳序号水位（70 A4）
  res.writeHead(200, { "content-type": "application/json" });
  res.end("{}");
}

// ---- 动态分配（R35）：一次性 assign 令牌 ----
// 无状态签名令牌（60s TTL）见 HubAuth.signAssignToken / verifyAssignToken。
// 此前用进程内 Map（hub 重启即失效 + 严格 nodeId 比对 → 重启/节点换 id 导致大面积 401），已移除。

/** 节点侧验证 assign 令牌（gateway 连到节点后，节点回源账号服务确认并取 hostId）。 */
export async function handleNodeAssign(req: IncomingMessage, res: ServerResponse, runtime: HubRuntime): Promise<void> {
  const node = await authenticateNode(req, runtime);
  if (node === null) {
    writeError(res, 401, "UNAUTHORIZED", "invalid node token");
    return;
  }
  const r = await readJsonBody(req);
  if (!r.ok || typeof r.body.assign !== "string") {
    writeError(res, 400, "BAD_REQUEST", "assign required");
    return;
  }
  const body = r.body;
  const rec = runtime.auth.verifyAssignToken(body.assign as string);
  if (rec === null || rec.nodeId !== node.id) {
    writeError(res, 403, "FORBIDDEN", "assign token invalid, expired, or not for this node");
    return;
  }
  // 授权条目随 assign 响应带回，节点在隧道注册 / 上报在线之前写入本地缓存；
  // host 缺失或归属其他节点时不带 auth，退回既有 N5 同步。
  const host = await runtime.store.getHostById(rec.hostId);
  const auth = host !== null && (host.nodeId === null || host.nodeId === node.id)
    ? { ownerId: host.ownerId, userVers: await userVersOf(runtime, host) }
    : null;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(auth === null ? { hostId: rec.hostId } : { hostId: rec.hostId, auth }));
}
