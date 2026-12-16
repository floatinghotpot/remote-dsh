/**
 * relay-region.test.ts — 74-relay-region-allocation:
 * region value set/mapping, pickNode(region), assignment rules (sticky/fallback/guardrail),
 * host region override + pending migration, node region write + enable gate, config validation, GeoIP degradation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { HubDb } from "../src/db.ts";
import { createSqliteStore } from "../src/store.ts";
import { sha256, randomToken } from "../src/jwt.ts";
import { COUNTRY_CODES, countryToRegion } from "../src/regions.ts";
import { allocationConfig, effectiveNodeRegion, inferHostRegion, selectNodeForHost, selectTargetNode, type AllocationConfig } from "../src/allocation.ts";
import { createNodeToken, enableNode, setHostRegionOverride, requestHostReassign } from "../src/admin.ts";
import type { AdminCtx } from "../src/admin.ts";
import { normalizeHubConfig } from "../src/config.ts";
import { createGeoLookup, type CountryReader } from "../src/geo.ts";
import { nodeAdvertiseUrlError } from "../src/api.ts";
import type { HubRuntime } from "../src/api.ts";

test("regions: four regions + country mapping (representative samples + full coverage + invalid)", () => {
  assert.equal(countryToRegion("US"), "us");
  assert.equal(countryToRegion("CA"), "us");
  assert.equal(countryToRegion("BR"), "us");
  assert.equal(countryToRegion("CN"), "cn");
  assert.equal(countryToRegion("HK"), "cn");
  assert.equal(countryToRegion("TW"), "cn");
  assert.equal(countryToRegion("MO"), "cn");
  assert.equal(countryToRegion("DE"), "eu");
  assert.equal(countryToRegion("GB"), "eu");
  assert.equal(countryToRegion("SA"), "eu");
  assert.equal(countryToRegion("ZA"), "eu");
  assert.equal(countryToRegion("JP"), "apac");
  assert.equal(countryToRegion("IN"), "apac");
  assert.equal(countryToRegion("AU"), "apac");
  assert.equal(countryToRegion("ZZ"), null);
  assert.equal(countryToRegion(""), null);
  assert.equal(countryToRegion("USA"), null);
  // Full coverage, no duplicates (249 ISO 3166-1 alpha-2 codes).
  assert.equal(COUNTRY_CODES.length, new Set(COUNTRY_CODES).size);
  assert.equal(COUNTRY_CODES.length, 249);
  for (const cc of COUNTRY_CODES) assert.notEqual(countryToRegion(cc), null, `${cc} must map`);
});

test("allocation: inferHostRegion / effectiveNodeRegion / allocationConfig", () => {
  assert.deepEqual(inferHostRegion("US", "cn"), { region: "us", source: "ip" });
  assert.deepEqual(inferHostRegion("ZZ", "cn"), { region: "cn", source: "default" });
  assert.deepEqual(inferHostRegion(null, "cn"), { region: "cn", source: "default" });
  assert.equal(effectiveNodeRegion(""), "cn");
  assert.equal(effectiveNodeRegion("us"), "us");
  assert.deepEqual(allocationConfig(undefined), { defaultRegion: "cn", fallbackRegions: ["cn"] });
});

function makeDbWithNodes(): HubDb {
  const db = new HubDb(":memory:");
  db.createNode("n-cn", "cn-01", "https://cn.example.com", sha256(randomToken()), "cn", 0, 100, true, null, 1);
  db.createNode("n-us", "us-01", "https://us.example.com", sha256(randomToken()), "us", 0, 100, true, null, 2);
  db.createNode("n-unset", "unset-01", "https://unset.example.com", sha256(randomToken()), "", 0, 100, true, null, 3);
  return db;
}

test("pickNode(region): no-arg = old behavior; cn matches empty+cn; us only matches us; unknown region returns null", () => {
  const db = makeDbWithNodes();
  assert.equal(db.pickNode()?.id, "n-cn", "no-arg picks by weight/created-at (earliest)");
  assert.equal(db.pickNode("us")?.id, "n-us");
  const cn = db.pickNode("cn");
  assert.ok(cn !== null && (cn.region === "cn" || cn.region === ""));
  assert.equal(db.pickNode("apac"), null);
});

test("setHostRegion: auto-infer writes; manual locks; clearing the override restores auto", () => {
  const db = new HubDb(":memory:");
  const u = db.createUser("alice", "hash");
  db.createHost("h1", u.id, "pc", sha256(randomToken()));
  db.setHostRegion("h1", "us", "ip", 100);
  let h = db.getHostById("h1")!;
  assert.equal(h.region, "us");
  assert.equal(h.regionSource, "ip");
  db.setHostRegionManual("h1", "cn", 200);
  h = db.getHostById("h1")!;
  assert.equal(h.region, "cn");
  assert.equal(h.regionSource, "manual");
  assert.equal(db.setHostRegion("h1", "us", "ip", 300), false, "manual is not overwritten by ip");
  h = db.getHostById("h1")!;
  assert.equal(h.region, "cn");
  db.setHostRegionManual("h1", null, 400);
  h = db.getHostById("h1")!;
  assert.equal(h.region, "");
  assert.equal(h.regionSource, "");
  assert.equal(db.setHostRegion("h1", "us", "ip", 500), true);
  assert.equal(db.getHostById("h1")!.region, "us");
});

test("pending migration: request is idempotent + setHostNode clears it", () => {
  const db = new HubDb(":memory:");
  const u = db.createUser("alice", "hash");
  db.createHost("h1", u.id, "pc", sha256(randomToken()));
  assert.equal(db.requestHostMigrate("h1", 100), true);
  assert.equal(db.getHostById("h1")!.pendingMigrateAt, 100);
  // Once set, the original time is kept (idempotent).
  db.requestHostMigrate("h1", 200);
  assert.equal(db.getHostById("h1")!.pendingMigrateAt, 100);
  db.setHostNode("h1", "n-us");
  assert.equal(db.getHostById("h1")!.pendingMigrateAt, null);
});

test("selectNodeForHost: same-region / sticky requires region match / fallback / cn guardrail / unknown default", async () => {
  const db = makeDbWithNodes();
  const store = createSqliteStore(db);
  const cfg: AllocationConfig = { defaultRegion: "cn", fallbackRegions: ["cn"] };

  // Same region.
  const us = await selectNodeForHost({ id: "h", nodeId: null, region: "us" }, store, cfg);
  assert.equal(us.node?.id, "n-us");
  assert.equal(us.reason, "same-region");
  assert.equal(us.unknownRegion, false);

  // Sticky when online and same-region.
  const sticky = await selectNodeForHost({ id: "h", nodeId: "n-us", region: "us" }, store, cfg);
  assert.equal(sticky.node?.id, "n-us");
  assert.equal(sticky.reason, "sticky");

  // Sticky node online but wrong region → re-pick same region.
  const mismatch = await selectNodeForHost({ id: "h", nodeId: "n-cn", region: "us" }, store, cfg);
  assert.equal(mismatch.node?.id, "n-us");
  assert.equal(mismatch.reason, "same-region");

  // No same-region node (apac) → non-cn host falls back to cn via fallbackRegions.
  const fallback = await selectNodeForHost({ id: "h", nodeId: null, region: "apac" }, store, cfg);
  assert.ok(fallback.node !== null);
  assert.equal(effectiveNodeRegion(fallback.node!.region), "cn");
  assert.equal(fallback.reason, "fallback");

  // Unknown region → default cn.
  const unknown = await selectNodeForHost({ id: "h", nodeId: null, region: "" }, store, cfg);
  assert.equal(unknown.hostRegion, "cn");
  assert.equal(unknown.unknownRegion, true);

  // cn host never crosses region: only us node available (fallback cannot form cn→us).
  db.setNodeEnabled("n-cn", false);
  db.setNodeEnabled("n-unset", false);
  const guard = await selectNodeForHost({ id: "h", nodeId: null, region: "cn" }, store, cfg);
  assert.equal(guard.node, null, "cn host must not land on a non-cn node");
  assert.equal(guard.reason, "none");
});

test("selectTargetNode: same-region migration target; cn never crosses region", async () => {
  const db = makeDbWithNodes();
  const store = createSqliteStore(db);
  const cfg: AllocationConfig = { defaultRegion: "cn", fallbackRegions: ["cn"] };
  assert.equal((await selectTargetNode("us", store, cfg))?.id, "n-us");
  db.setNodeEnabled("n-us", false);
  // apac has no same-region node → fall back to cn.
  const target = await selectTargetNode("apac", store, cfg);
  assert.ok(target !== null && effectiveNodeRegion(target.region) === "cn");
  // cn host with no same-region node does not cross region.
  db.setNodeEnabled("n-cn", false);
  db.setNodeEnabled("n-unset", false);
  assert.equal(await selectTargetNode("cn", store, cfg), null);
});

test("admin node: direct-create requires region; enable requires region; region change is audited", async () => {
  const db = new HubDb(":memory:");
  const store = createSqliteStore(db);
  const boss = db.createUser("boss", "hash");
  db.setRole(boss.id, "operator");
  const ctx: AdminCtx = { actorId: boss.id, role: "operator", ip: "127.0.0.1" };

  await assert.rejects(createNodeToken(store, ctx, { name: "n", advertiseUrl: "https://relay.example.com" }), /region/);
  const out = await createNodeToken(store, ctx, { name: "n", advertiseUrl: "https://relay.example.com", region: "us" });
  assert.equal(db.getNodeById(out.nodeId)!.region, "us");

  db.createNode("n-empty", "empty", "https://empty.example.com", sha256(randomToken()), "", 0, 100, false, null);
  await assert.rejects(enableNode(store, ctx, "n-empty", "test"), /region/);
  await enableNode(store, ctx, "n-empty", "test", "eu");
  assert.equal(db.getNodeById("n-empty")!.region, "eu");
  assert.equal(db.getNodeById("n-empty")!.enabled, true);

  const events = await store.listAudit({ source: "admin" });
  assert.ok(events.some((e) => e.event === "node.region.set"), "should record node.region.set audit");
});

test("admin host: region override and reassign queue", async () => {
  const db = new HubDb(":memory:");
  const store = createSqliteStore(db);
  const boss = db.createUser("boss", "hash");
  db.setRole(boss.id, "operator");
  const owner = db.createUser("alice", "hash");
  db.createHost("h1", owner.id, "pc", sha256(randomToken()));
  const ctx: AdminCtx = { actorId: boss.id, role: "operator", ip: "127.0.0.1" };

  await setHostRegionOverride(store, ctx, "h1", "us", "fix");
  let h = db.getHostById("h1")!;
  assert.equal(h.region, "us");
  assert.equal(h.regionSource, "manual");

  const queued = await requestHostReassign(store, ctx, ["h1"], "migrate");
  assert.equal(queued.queued, 1);
  assert.ok(db.getHostById("h1")!.pendingMigrateAt !== null);

  await setHostRegionOverride(store, ctx, "h1", null, "restore-auto");
  h = db.getHostById("h1")!;
  assert.equal(h.region, "");
  assert.equal(h.regionSource, "");
});

test("config: relayAllocation normalization + invalid values rejected", () => {
  const def = normalizeHubConfig({});
  assert.deepEqual(def.relayAllocation, { defaultRegion: "cn", fallbackRegions: ["cn"] });
  const cfg = normalizeHubConfig({
    relayAllocation: { defaultRegion: "us", fallbackRegions: ["cn", "cn", "eu"], geoip: { dbFile: "a.mmdb" } },
  });
  assert.deepEqual(cfg.relayAllocation, {
    defaultRegion: "us",
    fallbackRegions: ["cn", "eu"],
    geoip: { dbFile: "a.mmdb" },
  });
  assert.throws(() => normalizeHubConfig({ relayAllocation: { defaultRegion: "mars" } }), /defaultRegion/);
  assert.throws(() => normalizeHubConfig({ relayAllocation: { fallbackRegions: ["cn", "xx"] } }), /fallbackRegions/);
  assert.throws(() => normalizeHubConfig({ relayAllocation: { geoip: { dbFile: "" } } }), /geoip/);
});

test("GeoIP: missing db returns null (degraded), reload does not throw", async () => {
  const geo = await createGeoLookup({ dbFile: "/nonexistent/geo.mmdb" });
  assert.equal(geo.lookupCountry("8.8.8.8"), null);
  await geo.reload();
  assert.equal(geo.lookupCountry("8.8.8.8"), null);
});

test("GeoIP: reload swaps on success and keeps the old reader on failure", async () => {
  const readerA = { get: (ip: string) => (ip === "8.8.8.8" ? { country: { iso_code: "US" } } : null) };
  const readerB = { get: () => ({ country: { iso_code: "IE" } }) };
  let calls = 0;
  const loadFail = async (): Promise<CountryReader | null> => {
    calls++;
    return calls === 1 ? readerA : null; // second reload fails → keep the old reader
  };
  const geo = await createGeoLookup({ dbFile: "a" }, loadFail);
  assert.equal(geo.lookupCountry("8.8.8.8"), "US");
  await geo.reload();
  assert.equal(geo.lookupCountry("8.8.8.8"), "US", "reload failure should keep the old reader");

  let calls2 = 0;
  const loadSwap = async (): Promise<CountryReader | null> => {
    calls2++;
    return calls2 === 1 ? readerA : readerB; // second reload succeeds → swap
  };
  const geo2 = await createGeoLookup({ dbFile: "a" }, loadSwap);
  await geo2.reload();
  assert.equal(geo2.lookupCountry("8.8.8.8"), "IE", "reload success should swap");
});

test("cookie domain validation: advertiseUrl must be under the host-cookie root domain (pass when root unset)", () => {
  const runtime = { config: { hostCookieDomain: ".rdsh.cn" } } as unknown as HubRuntime;
  assert.equal(nodeAdvertiseUrlError("https://relay-us.rdsh.cn", runtime), null);
  assert.equal(nodeAdvertiseUrlError("https://rdsh.cn", runtime), null);
  assert.notEqual(nodeAdvertiseUrlError("https://relay-us.example.com", runtime), null);
  assert.notEqual(nodeAdvertiseUrlError("https://notrdsh.cn", runtime), null);
  const noRoot = { config: {} } as unknown as HubRuntime;
  assert.equal(nodeAdvertiseUrlError("https://relay-us.example.com", noRoot), null);
});
