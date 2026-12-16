/**
 * geo.ts — IP → country code (ip-location-db user-country mmdb, 74-relay-region-allocation, R2).
 *
 * Only returns the country code (ISO 3166-1 alpha-2); country → region mapping lives in regions.ts.
 * Uses the combined `user-country.mmdb` (single file covering IPv4 + IPv6) with one reader.
 * A missing/failed load yields null (degraded to default region by the caller, with a warning).
 * `reload()` swaps only when the new file loads successfully; otherwise it keeps the old reader.
 */
import { open } from "maxmind";

/** The reader shape we need (mmdb country record). */
export interface CountryReader {
  get(ip: string): { country?: { iso_code?: string }; country_code?: string } | null;
}

export interface GeoLookup {
  /** Returns ISO 3166-1 alpha-2 country code; null when unknown or the db is unavailable. */
  lookupCountry(ip: string): string | null;
  /** Reload the db file (swap only on success). */
  reload(): Promise<void>;
}

export interface GeoFiles {
  /** ip-location-db combined mmdb (single file with IPv4 + IPv6). */
  dbFile: string;
}

/** Normalize IPv4-mapped IPv6 (::ffff:1.2.3.4) back to IPv4; the combined db returns null for the mapped form. */
function normalizeIp(ip: string): string {
  const s = ip.trim();
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
  return m === null ? s : m[1]!;
}

function countryOf(reader: CountryReader | null, ip: string): string | null {
  if (reader === null) return null;
  try {
    const rec = reader.get(ip);
    const cc = rec?.country?.iso_code ?? rec?.country_code ?? "";
    return typeof cc === "string" && cc.length > 0 ? cc.toUpperCase() : null;
  } catch {
    return null;
  }
}

async function openReader(path: string): Promise<CountryReader | null> {
  try {
    return (await open(path)) as unknown as CountryReader;
  } catch (err: unknown) {
    console.error(`[geo] failed to load ${path}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export async function createGeoLookup(
  files: GeoFiles,
  load: (path: string) => Promise<CountryReader | null> = openReader,
): Promise<GeoLookup> {
  let reader = await load(files.dbFile);

  const lookupCountry = (rawIp: string): string | null => {
    const ip = normalizeIp(rawIp);
    if (ip === "") return null;
    return countryOf(reader, ip);
  };

  const reload = async (): Promise<void> => {
    const next = await load(files.dbFile);
    if (next !== null) reader = next;
    else console.error("[geo] reload failed: no usable geoip database");
  };

  return { lookupCountry, reload };
}
