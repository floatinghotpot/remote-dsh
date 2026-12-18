/**
 * row-decode.ts — explicit decoders for values read from database rows.
 *
 * Database drivers hand back untyped row objects. Mappers use these helpers so
 * values are normalized at the boundary without ever stringifying an object
 * into "[object Object]".
 *
 * Failure policy:
 * - a missing column (key absent from the row) is a SQL/code bug → throw;
 * - a present but unexpected value type is data corruption → log + safe fallback;
 * - null/undefined and the expected string keep the previous runtime semantics.
 */
export type DbRow = Record<string, unknown>;

function read(row: DbRow, column: string): unknown {
  if (!Object.hasOwn(row, column)) {
    throw new TypeError(`row is missing column "${column}"`);
  }
  return row[column];
}

function describe(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "object") return Array.isArray(value) ? "array" : "object";
  return typeof value;
}

function logFallback(column: string, expected: string, value: unknown, fallback: string | null): void {
  console.error(
    `[hub] row-decode: column "${column}" expected ${expected}, got ${describe(value)}; ` +
      `falling back to ${fallback === null ? "null" : JSON.stringify(fallback)}`,
  );
}

export function text(row: DbRow, column: string, fallback: string): string {
  const value = read(row, column);
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return fallback;
  logFallback(column, "text", value, fallback);
  return fallback;
}

export function nullableText(row: DbRow, column: string): string | null {
  const value = read(row, column);
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return null;
  logFallback(column, "text or null", value, null);
  return null;
}

export function enumText<T extends string>(
  row: DbRow,
  column: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const value = read(row, column);
  if (typeof value === "string") {
    const match = allowed.find((candidate) => candidate === value);
    if (match !== undefined) return match;
    logFallback(column, `one of ${allowed.join(", ")}`, value, fallback);
    return fallback;
  }
  if (value === null || value === undefined) return fallback;
  logFallback(column, `one of ${allowed.join(", ")}`, value, fallback);
  return fallback;
}
