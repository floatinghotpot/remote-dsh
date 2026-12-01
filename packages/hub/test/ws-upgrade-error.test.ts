import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { HubDb } from "../src/db.ts";
import { createSqliteStore, type HubStore } from "../src/store.ts";
import { startHubServer } from "../src/server.ts";
import type { RunningHub } from "../src/server.ts";
import { randomToken } from "../src/jwt.ts";

/**
 * ws-upgrade-error.test.ts — Bug 3 负路径：
 * 升级处理器里的意外异常（这里是 DB 不可达）必须被记日志、并销毁 socket，
 * 而不是静默 close，也不是把进程带崩。
 */
test("WS upgrade 意外异常 → 记录日志并销毁 socket", async () => {
  const db = new HubDb(":memory:");
  const store = createSqliteStore(db);
  const throwingStore = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "findHostByTokenHash") {
        return async () => {
          throw new Error("db down");
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as HubStore;

  const server: RunningHub = await startHubServer({
    host: "127.0.0.1",
    port: 0,
    store: throwingStore,
    portalDir: "/nonexistent-portal",
  });

  const logs: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };

  try {
    const token = randomToken();
    const url = `ws://127.0.0.1:${server.actualPort}/tunnel`;
    const outcome = await new Promise<string>((resolve) => {
      const ws = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } });
      ws.on("error", () => resolve("error"));
      ws.on("close", () => resolve("closed"));
      setTimeout(() => resolve("timeout"), 3000).unref();
    });

    assert.notEqual(outcome, "timeout", "socket 应被销毁，而不是挂起");
    assert.ok(
      logs.some((l) => l.includes("ws upgrade failed")),
      `应有一条 "ws upgrade failed" 日志，实际: ${JSON.stringify(logs)}`,
    );
  } finally {
    console.error = origError;
    await new Promise<void>((r) => server.server.close(() => r()));
    db.close();
  }
});
