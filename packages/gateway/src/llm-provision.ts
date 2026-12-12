/**
 * llm-provision.ts — 52-auto-provision-router：网关自动配置 DSH 的 `rdsh-llm-router` provider + key。
 *
 * 每次网关启动执行一次（`startJoin` 顶层 fire-and-forget，重连不重跑）：
 *   1. Hub `/api/hosts/llm-key`（host token）→ { key, baseURL, models }（重签，旧 key 吊销）；
 *   2. settings/mutate 写 provider（displayName/apiKeyEnv/api/baseURL/models，5 个 set，覆盖同路径 = 幂等；
 *      `expectedRevision` 省略 = 无条件写入，网关是唯一写者，无需乐观锁）；
 *   3. credentials/set 写 key（RDSH_ROUTER_API_KEY）。
 * 任何 DSH API 失败 → 记日志、返回（不阻断网关；保留手工配置路径）。模型目录随每次启动刷新。
 */
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { hubRequest } from "./join.ts";
import type { ProxyTarget } from "./proxy.ts";

const PROVIDER_ID = "rdsh-llm-router";
const PROVIDER_DISPLAY = "WhaleLink Managed";
const API_KEY_REF = "RDSH_ROUTER_API_KEY";
const PROTOCOL = "anthropic-messages";
const NS = "llm-pi-ai";

interface LlmKeyResponse {
  key: string;
  baseURL: string;
  models: Array<{ id: string; displayName: string; contextWindow: number; maxTokens: number; effortLevels: string | null; effortDefault: string | null; input?: string[] }>;
}

export interface ProvisionOptions {
  hubUrl: string;
  token: string;
  insecure: boolean;
  target: ProxyTarget;
  dshAuthCookie: string | null;
}

function dshJson(target: ProxyTarget, cookie: string | null, method: string, payload: unknown): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const done = (v: Record<string, unknown> | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const rpcId = randomUUID();
    const req = httpRequest(
      {
        host: target.host,
        port: target.port,
        path: `/api/${method}`,
        method: "POST",
        headers: { "content-type": "application/json", ...(cookie !== null ? { cookie } : {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          if ((res.statusCode ?? 0) !== 200) {
            done(null);
            return;
          }
          try {
            const full = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            if (full.rpcId !== rpcId) {
              done(null);
              return;
            }
            const result = full.result;
            if (result === null || typeof result !== "object" || (result as Record<string, unknown>).ok !== true) {
              done(null);
              return;
            }
            const value = (result as Record<string, unknown>).value;
            done(value === null || value === undefined ? {} : (value as Record<string, unknown>));
          } catch {
            done(null);
          }
        });
        res.on("error", () => done(null));
      },
    );
    req.on("error", () => done(null));
    timer = setTimeout(() => req.destroy(new Error("dsh timeout")), 10_000);
    // DSH Connection RPC：payload 必须是 {args: <params>}（"exactly one plain-object args field"）。
    req.end(JSON.stringify({ type: "client-request", rpcId, method, payload: { args: payload } }));
  });
}

async function readRevision(target: ProxyTarget, cookie: string | null, ns: string): Promise<number | null> {
  const j = await dshJson(target, cookie, "settings/describe", {});
  if (j === null) return null;
  const namespaces = j.namespaces;
  if (!Array.isArray(namespaces)) return null;
  for (const n of namespaces) {
    if (n === null || typeof n !== "object") continue;
    const rec = n as Record<string, unknown>;
    if (rec.ns === ns && typeof rec.revision === "number") return rec.revision;
  }
  return null;
}

export async function provisionLlm(opts: ProvisionOptions): Promise<void> {
  const res = await hubRequest(opts.hubUrl, "/api/hosts/llm-key", { method: "POST", insecure: opts.insecure, body: { token: opts.token } });
  if (!res.ok) {
    console.warn(`rdsh: llm provision skipped (hub llm-key ${res.status})`);
    return;
  }
  const provision = res.body as unknown as LlmKeyResponse;
  if (
    typeof provision.key !== "string" || provision.key === "" ||
    typeof provision.baseURL !== "string" || provision.baseURL === "" ||
    !Array.isArray(provision.models) || provision.models.length === 0
  ) {
    console.warn("rdsh: llm provision skipped (hub returned no key/baseURL/models)");
    return;
  }

  const models = provision.models.map((m) => {
    const model: Record<string, unknown> = { id: m.id, name: m.displayName ?? m.id, contextWindow: m.contextWindow, maxTokens: m.maxTokens };
    if (typeof m.effortLevels === "string" && m.effortLevels !== "") {
      // DSH 校验：off 用 null（不是空字符串），其余档位用 wire 值。
      const efforts: Record<string, string | null> = { off: null };
      for (const level of m.effortLevels.split(",").map((s) => s.trim()).filter((s) => s !== "")) efforts[level] = level;
      model.reasoningEfforts = efforts;
    }
    // Only declare modalities DSH accepts, and only a non-empty set: an array it
    // rejects fails profile validation and would take the whole provider down.
    if (Array.isArray(m.input)) {
      const input = m.input.filter((value): value is string => value === "text" || value === "image");
      if (input.length > 0) model.input = input;
    }
    return model;
  });
  const ops = [
    { op: "set", path: ["providers", PROVIDER_ID, "displayName"], value: PROVIDER_DISPLAY },
    { op: "set", path: ["providers", PROVIDER_ID, "apiKeyEnv"], value: API_KEY_REF },
    { op: "set", path: ["providers", PROVIDER_ID, "api"], value: PROTOCOL },
    { op: "set", path: ["providers", PROVIDER_ID, "baseURL"], value: provision.baseURL },
    { op: "set", path: ["providers", PROVIDER_ID, "models"], value: models },
  ];
  // 必须带真实 expectedRevision：DSH 在 expectedRevision=undefined 时接受 200 但不落盘（实测）。
  const revision = await readRevision(opts.target, opts.dshAuthCookie, NS);
  if (revision === null) {
    console.warn("rdsh: llm provision skipped (settings/describe failed)");
    return;
  }
  const mutated = await dshJson(opts.target, opts.dshAuthCookie, "settings/mutate", { ns: NS, ops, expectedRevision: revision });
  if (mutated === null) {
    console.warn("rdsh: llm provision skipped (settings/mutate failed)");
    return;
  }
  const cred = await dshJson(opts.target, opts.dshAuthCookie, "credentials/set", { ref: API_KEY_REF, value: provision.key });
  if (cred === null) {
    console.warn("rdsh: llm provision: provider written but credentials/set failed");
    return;
  }
  console.log(`rdsh: llm provision ok (provider=${PROVIDER_ID} baseURL=${provision.baseURL} models=${models.length})`);
}
