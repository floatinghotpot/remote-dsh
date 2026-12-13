import { test } from "node:test";
import assert from "node:assert/strict";
import { HubDb } from "../src/db.ts";
import { createSqliteStore, type HubStore } from "../src/store.ts";
import { TunnelRegistry } from "../src/tunnel.ts";
import { sweepBilling } from "../src/api.ts";
import type { HubRuntime } from "../src/api.ts";
import type { HubConfig } from "../src/config.ts";

/**
 * billing-sweep.test.ts — sweepBilling 的负路径：
 * 1) dropHosts 失败不能中断整轮、不能变成 unhandled rejection；
 * 2) 主机吊销必须先于审计写入。
 */

const config = { billing: { graceDays: 7, retentionDays: 30 } } as HubConfig;

function makeRuntime(db: HubDb, store: HubStore, tunnels?: TunnelRegistry): HubRuntime {
  return { config, store, tunnels: tunnels ?? new TunnelRegistry() } as unknown as HubRuntime;
}

/** 建一个 active 用户 + 一台主机，并设为已到期的 grace。 */
function seed(db: HubDb, name: string): ReturnType<HubDb["createUser"]> {
  const user = db.createUser(name, "hash");
  db.setPlan(user.id, "grace", Date.now() - 1);
  db.createHost(`host-${name}`, user.id, `h-${name}`, `tok-${name}`);
  return user;
}

test("dropHosts 失败不中断整轮、不影响后续用户", async () => {
  const db = new HubDb(":memory:");
  const store = createSqliteStore(db);
  const bad = seed(db, "bad");
  const good = seed(db, "good");

  const seen: number[] = [];
  const wrapped = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "listHostsByOwner") {
        return async (ownerId: number) => {
          seen.push(ownerId);
          if (ownerId === bad.id) throw new Error("boom");
          return target.listHostsByOwner(ownerId);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as HubStore;

  const runtime = makeRuntime(db, wrapped);
  await sweepBilling(runtime, Date.now());

  // 两个用户都应按状态机降到 free（bad 用户的 dropHosts 失败不影响降级本身）。
  assert.equal(db.getUserById(bad.id)?.planStatus, "free");
  assert.equal(db.getUserById(good.id)?.planStatus, "free");
  // bad 抛错之后，good 仍被处理。
  assert.ok(seen.includes(good.id), `good (${good.id}) should still be processed, seen=[${seen}]`);
});

test("主机吊销先于降级审计", async () => {
  const db = new HubDb(":memory:");
  const store = createSqliteStore(db);
  const user = seed(db, "order");

  const events: string[] = [];
  // 用 unregister（dropHosts 的副作用、发生在 listHostsByOwner 的 await 之后）当吊销完成信号，
  // 而不是 listHostsByOwner 入口——入口在 fire-and-forget 版本也会同步触发，锁不死 await。
  const tunnels = new TunnelRegistry();
  const spyTunnels = new Proxy(tunnels, {
    get(target, prop, receiver) {
      if (prop === "unregister") {
        return (...args: unknown[]) => {
          events.push("unregister");
          return (target.unregister as (...a: unknown[]) => unknown)(...args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as TunnelRegistry;

  const wrapped = new Proxy(store, {
    get(target, prop, receiver) {
      if (prop === "recordAudit") {
        return async (...args: unknown[]) => {
          events.push("recordAudit");
          return (target.recordAudit as (...a: unknown[]) => Promise<unknown>)(...args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as HubStore;

  const runtime = makeRuntime(db, wrapped, spyTunnels);
  await sweepBilling(runtime, Date.now());

  const unreg = events.indexOf("unregister");
  const audit = events.indexOf("recordAudit");
  assert.ok(unreg !== -1 && audit !== -1, `both events expected, got [${events}]`);
  assert.ok(unreg < audit, `unregister should happen before audit (unregister=${unreg}, audit=${audit})`);
});

test("listUsersDueForBilling 与 listUsers 过滤结果等价", async () => {
  const db = new HubDb(":memory:");
  const store = createSqliteStore(db);
  const now = Date.now();

  const expired = db.createUser("expired", "hash");
  db.setPlan(expired.id, "grace", now - 1);
  const future = db.createUser("future", "hash");
  db.setPlan(future.id, "subscribed", now + 60_000);
  const noExpiry = db.createUser("no-expiry", "hash");
  db.setPlan(noExpiry.id, "free", null);
  const banned = db.createUser("banned", "hash");
  db.setPlan(banned.id, "grace", now - 1);
  db.setAccountStatus(banned.id, "banned");

  const expected = (await store.listUsers())
    .filter((u) => u.accountStatus === "active" && u.planExpiresAt !== null && u.planExpiresAt <= now)
    .map((u) => u.id)
    .sort((a, b) => a - b);
  const actual = (await store.listUsersDueForBilling(now)).map((u) => u.id).sort((a, b) => a - b);

  assert.deepEqual(actual, expected);
});

test("internal（专属账号）不参与降级", async () => {
  const db = new HubDb(":memory:");
  const store = createSqliteStore(db);
  const now = Date.now();

  // internal 账号即使被误设了到期时间（异常态），sweepBilling 也不降级它。
  const internal = db.createUser("internal", "hash");
  db.setPlan(internal.id, "internal", now - 1);
  const subscribed = db.createUser("subscribed", "hash");
  db.setPlan(subscribed.id, "subscribed", now - 1);

  await sweepBilling(makeRuntime(db, store), now);

  assert.equal(db.getUserById(internal.id)?.planStatus, "internal");
  assert.equal(db.getUserById(subscribed.id)?.planStatus, "grace");
});
