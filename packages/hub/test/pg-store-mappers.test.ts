import { test } from "node:test";
import assert from "node:assert/strict";
import { mapUser, mapHost, mapHostShare, mapLlmModel } from "../src/pg-store/mappers.ts";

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

test("pg mapUser decodes display_name via nullableText", () => {
  assert.equal(mapUser({ display_name: null }).displayName, null);
  const logs = captureErrorLogs(() => {
    assert.equal(mapUser({ display_name: {} }).displayName, null);
  });
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /column "display_name"/);
});

test("pg mapHost decodes region and region_source with safe fallback", () => {
  const row = { region: "cn", region_source: "ip" };
  assert.equal(mapHost(row).region, "cn");
  assert.equal(mapHost(row).regionSource, "ip");

  const logs = captureErrorLogs(() => {
    assert.equal(mapHost({ region: {}, region_source: "ip" }).region, "");
  });
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /column "region"/);
});

test("pg mapHostShare decodes via_identifier via nullableText", () => {
  assert.equal(mapHostShare({ via_identifier: null }).viaIdentifier, null);
  const logs = captureErrorLogs(() => {
    assert.equal(mapHostShare({ via_identifier: {} }).viaIdentifier, null);
  });
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /column "via_identifier"/);
});

test("pg mapLlmModel decodes input_modalities and input_source", () => {
  const row = { input_modalities: null, input_source: "manual" };
  assert.equal(mapLlmModel(row).inputModalities, null);
  assert.equal(mapLlmModel(row).inputSource, "manual");

  const logs = captureErrorLogs(() => {
    assert.equal(
      mapLlmModel({ input_modalities: {}, input_source: "upstream" }).inputModalities,
      null,
    );
  });
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /column "input_modalities"/);

  const logs2 = captureErrorLogs(() => {
    assert.equal(
      mapLlmModel({ input_modalities: null, input_source: "bogus" }).inputSource,
      "upstream",
    );
  });
  assert.equal(logs2.length, 1);
  assert.match(logs2[0]!, /got "bogus"/);
});
