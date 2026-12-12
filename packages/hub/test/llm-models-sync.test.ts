/**
 * llm-models-sync.test.ts — fix/20261212-model-image-capability：能力同步 provider 驱动（DB 源）。
 *
 * 关键回归点：
 * - 同步源来自 DB（provider_configs + llm_upstream_keys + service_pool），不读 hub.json；
 * - listing 端点 = anthropic baseURL 的 origin + /models；
 * - 经 service_pool 把 upstream_model 映射回模型别名；能力按别名落 llm_models；
 * - 上游不声明 input_modalities → 不写（保留 NULL，不伪造 "text"）；
 * - 错误隔离：单把 key 解不开 / 单 provider 配置坏，只跳过该 provider，不拖垮其它 provider。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubDb } from "../src/db.ts";
import { createSqliteStore } from "../src/store.ts";
import { encryptUpstreamKey } from "../src/crypto-upstream-keys.ts";
import { listingURL, syncLlmModelsOnce } from "../src/llm-models-sync.ts";
import type { HubRuntime } from "../src/api.ts";

function kekFixture(): { dir: string; kek: Buffer } {
  const dir = mkdtempSync(join(tmpdir(), "llm-sync-kek-"));
  const kek = Buffer.alloc(32, 7);
  writeFileSync(join(dir, "upstream-keys.kek.v1"), kek.toString("base64"));
  return { dir, kek };
}

/** Set the KEK dir env, return a restore function (never leaks into other tests). */
function withKekEnv(dir: string): () => void {
  const prev = process.env.RDSH_LLM_UPSTREAM_KEK_DIR;
  process.env.RDSH_LLM_UPSTREAM_KEK_DIR = dir;
  return () => {
    if (prev === undefined) delete process.env.RDSH_LLM_UPSTREAM_KEK_DIR;
    else process.env.RDSH_LLM_UPSTREAM_KEK_DIR = prev;
  };
}

function providerConfig(baseURL: string): string {
  return JSON.stringify({ llm: { protocols: { "anthropic-messages": { baseURL } } } });
}

function listingResponse(entries: unknown[]): Response {
  return new Response(JSON.stringify({ data: entries }), { status: 200, headers: { "content-type": "application/json" } });
}

test("listingURL：anthropic baseURL 的 origin + /models（DSH 同款约定）", () => {
  assert.equal(listingURL("https://api.deepseek.com/anthropic"), "https://api.deepseek.com/models");
  assert.equal(listingURL("https://api.deepseek.com/anthropic/"), "https://api.deepseek.com/models");
  assert.equal(listingURL("https://maas.qianwenaiapi.com/apps/anthropic"), "https://maas.qianwenaiapi.com/models");
});

