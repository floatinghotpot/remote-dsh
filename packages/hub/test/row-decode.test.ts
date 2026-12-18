import { test } from "node:test";
import assert from "node:assert/strict";
import { enumText, nullableText, text } from "../src/row-decode.ts";

function captureErrorLogs(fn: () => void): string[] {
  const calls: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    calls.push(args.map(String).join(" "));
  };
  try {
    fn();
  } finally {
    console.error = original;
  }
  return calls;
}

test("text returns the string, null/undefined fallback, and logs on corrupt values", () => {
  assert.equal(text({ name: "alice" }, "name", ""), "alice");
  assert.equal(text({ name: null }, "name", ""), "");
  assert.equal(text({ name: undefined }, "name", ""), "");

  const logs = captureErrorLogs(() => {
    assert.equal(text({ name: {} }, "name", ""), "");
  });
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /row-decode/);
  assert.match(logs[0]!, /column "name"/);
  assert.match(logs[0]!, /got object/);
});

test("text throws on a missing column", () => {
  assert.throws(() => text({}, "name", ""), /row is missing column "name"/);
});

test("nullableText returns string, null, or null with a log on corrupt values", () => {
  assert.equal(nullableText({ name: "alice" }, "name"), "alice");
  assert.equal(nullableText({ name: null }, "name"), null);
  assert.equal(nullableText({ name: undefined }, "name"), null);

  const logs = captureErrorLogs(() => {
    assert.equal(nullableText({ name: 42 }, "name"), null);
  });
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /expected text or null, got number/);
});

test("nullableText throws on a missing column", () => {
  assert.throws(() => nullableText({}, "name"), /row is missing column "name"/);
});

test("enumText returns allowed value or fallback", () => {
  const allowed = ["upstream", "manual"] as const;
  assert.equal(enumText({ source: "upstream" }, "source", allowed, "upstream"), "upstream");
  assert.equal(enumText({ source: "manual" }, "source", allowed, "upstream"), "manual");
  assert.equal(enumText({ source: null }, "source", allowed, "upstream"), "upstream");

  const logs = captureErrorLogs(() => {
    assert.equal(enumText({ source: "bogus" }, "source", allowed, "upstream"), "upstream");
  });
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /got "bogus"/);
});

test("enumText falls back with a log on a non-string value", () => {
  const allowed = ["upstream", "manual"] as const;
  const logs = captureErrorLogs(() => {
    assert.equal(enumText({ source: {} }, "source", allowed, "upstream"), "upstream");
  });
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /got object/);
});

test("enumText throws on a missing column", () => {
  const allowed = ["upstream", "manual"] as const;
  assert.throws(() => enumText({}, "source", allowed, "upstream"), /row is missing column "source"/);
});
