/**
 * allocation.ts — host placement-region assignment rules (74-relay-region-allocation, R5–R15).
 *
 * Pure logic (no I/O); the store is only read for nodes, so it is easy to unit-test.
 *
 * Rules:
 * 1. Empty/invalid host region → default region;
 * 2. Sticky: host already has a node, the node is online, and the node region (empty == cn) matches → reuse;
 * 3. Otherwise pickNode(host region);
 * 4. No same-region node: cn hosts never cross region (R8); others fall back in fallbackRegions order (R9);
 * 5. Still none → null, and the caller falls back to the existing direct relay.
 */
import type { NodeRow } from "./db.ts";
import { countryToRegion, isRegion, type Region } from "./regions.ts";

/** Minimal store surface needed for assignment/migration target selection (satisfied by HubStore). */
export interface AllocationStore {
  getNodeById(id: string): Promise<NodeRow | null>;
  pickNode(region?: string): Promise<NodeRow | null>;
}

export interface AllocationConfig {
  defaultRegion: Region;
  fallbackRegions: Region[];
}

export interface AllocationOutcome {
  node: NodeRow | null;
  hostRegion: Region;
  /** True when the host region was empty/invalid (resolved to the default region). */
  unknownRegion: boolean;
  reason: "sticky" | "same-region" | "fallback" | "none";
}

export const DEFAULT_REGION: Region = "cn";

/** Effective host region: empty/invalid → default region. */
export function effectiveHostRegion(region: string | null | undefined, defaultRegion: Region = DEFAULT_REGION): Region {
  return isRegion(region) ? region : defaultRegion;
}

/** Effective node region: empty/invalid → cn (unset defaults to China, R1). */
export function effectiveNodeRegion(region: string | null | undefined): Region {
  return isRegion(region) ? region : "cn";
}

/** Derive the allocation config from the hub config (defaults: defaultRegion=cn / fallbackRegions=["cn"]). */
export function allocationConfig(cfg: { relayAllocation?: { defaultRegion: Region; fallbackRegions: Region[] } } | undefined): AllocationConfig {
  return {
    defaultRegion: cfg?.relayAllocation?.defaultRegion ?? DEFAULT_REGION,
    fallbackRegions: cfg?.relayAllocation?.fallbackRegions ?? [DEFAULT_REGION],
  };
}

/** Country code (nullable) → region + source (ip/default). */
export function inferHostRegion(countryCode: string | null | undefined, defaultRegion: Region): { region: Region; source: "ip" | "default" } {
  const cc = typeof countryCode === "string" ? countryCode.trim().toUpperCase() : "";
  const region = cc !== "" ? countryToRegion(cc) : null;
  if (region !== null) return { region, source: "ip" };
  return { region: defaultRegion, source: "default" };
}

function stickyUsable(node: NodeRow | null, hostRegion: Region): node is NodeRow {
  return node !== null && node.status === "online" && effectiveNodeRegion(node.region) === hostRegion;
}

/**
 * Migration target: same-region node; non-cn hosts may fall back via fallbackRegions; cn hosts never cross region.
 * Used for draining (a host must leave the node) — the reassign path picks same-region only.
 */
export async function selectTargetNode(hostRegion: Region, store: AllocationStore, cfg: AllocationConfig): Promise<NodeRow | null> {
  const same = await store.pickNode(hostRegion);
  if (same !== null) return same;
  if (hostRegion === "cn") return null;
  for (const region of cfg.fallbackRegions) {
    if (region === hostRegion) continue;
    const node = await store.pickNode(region);
    if (node !== null) return node;
  }
  return null;
}

/** Host handshake node selection (sticky + same-region + fallback). */
export async function selectNodeForHost(
  host: { id: string; nodeId: string | null; region: string | null | undefined },
  store: AllocationStore,
  cfg: AllocationConfig,
): Promise<AllocationOutcome> {
  const unknownRegion = !isRegion(host.region);
  const hostRegion = effectiveHostRegion(host.region, cfg.defaultRegion);
  if (host.nodeId !== null) {
    const sticky = await store.getNodeById(host.nodeId);
    if (stickyUsable(sticky, hostRegion)) {
      return { node: sticky, hostRegion, unknownRegion, reason: "sticky" };
    }
  }
  const same = await store.pickNode(hostRegion);
  if (same !== null) return { node: same, hostRegion, unknownRegion, reason: "same-region" };
  if (hostRegion !== "cn") {
    for (const region of cfg.fallbackRegions) {
      if (region === hostRegion) continue;
      const node = await store.pickNode(region);
      if (node !== null) return { node, hostRegion, unknownRegion, reason: "fallback" };
    }
  }
  return { node: null, hostRegion, unknownRegion, reason: "none" };
}
