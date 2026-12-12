/**
 * llm-models-sync.ts — 51-llm-model-catalog：定时拉上游 `/models` 同步显示名/容量/能力。
 *
 * 68 之后「上游」是 `provider_configs` 里的实体：本模块不读 hub.json 的 `llm.upstream`，
 * 而是遍历 DB 里启用了 `service=llm` key 的 provider，按各 provider 自己的 Anthropic Messages
 * baseURL 推导 listing 端点，用该 provider 自己的 key 拉取，再经 `service_pool` 把
 * `upstream_model` 映射回模型别名写进 `llm_models`。
 *
 * 错误隔离按 provider 粒度：一个 provider 的 key 解不开 / 配置坏 / 写库抖动，只跳过该
 * provider 并记 warn，不拖垮其它 provider 的同步，也绝不静默吞掉全局失败。
 *
 * 约定：listing 端点 = `origin(anthropic baseURL) + /models`（DSH `modelListingURL` 同款），
 * 仅适用于 OpenAI 风格 origin-root listing；未来接入纯 Anthropic provider（`/v1/models` + x-api-key）
 * 时需在此扩展。
 */
import type { HubRuntime } from "./api.ts";
import { LLM_INPUT_MODALITIES, type ServicePoolRow } from "./db.ts";
import { decryptKeyRow, listEnabledKeys } from "./llm-upstream-keys.ts";

const SYNC_INTERVAL_MS = 600_000;
const LISTING_TIMEOUT_MS = 30_000;

/** Input modalities this build stores; anything else in the listing is ignored, not rejected. */
const KNOWN_INPUT_MODALITIES: ReadonlySet<string> = new Set(LLM_INPUT_MODALITIES);

/** Anthropic Messages baseURL → OpenAI 风格 `/models` 列表端点（DSH `modelListingURL` 同款）。 */
export function listingURL(baseURL: string): string {
  return new URL("/models", new URL(baseURL).origin).href;
}

/**
 * Declared input modalities as the CSV the catalog stores, or `null` when the
 * listing says nothing about them.
 *
 * The three states are load-bearing: an absent/malformed field means *unknown*
 * (never overwrite a stored value), while an empty array is an explicit
 * declaration that the model takes none of the known modalities and becomes `""`.
 */
export function parseInputModalities(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const kept: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !KNOWN_INPUT_MODALITIES.has(item)) continue;
    if (!kept.includes(item)) kept.push(item);
  }
  return kept.join(",");
}

/** One decoded upstream `/models` entry, only the fields the catalog keeps. */
interface ListingEntry {
  id: string;
  name?: string;
  context_window?: number;
  max_output_tokens?: number;
  input_modalities?: unknown;
  effort?: { supported_levels?: string[]; default_level?: string };
}

/** Run one sync pass. Best-effort: any failure keeps the previously stored values. */
export async function syncLlmModelsOnce(runtime: HubRuntime): Promise<void> {
  try {
    const keys = await listEnabledKeys(runtime, "llm");
    if (keys.length === 0) return;
    // 每 provider 取第一把 enabled key；单把 key 解不开只跳过该 provider，不拖垮全局。
    const apiKeyByProvider = new Map<string, string>();
    for (const key of keys) {
      if (apiKeyByProvider.has(key.provider)) continue;
      try {
        apiKeyByProvider.set(key.provider, decryptKeyRow(runtime, key));
      } catch (err) {
        console.warn(`[hub] llm model sync: skip provider "${key.provider}" (key decrypt failed):`, err instanceof Error ? err.message : err);
      }
    }
    if (apiKeyByProvider.size === 0) return;
    // 只同步 LLM 模型：service_pool 也存 asr/tts 等语音条目，按 llm_models 过滤显式化，
    // 而不是靠「listing id 碰巧不命中」。
    const llmIds = new Set((await runtime.store.listLlmModels()).map((m) => m.id));
    const pool = (await runtime.store.listServicePool()).filter((entry) => llmIds.has(entry.service));
    const now = Date.now();
    for (const [provider, apiKey] of apiKeyByProvider) {
      try {
        await syncProvider(runtime, provider, apiKey, pool, now);
      } catch (err) {
        // 单 provider 失败（params 异常 / 写库抖动）只跳过它，不阻断其它 provider。
        console.warn(`[hub] llm model sync: provider "${provider}" failed:`, err instanceof Error ? err.message : err);
      }
    }
  } catch (err) {
    // 兜底：连 listEnabledKeys/listLlmModels 都失败（如 PG 不可达）也要有迹可循。
    console.error("[hub] llm model sync failed:", err instanceof Error ? err.message : err);
  }
}