test("syncLlmModelsOnce：provider 驱动，能力经 service_pool 落回模型别名", async () => {
  const { dir, kek } = kekFixture();
  const restore = withKekEnv(dir);
  const db = new HubDb(":memory:");
  try {
    db.upsertProviderConfig("deepseek", providerConfig("https://api.deepseek.com/anthropic"));
    const { keyCipher, dekWrapped } = encryptUpstreamKey("sk-upstream-secret", kek, 1, "uk1", "deepseek");
    db.createLlmUpstreamKey({ id: "uk1", provider: "deepseek", label: "key-01", keyCipher, dekWrapped, kekVersion: 1 });
    db.upsertServicePoolEntry({ id: "p1", service: "deepseek-flash", provider: "deepseek", upstreamModel: "deepseek-flash", enabled: true });

    const listing = {
      data: [
        { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", context_window: 1048576, max_output_tokens: 393216, input_modalities: ["text", "image"], effort: { supported_levels: ["low", "high", "max"], default_level: "high" } },
        { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", context_window: 1048576, max_output_tokens: 393216 },
      ],
    };
    const requested: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      requested.push(String(url));
      return listingResponse(listing.data);
    }) as typeof fetch;

    try {
      const runtime = { store: createSqliteStore(db), config: {} } as unknown as HubRuntime;
      await syncLlmModelsOnce(runtime);

      assert.deepEqual(requested, ["https://api.deepseek.com/models"], "必须按 provider 自己的 baseURL 推导 listing 端点");

      const flash = db.getLlmModel("deepseek-flash")!;
      assert.equal(flash.inputModalities, "text,image", "能力应经 service_pool 落回模型别名");
      assert.equal(flash.inputSource, "upstream");
      assert.equal(flash.displayName, "DeepSeek-V4.1-Flash", "显示名也应一并同步");

      // deepseek-v4-pro 不在 pool 里 → 不被写（上游声明不会误写其它模型）
      assert.equal(db.getLlmModel("deepseek-v4-pro")!.inputModalities, null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    restore();
    db.close();
  }
});

test("syncLlmModelsOnce：上游不声明 input_modalities 时保留 NULL", async () => {
  const { dir, kek } = kekFixture();
  const restore = withKekEnv(dir);
  const db = new HubDb(":memory:");
  try {
    db.upsertProviderConfig("deepseek", providerConfig("https://api.deepseek.com/anthropic"));
    const { keyCipher, dekWrapped } = encryptUpstreamKey("sk-upstream-secret", kek, 1, "uk1", "deepseek");
    db.createLlmUpstreamKey({ id: "uk1", provider: "deepseek", label: "key-01", keyCipher, dekWrapped, kekVersion: 1 });
    db.upsertServicePoolEntry({ id: "p1", service: "deepseek-flash", provider: "deepseek", upstreamModel: "deepseek-flash", enabled: true });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => listingResponse([{ id: "deepseek-flash", name: "DeepSeek Flash" }])) as typeof fetch;
    try {
      const runtime = { store: createSqliteStore(db), config: {} } as unknown as HubRuntime;
      await syncLlmModelsOnce(runtime);
      assert.equal(db.getLlmModel("deepseek-flash")!.inputModalities, null, "字段缺失 = 未知，不得写 text");
      assert.equal(db.getLlmModel("deepseek-flash")!.inputSource, "upstream");
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    restore();
    db.close();
  }
});

test("syncLlmModelsOnce：单把 key 解不开只跳过该 provider，不拖垮其它 provider", async () => {
  const { dir, kek } = kekFixture();
  const restore = withKekEnv(dir);
  const db = new HubDb(":memory:");
  try {
    db.upsertProviderConfig("deepseek", providerConfig("https://api.deepseek.com/anthropic"));
    db.upsertProviderConfig("aliyun", providerConfig("https://maas.qianwenaiapi.com/apps/anthropic"));
    // deepseek 的 key 用错误的 KEK 加密 → decryptKeyRow 抛错；aliyun 的 key 正常。
    const wrongKek = Buffer.alloc(32, 9);
    const bad = encryptUpstreamKey("sk-bad", wrongKek, 1, "uk-bad", "deepseek");
    db.createLlmUpstreamKey({ id: "uk-bad", provider: "deepseek", label: "bad", keyCipher: bad.keyCipher, dekWrapped: bad.dekWrapped, kekVersion: 1 });
    const good = encryptUpstreamKey("sk-good", kek, 1, "uk-good", "aliyun");
    db.createLlmUpstreamKey({ id: "uk-good", provider: "aliyun", label: "good", keyCipher: good.keyCipher, dekWrapped: good.dekWrapped, kekVersion: 1 });

    db.createLlmModel({ id: "qwen-model", displayName: "Qwen", provider: "aliyun", upstreamModel: "qwen-model" });
    db.upsertServicePoolEntry({ id: "p-ds", service: "deepseek-flash", provider: "deepseek", upstreamModel: "deepseek-flash", enabled: true });
    db.upsertServicePoolEntry({ id: "p-qw", service: "qwen-model", provider: "aliyun", upstreamModel: "qwen-model", enabled: true });

    const requested: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL | Request) => {
      requested.push(String(url));
      return listingResponse([
        { id: "deepseek-flash", input_modalities: ["text", "image"] },
        { id: "qwen-model", input_modalities: ["text", "image"] },
      ]);
    }) as typeof fetch;

    try {
      const runtime = { store: createSqliteStore(db), config: {} } as unknown as HubRuntime;
      await syncLlmModelsOnce(runtime);

      // 只有 aliyun（key 正常）发了请求；deepseek 在解密阶段就被跳过。
      assert.deepEqual(requested, ["https://maas.qianwenaiapi.com/models"]);
      assert.equal(db.getLlmModel("qwen-model")!.inputModalities, "text,image");
      assert.equal(db.getLlmModel("deepseek-flash")!.inputModalities, null, "坏 key 的 provider 应被跳过，不写");
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    restore();
    db.close();
  }
});

test("syncLlmModelsOnce：provider params 异常（null/坏 JSON/缺 baseURL）不抛、跳过该 provider", async () => {
  const { dir, kek } = kekFixture();
  const restore = withKekEnv(dir);
  const db = new HubDb(":memory:");
  try {
    const { keyCipher, dekWrapped } = encryptUpstreamKey("sk-secret", kek, 1, "uk1", "deepseek");
    db.createLlmUpstreamKey({ id: "uk1", provider: "deepseek", label: "k", keyCipher, dekWrapped, kekVersion: 1 });
    db.upsertServicePoolEntry({ id: "p1", service: "deepseek-flash", provider: "deepseek", upstreamModel: "deepseek-flash", enabled: true });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => listingResponse([{ id: "deepseek-flash", input_modalities: ["text", "image"] }])) as typeof fetch;
    try {
      const runtime = { store: createSqliteStore(db), config: {} } as unknown as HubRuntime;

      // params = "null"（合法 JSON、非对象）
      db.upsertProviderConfig("deepseek", "null");
      await syncLlmModelsOnce(runtime);
      assert.equal(db.getLlmModel("deepseek-flash")!.inputModalities, null);

      // params = 坏 JSON
      db.upsertProviderConfig("deepseek", "{not json");
      await syncLlmModelsOnce(runtime);
      assert.equal(db.getLlmModel("deepseek-flash")!.inputModalities, null);

      // params 缺 llm.protocols
      db.upsertProviderConfig("deepseek", "{}");
      await syncLlmModelsOnce(runtime);
      assert.equal(db.getLlmModel("deepseek-flash")!.inputModalities, null);

      // 恢复合法配置后能正常同步（证明上面只是跳过、不是坏了整个流程）
      db.upsertProviderConfig("deepseek", providerConfig("https://api.deepseek.com/anthropic"));
      await syncLlmModelsOnce(runtime);
      assert.equal(db.getLlmModel("deepseek-flash")!.inputModalities, "text,image");
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    restore();
    db.close();
  }
});

test("syncLlmModelsOnce：disabled pool 不写；upstreamModel 缺失用 service 兜底", async () => {
  const { dir, kek } = kekFixture();
  const restore = withKekEnv(dir);
  const db = new HubDb(":memory:");
  try {
    db.upsertProviderConfig("deepseek", providerConfig("https://api.deepseek.com/anthropic"));
    const { keyCipher, dekWrapped } = encryptUpstreamKey("sk-secret", kek, 1, "uk1", "deepseek");
    db.createLlmUpstreamKey({ id: "uk1", provider: "deepseek", label: "k", keyCipher, dekWrapped, kekVersion: 1 });

    // enabled=false → 不写；upstreamModel=null → 用 service 名去 listing 里找
    db.upsertServicePoolEntry({ id: "p-off", service: "deepseek-flash", provider: "deepseek", upstreamModel: "deepseek-flash", enabled: false });
    db.upsertServicePoolEntry({ id: "p-on", service: "deepseek-v4-pro", provider: "deepseek", upstreamModel: null, enabled: true });

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => listingResponse([
      { id: "deepseek-flash", input_modalities: ["text", "image"] },
      { id: "deepseek-v4-pro", input_modalities: ["text"] },
    ])) as typeof fetch;
    try {
      const runtime = { store: createSqliteStore(db), config: {} } as unknown as HubRuntime;
      await syncLlmModelsOnce(runtime);
      assert.equal(db.getLlmModel("deepseek-flash")!.inputModalities, null, "disabled pool 不得写入");
      assert.equal(db.getLlmModel("deepseek-v4-pro")!.inputModalities, "text", "upstreamModel 缺失时按 service 兜底命中");
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    restore();
    db.close();
  }
});
