/**
 * join-direct-candidates-app.test.ts — feature 75: App early direct candidates
 * endpoint over the plain tunnel dispatcher (post-auth, gate-off only).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { startJoin } from "../src/join.ts";
import { generateKeyPair, ecdh, Aead } from "../src/e2ee.ts";
import type { KeyPair } from "../src/e2ee.ts";
import { loadOrCreateE2eeKeyPair } from "../src/e2ee-key-store.ts";
import {
  deriveDirectCandidatesKeys,
  directCandidatesRequestAad,
  directCandidatesResponseAad,
} from "../src/direct-candidates-crypto.ts";
import { FrameParser, FRAME_TYPE, encodeFrame, jsonPayload, parseJsonPayload } from "rdsh-tunnel";
import type { Frame } from "rdsh-tunnel";

const HOST_ID = "host-test-1";
const CANDIDATES = [{ host: "10.0.0.7", port: 8442 }];
const TICKET = "ticket-test";

async function waitFor(cond: () => boolean, timeoutMs = 3000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface Ctx {
  handle: ReturnType<typeof startJoin>;
  frames: Frame[];
  wss: WebSocketServer;
  host: KeyPair;
  minted: number;
  sendOpen(streamId: number, method: string, path: string, headers?: Record<string, string>): void;
  sendBody(streamId: number, body: Buffer | string): void;
  sendClose(streamId: number): void;
  waitFrame(streamId: number, type: number, pred: (f: Frame) => boolean, what: string): Promise<Frame>;
  body(streamId: number): string;
  close(): Promise<void>;
}

async function setup(opts: {
  accessCode?: string | null;
  withDirect?: boolean;
  candidates?: { host: string; port: number }[];
} = {}): Promise<Ctx> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((r) => wss.on("listening", () => r()));
  const port = (wss.address() as { port: number }).port;
  const baseDir = await mkdtemp(join(tmpdir(), "rdsh-direct-app-"));
  const tunnelP = new Promise<WebSocket>((resolve) => wss.on("connection", (ws) => resolve(ws)));
  const mintedRef = { value: 0 };
  const candidates = opts.candidates ?? CANDIDATES;

  const handle = startJoin({
    hubUrl: `http://127.0.0.1:${port}`,
    token: "t".repeat(43),
    insecure: false,
    target: { host: "127.0.0.1", port: 1 },
    role: "plugin",
    lockPath: join(baseDir, "join.lock"),
    e2eeKeyDir: baseDir,
    hostId: HOST_ID,
    gateway: { accessCode: opts.accessCode ?? null },
    direct:
      opts.withDirect === false
        ? undefined
        : {
            candidates: () => candidates,
            mintTicket: () => {
              mintedRef.value += 1;
              return TICKET;
            },
          },
  });
  const host = loadOrCreateE2eeKeyPair(baseDir);

  const tunnel = await tunnelP;
  const parser = new FrameParser();
  const frames: Frame[] = [];
  tunnel.on("message", (data) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    for (const f of parser.push(buf)) frames.push(f);
  });

  return {
    handle,
    frames,
    wss,
    host,
    get minted() {
      return mintedRef.value;
    },
    sendOpen(streamId, method, path, headers = {}) {
      tunnel.send(encodeFrame(FRAME_TYPE.OPEN, streamId, jsonPayload({ kind: "http", method, path, headers })));
    },
    sendBody(streamId, body) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
      tunnel.send(encodeFrame(FRAME_TYPE.DATA, streamId, buf));
    },
    sendClose(streamId) {
      tunnel.send(encodeFrame(FRAME_TYPE.CLOSE, streamId, jsonPayload({ code: 0 })));
    },
    async waitFrame(streamId, type, pred, what) {
      let found: Frame | undefined;
      await waitFor(() => {
        found = frames.find((f) => f.streamId === streamId && f.type === type && pred(f));
        return found !== undefined;
      }, 3000, what);
      return found as Frame;
    },
    body(streamId) {
      return frames
        .filter((f) => f.streamId === streamId && f.type === FRAME_TYPE.DATA)
        .map((f) => f.payload.toString("utf8"))
        .join("");
    },
    async close() {
      handle.stop();
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    },
  };
}

interface AppSide {
  request: { v: number; ephPub: string; seed: string; box: string };
  responseKey: Buffer;
}

function buildRequest(host: KeyPair, hostId: string): AppSide {
  const app = generateKeyPair();
  const seedRaw = Buffer.alloc(16, 7);
  const shared = ecdh(app.privateKey, host.publicRaw);
  const { requestKey, responseKey } = deriveDirectCandidatesKeys(shared, seedRaw);
  const ephPub = app.publicRaw.toString("base64url");
  const seed = seedRaw.toString("base64url");
  const box = new Aead(requestKey).encrypt(
    Buffer.from(JSON.stringify({ v: 1, hostId }), "utf8"),
    directCandidatesRequestAad(hostId, ephPub, seed),
  );
  return { request: { v: 1, ephPub, seed, box: box.toString("base64url") }, responseKey };
}

function postRequest(ctx: Ctx, streamId: number, request: unknown): void {
  ctx.sendOpen(streamId, "POST", "/__rdsh/direct-candidates/app", {
    "content-type": "application/json",
  });
  ctx.sendBody(streamId, JSON.stringify(request));
  ctx.sendClose(streamId);
}

const statusOf = (f: Frame): number => (parseJsonPayload(f) as { status?: number }).status ?? 0;
const errorCodeOf = (ctx: Ctx, streamId: number): string | undefined => {
  try {
    return (JSON.parse(ctx.body(streamId)) as { error?: { code?: string } }).error?.code;
  } catch {
    return undefined;
  }
};

test("gate off: sealed request returns encrypted candidates+ticket; one ticket minted", async () => {
  const ctx = await setup();
  try {
    const app = buildRequest(ctx.host, HOST_ID);
    postRequest(ctx, 1, app.request);
    const open = await ctx.waitFrame(1, FRAME_TYPE.OPEN, (f) => statusOf(f) === 200, "200 headers");
    assert.equal(statusOf(open), 200);
    await ctx.waitFrame(1, FRAME_TYPE.CLOSE, () => true, "response end");
    const response = JSON.parse(ctx.body(1)) as { v: number; box: string };
    assert.equal(response.v, 1);
    const plain = new Aead(app.responseKey).decrypt(
      Buffer.from(response.box, "base64url"),
      directCandidatesResponseAad(HOST_ID, app.request.ephPub, app.request.seed),
    );
    assert.deepEqual(JSON.parse(plain.toString("utf8")), {
      v: 1,
      candidates: CANDIDATES,
      ticket: TICKET,
    });
    assert.equal(ctx.minted, 1);
  } finally {
    await ctx.close();
  }
});

test("replaying the same sealed request is rejected; no second ticket minted", async () => {
  const ctx = await setup();
  try {
    const app = buildRequest(ctx.host, HOST_ID);
    postRequest(ctx, 1, app.request);
    await ctx.waitFrame(1, FRAME_TYPE.OPEN, (f) => statusOf(f) === 200, "200 headers");
    await ctx.waitFrame(1, FRAME_TYPE.CLOSE, () => true, "response end");
    assert.equal(ctx.minted, 1);

    postRequest(ctx, 2, app.request);
    await ctx.waitFrame(2, FRAME_TYPE.OPEN, (f) => statusOf(f) === 409, "409 replay headers");
    await ctx.waitFrame(2, FRAME_TYPE.CLOSE, () => true, "replay response end");
    assert.equal(errorCodeOf(ctx, 2), "REPLAY");
    assert.equal(ctx.minted, 1);
  } finally {
    await ctx.close();
  }
});

test("gate on: GATE_REQUIRED and no ticket minted", async () => {
  const ctx = await setup({ accessCode: "secret" });
  try {
    const app = buildRequest(ctx.host, HOST_ID);
    postRequest(ctx, 1, app.request);
    await ctx.waitFrame(1, FRAME_TYPE.OPEN, (f) => statusOf(f) === 403, "403 headers");
    await ctx.waitFrame(1, FRAME_TYPE.CLOSE, () => true, "response end");
    assert.equal(errorCodeOf(ctx, 1), "GATE_REQUIRED");
    assert.equal(ctx.minted, 0);
    assert.equal(ctx.body(1).includes(CANDIDATES[0]!.host), false);
    assert.equal(ctx.body(1).includes(TICKET), false);
  } finally {
    await ctx.close();
  }
});

test("direct not configured: UNSUPPORTED and no ticket minted", async () => {
  const ctx = await setup({ withDirect: false });
  try {
    const app = buildRequest(ctx.host, HOST_ID);
    postRequest(ctx, 1, app.request);
    await ctx.waitFrame(1, FRAME_TYPE.OPEN, (f) => statusOf(f) === 501, "501 headers");
    await ctx.waitFrame(1, FRAME_TYPE.CLOSE, () => true, "response end");
    assert.equal(errorCodeOf(ctx, 1), "UNSUPPORTED");
    assert.equal(ctx.minted, 0);
  } finally {
    await ctx.close();
  }
});

test("unknown outer version / bad crypto: no ticket; body size limit enforced", async () => {
  const ctx = await setup();
  try {
    const app = buildRequest(ctx.host, HOST_ID);
    postRequest(ctx, 1, { ...app.request, v: 2 });
    await ctx.waitFrame(1, FRAME_TYPE.OPEN, (f) => statusOf(f) === 501, "501 version");
    await ctx.waitFrame(1, FRAME_TYPE.CLOSE, () => true, "version response end");
    assert.equal(errorCodeOf(ctx, 1), "UNSUPPORTED");
    assert.equal(ctx.minted, 0);

    postRequest(ctx, 2, { ...app.request, box: `${app.request.box.slice(0, -2)}AA` });
    await ctx.waitFrame(2, FRAME_TYPE.OPEN, (f) => statusOf(f) === 400, "400 bad box");
    await ctx.waitFrame(2, FRAME_TYPE.CLOSE, () => true, "bad box response end");
    assert.equal(errorCodeOf(ctx, 2), "BAD_REQUEST");
    assert.equal(ctx.minted, 0);

    ctx.sendOpen(3, "POST", "/__rdsh/direct-candidates/app", { "content-type": "application/json" });
    ctx.sendBody(3, Buffer.alloc(9 * 1024, 0x78));
    await ctx.waitFrame(3, FRAME_TYPE.OPEN, (f) => statusOf(f) === 413, "413 body limit");
    await ctx.waitFrame(3, FRAME_TYPE.CLOSE, () => true, "413 body limit end");
    assert.equal(errorCodeOf(ctx, 3), "TOO_LARGE");
    assert.equal(ctx.minted, 0);
  } finally {
    await ctx.close();
  }
});

test("no candidates: DIRECT_UNAVAILABLE and no ticket minted", async () => {
  const ctx = await setup({ candidates: [] });
  try {
    const app = buildRequest(ctx.host, HOST_ID);
    postRequest(ctx, 1, app.request);
    await ctx.waitFrame(1, FRAME_TYPE.OPEN, (f) => statusOf(f) === 503, "503 headers");
    await ctx.waitFrame(1, FRAME_TYPE.CLOSE, () => true, "response end");
    assert.equal(errorCodeOf(ctx, 1), "DIRECT_UNAVAILABLE");
    assert.equal(ctx.minted, 0);
  } finally {
    await ctx.close();
  }
});