export function startLlmModelSync(runtime: HubRuntime): void {
  void syncLlmModelsOnce(runtime);
  const timer = setInterval(() => void syncLlmModelsOnce(runtime), SYNC_INTERVAL_MS);
  if (typeof timer.unref === "function") timer.unref();
}

async function syncProvider(
  runtime: HubRuntime,
  provider: string,
  apiKey: string,
  pool: ServicePoolRow[],
  now: number,
): Promise<void> {
  const cfg = await runtime.store.getProviderConfig(provider);
  if (cfg === null) return;
  let params: unknown;
  try { params = JSON.parse(cfg.params); } catch { return; }
  // params 可能是 "null"（合法 JSON、非对象）：守卫后跳过该 provider，不抛 TypeError。
  if (params === null || typeof params !== "object" || Array.isArray(params)) return;
  const llm = (params as Record<string, unknown>).llm;
  if (llm === null || typeof llm !== "object") return;
  const protocols = (llm as Record<string, unknown>).protocols;
  if (protocols === null || typeof protocols !== "object") return;
  const anthropic = (protocols as Record<string, unknown>)["anthropic-messages"];
  const baseURL = anthropic !== null && typeof anthropic === "object" ? (anthropic as Record<string, unknown>).baseURL : undefined;
  if (typeof baseURL !== "string" || baseURL === "") return;

  let res: Response;
  try {
    res = await fetch(listingURL(baseURL), {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(LISTING_TIMEOUT_MS),
    });
  } catch {
    return;
  }
  if (!res.ok) return;
  let body: unknown;
  try { body = await res.json(); } catch { return; }
  const data = Array.isArray((body as { data?: unknown } | null)?.data) ? (body as { data: ListingEntry[] }).data : [];
  const byId = new Map<string, ListingEntry>();
  for (const entry of data) {
    if (typeof entry?.id === "string" && entry.id !== "") byId.set(entry.id, entry);
  }
  for (const entry of pool) {
    if (!entry.enabled || entry.provider !== provider) continue;
    const upstream = entry.upstreamModel ?? entry.service;
    const listed = byId.get(upstream);
    if (listed === undefined) continue;
    await applyListing(runtime, entry.service, listed, now);
  }
}

async function applyListing(runtime: HubRuntime, alias: string, m: ListingEntry, now: number): Promise<void> {
  const displayName = typeof m.name === "string" && m.name !== "" ? m.name : alias;
  const contextWindow = typeof m.context_window === "number" && m.context_window > 0 ? m.context_window : 0;
  const maxTokens = typeof m.max_output_tokens === "number" && m.max_output_tokens > 0 ? m.max_output_tokens : 0;
  const levels = Array.isArray(m.effort?.supported_levels) ? m.effort!.supported_levels!.filter((l) => typeof l === "string" && l !== "") : [];
  const effortLevels = levels.length > 0 ? levels.join(",") : null;
  const effortDefault = typeof m.effort?.default_level === "string" && m.effort.default_level !== "" ? m.effort.default_level : null;
  await runtime.store.syncLlmModelMeta(alias, displayName, contextWindow, maxTokens, effortLevels, effortDefault, now);
  // Capability is synced independently of name_source: a manual display-name override
  // must not freeze it. `null` means the listing said nothing → keep what we know.
  const inputModalities = parseInputModalities(m.input_modalities);
  if (inputModalities !== null) await runtime.store.syncLlmModelInput(alias, inputModalities, now);
}
