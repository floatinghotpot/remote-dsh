/**
 * regions.ts — placement-region value set + country → region mapping (74-relay-region-allocation, R3).
 *
 * Single source of truth for the whole system:
 * - `cn`   China (mainland + HK/MO/TW)
 * - `apac` Asia-Pacific (SE Asia + JP/KR + South Asia + Oceania)
 * - `eu`   Europe (Europe + Middle East + Africa + Central Asia/Caucasus)
 * - `us`   Americas (North + South)
 *
 * A placement region is an operational property of "where a relay is deployed"; it is a
 * distinct concept from the hub-cluster region (`hub_instances.region`).
 */

export const REGIONS = ["cn", "apac", "eu", "us"] as const;
export type Region = (typeof REGIONS)[number];

export function isRegion(value: unknown): value is Region {
  return typeof value === "string" && (REGIONS as readonly string[]).includes(value);
}

const CN = new Set(["CN", "HK", "MO", "TW"]);
const APAC = new Set([
  "AF", "AS", "AU", "BD", "BT", "BN", "KH", "CX", "CC", "CK", "FJ", "PF", "GU", "HM", "IN", "ID",
  "JP", "KI", "KP", "KR", "LA", "MY", "MV", "MH", "FM", "MN", "MM", "NR", "NP", "NC", "NZ", "NU",
  "NF", "MP", "PK", "PW", "PG", "PH", "PN", "WS", "SG", "SB", "LK", "TH", "TL", "TK", "TO", "TV",
  "UM", "VU", "VN", "WF",
]);
const EU = new Set([
  "AX", "AL", "DZ", "AD", "AO", "AQ", "AM", "AT", "AZ", "BH", "BY", "BE", "BJ", "BA", "BW", "IO",
  "BG", "BF", "BI", "CV", "CM", "CF", "TD", "KM", "CG", "CD", "CI", "HR", "CY", "CZ", "DK", "DJ",
  "EG", "GQ", "ER", "EE", "SZ", "ET", "FO", "FI", "FR", "TF", "GA", "GM", "GE", "DE", "GH", "GI",
  "GR", "GG", "GN", "GW", "VA", "HU", "IS", "IR", "IQ", "IE", "IM", "IL", "IT", "JE", "JO", "KZ",
  "KE", "KW", "KG", "LV", "LB", "LS", "LR", "LY", "LI", "LT", "LU", "MG", "MW", "ML", "MT", "MR",
  "MU", "YT", "MD", "MC", "ME", "MA", "MZ", "NA", "NL", "NE", "NG", "MK", "NO", "OM", "PS", "PL",
  "PT", "QA", "RE", "RO", "RU", "RW", "SH", "SM", "ST", "SA", "SN", "RS", "SC", "SL", "SK", "SI",
  "SO", "ZA", "SS", "ES", "SD", "SJ", "SE", "CH", "SY", "TJ", "TZ", "TG", "TN", "TR", "TM", "UG",
  "UA", "AE", "GB", "UZ", "EH", "YE", "ZM", "ZW",
]);
const US = new Set([
  "AI", "AG", "AR", "AW", "BS", "BB", "BZ", "BM", "BO", "BQ", "BV", "BR", "CA", "KY", "CL", "CO",
  "CR", "CU", "CW", "DM", "DO", "EC", "SV", "FK", "GF", "GL", "GD", "GP", "GT", "GY", "HT", "HN",
  "JM", "MQ", "MX", "MS", "NI", "PA", "PY", "PE", "PR", "BL", "KN", "LC", "MF", "PM", "VC", "SX",
  "GS", "SR", "TT", "TC", "US", "UY", "VE", "VG", "VI",
]);

/** All mapped country codes (for coverage checks / tests). */
export const COUNTRY_CODES: ReadonlyArray<string> = [...CN, ...APAC, ...EU, ...US];

/**
 * ISO 3166-1 alpha-2 country code → placement region.
 * Complete mapping: every valid country code maps to one of the four regions; null only for invalid/empty codes.
 */
export function countryToRegion(countryCode: string): Region | null {
  const cc = countryCode.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cc)) return null;
  if (CN.has(cc)) return "cn";
  if (APAC.has(cc)) return "apac";
  if (EU.has(cc)) return "eu";
  if (US.has(cc)) return "us";
  return null;
}
