/**
 * llm-model-input.test.ts — fix/20261212-model-image-capability：模型输入模态
 * （image capability）的存储、上游同步、后台覆盖与 host 下发。
 *
 * 关键回归点：
 * - 未知（NULL）与「确认纯文本」（"text"）不可合并；
 * - 人工覆盖（manual）顶住上游同步，但 name_source=manual 不影响能力同步；
 * - host 下发只在已知且非空时携带 `input`，否则省略（DSH 回落到纯文本）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { HubDb } from "../src/db.ts";
import { HubAuth, hashPassword } from "../src/auth.ts";
import { createSqliteStore } from "../src/store.ts";
import { Jwt, randomToken, sha256 } from "../src/jwt.ts";
import { generateSecret, totp } from "../src/totp.ts";
import { parseInputModalities } from "../src/llm-models-sync.ts";
import { TunnelRegistry } from "../src/tunnel.ts";
import { EventHub } from "../src/events.ts";
import { startHubServer, type RunningHub } from "../src/server.ts";

test("parseInputModalities：三态（未知 / 声明 / 显式空）", () => {
  // 字段缺失或不是数组 → 未知，绝不写 "text"
  assert.equal(parseInputModalities(undefined), null);
  assert.equal(parseInputModalities(null), null);
  assert.equal(parseInputModalities("text,image"), null);
  // 声明 → CSV，只认 text/image，保序去重
  assert.equal(parseInputModalities(["text", "image"]), "text,image");
  assert.equal(parseInputModalities(["image"]), "image");
  assert.equal(parseInputModalities(["image", "text", "image"]), "image,text");
  assert.equal(parseInputModalities(["text", "audio", 7]), "text");
  // 显式空数组 → 声明「已知模态一个都不支持」
  assert.equal(parseInputModalities([]), "");
});

test("syncLlmModelInput：写入 / 不覆盖人工覆盖 / 不受 name_source 约束", () => {
  const db = new HubDb(":memory:");
  try {
    const seeded = db.getLlmModel("deepseek-flash")!;
    assert.equal(seeded.inputModalities, null, "seed 的模态是未知，不是 text");
    assert.equal(seeded.inputSource, "upstream");

    // 同步写入
    assert.equal(db.syncLlmModelInput("deepseek-flash", "text,image", 1000), true);
    const synced = db.getLlmModel("deepseek-flash")!;
    assert.equal(synced.inputModalities, "text,image");
    assert.equal(synced.inputSyncedAt, 1000);

    // 人工覆盖后，同步不得改写
    db.updateLlmModel("deepseek-flash", { inputModalities: "text", inputSource: "manual" });
    assert.equal(db.syncLlmModelInput("deepseek-flash", "text,image", 2000), false);
    assert.equal(db.getLlmModel("deepseek-flash")!.inputModalities, "text");
    assert.equal(db.getLlmModel("deepseek-flash")!.inputSource, "manual");

    // 改显示名（name_source=manual）不冻结能力同步
    db.updateLlmModel("deepseek-flash", { inputModalities: null, inputSource: "upstream", nameSource: "manual" });
    assert.equal(db.syncLlmModelInput("deepseek-flash", "text,image", 3000), true);
    assert.equal(db.getLlmModel("deepseek-flash")!.inputModalities, "text,image");
    assert.equal(db.getLlmModel("deepseek-flash")!.nameSource, "manual");
  } finally {
    db.close();
  }
});

test("admin API + host 下发：人工覆盖 / 复位 / 非法值 / 缺省省略", async () => {
  const db = new HubDb(":memory:");
  const auth = new HubAuth(createSqliteStore(db), (id) => db.getUserById(id), new Jwt(Buffer.from("test-key-0123456789abcdef")));
  const server: RunningHub = await startHubServer({
    host: "127.0.0.1", port: 0, db, auth, tunnels: new TunnelRegistry(), events: new EventHub(), portalDir: "/nonexistent-portal",
  });
  const base = `http://127.0.0.1:${server.actualPort}`;
  const admin = db.createUser("boss", await hashPassword("pw12345678"));
  db.setRole(admin.id, "admin");
  const secret = generateSecret();
  db.setTotpSecret(admin.id, secret);
  const token = auth.issueAdminSession(admin.id, totp(secret));
  assert.ok(token !== null, "admin session should mint");
  const cookie = `rdsh_admin_session=${token}`;

  const adminCall = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { cookie, "content-type": "application/json" },
      ...body === undefined ? {} : { body: JSON.stringify(body) },
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  try {
    // 初始：未知 → `input: null`
    const listed = await adminCall("GET", "/api/admin/llm/models");
    assert.equal(listed.status, 200);
    const models = listed.body.models as Array<{ id: string; input: unknown; inputSource: string }>;
    const flash = models.find((m) => m.id === "deepseek-flash")!;
    assert.equal(flash.input, null);
    assert.equal(flash.inputSource, "upstream");
    // 管理面只暴露派生后的 `input`，不外泄存储用 CSV
    assert.equal("inputModalities" in flash, false);

    // POST 创建时声明能力（P3-N1）
    const created = await adminCall("POST", "/api/admin/llm/models", { id: "vision-x", displayName: "Vision X", input: ["text", "image"] });
    assert.equal(created.status, 200);
    const createdModel = created.body.model as { input: string[]; inputSource: string };
    assert.deepEqual(createdModel.input, ["text", "image"]);
    assert.equal(createdModel.inputSource, "manual");
    assert.equal(db.getLlmModel("vision-x")!.inputModalities, "text,image");

    // POST 非法 input → 400，且不落库
    const badCreate = await adminCall("POST", "/api/admin/llm/models", { id: "vision-bad", displayName: "Bad", input: ["audio"] });
    assert.equal(badCreate.status, 400);
    assert.equal(db.getLlmModel("vision-bad"), null);

    // 人工覆盖为图文
    const put = await adminCall("PUT", "/api/admin/llm/models/deepseek-flash", { input: ["text", "image"] });
    assert.equal(put.status, 200);
    const updated = put.body.model as { input: string[]; inputSource: string };
    assert.deepEqual(updated.input, ["text", "image"]);
    assert.equal(updated.inputSource, "manual");
    assert.equal("inputModalities" in updated, false, "管理面不外泄存储用 CSV");
    assert.equal(db.getLlmModel("deepseek-flash")!.inputModalities, "text,image");

    // 人工覆盖后，同步不改写
    assert.equal(db.syncLlmModelInput("deepseek-flash", "text", Date.now()), false);
    assert.deepEqual(db.getLlmModel("deepseek-flash")!.inputModalities, "text,image");

    // 非法模态 → 400，且不落库
    const bad = await adminCall("PUT", "/api/admin/llm/models/deepseek-flash", { input: ["audio"] });
    assert.equal(bad.status, 400);
    assert.deepEqual(db.getLlmModel("deepseek-flash")!.inputModalities, "text,image");

    // 非数组非 null → 400
    const wrongType = await adminCall("PUT", "/api/admin/llm/models/deepseek-flash", { input: "image" });
    assert.equal(wrongType.status, 400);

    // 缺省 `input` → 不动模态
    const other = await adminCall("PUT", "/api/admin/llm/models/deepseek-flash", { displayName: "DeepSeek-V4.1-Flash" });
    assert.equal(other.status, 200);
    assert.equal(db.getLlmModel("deepseek-flash")!.inputModalities, "text,image");

    // host 下发：已知的模型带 input，未知的模型省略该字段
    const owner = db.createUser("owner", await hashPassword("pw12345678"));
    const hostToken = randomToken();
    db.createHost("h1", owner.id, "host-1", sha256(hostToken));
    const rid = randomToken();
    db.createLlmRouter(rid, "router-1", "dummy-token", null, "https://llm.rdsh.cn");
    db.setLlmRouterStatus(rid, "active", "test");
    const hostRes = await fetch(`${base}/api/hosts/llm-key`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: hostToken }),
    });
    assert.equal(hostRes.status, 200);
    const hostBody = (await hostRes.json()) as { models: Array<Record<string, unknown>> };
    const hostFlash = hostBody.models.find((m) => m.id === "deepseek-flash")!;
    assert.deepEqual(hostFlash.input, ["text", "image"]);
    const hostPro = hostBody.models.find((m) => m.id === "deepseek-v4-pro")!;
    assert.equal("input" in hostPro, false, "未知模态的模型不得携带 input");

    // 复位为未知 → 交还上游同步，下发重新省略
    const reset = await adminCall("PUT", "/api/admin/llm/models/deepseek-flash", { input: null });
    assert.equal(reset.status, 200);
    const resetModel = reset.body.model as { input: unknown; inputSource: string; inputSyncedAt: number | null };
    assert.equal(resetModel.input, null);
    assert.equal(resetModel.inputSource, "upstream");
    assert.equal(db.getLlmModel("deepseek-flash")!.inputModalities, null);
    // 复位同时清掉旧同步时间，避免「未知 + 同步于 X 分钟前」的自相矛盾
    assert.equal(resetModel.inputSyncedAt, null);

    // 复位后同步重新生效
    assert.equal(db.syncLlmModelInput("deepseek-flash", "text,image", Date.now()), true);
    const hostRes2 = await fetch(`${base}/api/hosts/llm-key`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: hostToken }),
    });
    const hostBody2 = (await hostRes2.json()) as { models: Array<Record<string, unknown>> };
    assert.deepEqual(hostBody2.models.find((m) => m.id === "deepseek-flash")!.input, ["text", "image"]);
  } finally {
    await new Promise<void>((resolve) => server.server.close(() => resolve()));
    db.close();
  }
});
