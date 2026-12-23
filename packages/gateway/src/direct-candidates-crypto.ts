/**
 * direct-candidates-crypto.ts — feature 75: one-shot sealed request/response
 * between the App and the host gateway for early direct candidates.
 *
 * Not the page E2EE (Noise NK): reuses the same X25519 + HKDF-SHA256 +
 * AES-256-GCM primitives, but with independent HKDF labels and AAD. The App's
 * ephemeral key and the host's static E2EE key are used for one request only.
 */
import { hkdfSync, randomBytes } from "node:crypto";
import { Aead, ecdh } from "./e2ee.ts";
import type { KeyPair } from "./e2ee.ts";

export const DIRECT_CANDIDATES_PROTOCOL_VERSION = 1;
/** Hard cap for the whole incoming JSON body (the join dispatcher also caps body reads). */
export const DIRECT_CANDIDATES_MAX_BODY = 8 * 1024;
export const DIRECT_CANDIDATES_REQUEST_INFO = "rdsh-direct-candidates/v1/request";
export const DIRECT_CANDIDATES_RESPONSE_INFO = "rdsh-direct-candidates/v1/response";

const KEY_LEN = 32;
const SEED_LEN = 16;
const EPH_PUB_LEN = 32;
const NONCE_LEN = 12;
const TAG_LEN = 16;

export type DirectCandidatesErrorCode = "UNSUPPORTED" | "BAD_REQUEST";

export class DirectCandidatesError extends Error {
  readonly code: DirectCandidatesErrorCode;

  constructor(code: DirectCandidatesErrorCode, message: string) {
    super(message);
    this.name = "DirectCandidatesError";
    this.code = code;
  }
}

export interface DirectCandidatesRequest {
  v: number;
  ephPub: string;
  seed: string;
  box: string;
}

export interface DirectCandidatesRequestContext {
  readonly hostId: string;
  readonly ephPub: string;
  readonly seed: string;
  readonly responseKey: Buffer;
}

export interface DirectCandidatesResponsePayload {
  candidates: { host: string; port: number }[];
  ticket: string;
}

function b64uDecode(value: unknown, name: string): Buffer {
  if (typeof value !== "string" || value.length === 0) {
    throw new DirectCandidatesError("BAD_REQUEST", `${name} is required`);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new DirectCandidatesError("BAD_REQUEST", `${name} is not base64url`);
  }
  const buf = Buffer.from(value, "base64url");
  // Enforce canonical unpadded base64url so AAD strings are unambiguous across languages.
  if (buf.length === 0 || buf.toString("base64url") !== value) {
    throw new DirectCandidatesError("BAD_REQUEST", `${name} has invalid base64url encoding`);
  }
  return buf;
}

function decodeExact(value: unknown, name: string, expectedLen: number): Buffer {
  const buf = b64uDecode(value, name);
  if (buf.length !== expectedLen) {
    throw new DirectCandidatesError("BAD_REQUEST", `${name} has invalid length`);
  }
  return buf;
}

function parseRequest(raw: unknown): DirectCandidatesRequest {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new DirectCandidatesError("BAD_REQUEST", "body must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  const v = obj.v;
  if (typeof v !== "number" || !Number.isInteger(v)) {
    throw new DirectCandidatesError("BAD_REQUEST", "v must be an integer");
  }
  if (v !== DIRECT_CANDIDATES_PROTOCOL_VERSION) {
    throw new DirectCandidatesError("UNSUPPORTED", "unsupported protocol version");
  }
  if (typeof obj.ephPub !== "string" || typeof obj.seed !== "string" || typeof obj.box !== "string") {
    throw new DirectCandidatesError("BAD_REQUEST", "ephPub/seed/box are required");
  }
  return { v, ephPub: obj.ephPub, seed: obj.seed, box: obj.box };
}

/** AAD is a UTF-8 string; ephPub/seed are the exact base64url strings from the request. */
export function directCandidatesRequestAad(hostId: string, ephPub: string, seed: string): Buffer {
  return Buffer.from(
    `rdsh-direct-candidates/v1/request|${hostId}|${ephPub}|${seed}`,
    "utf8",
  );
}

export function directCandidatesResponseAad(hostId: string, ephPub: string, seed: string): Buffer {
  return Buffer.from(
    `rdsh-direct-candidates/v1/response|${hostId}|${ephPub}|${seed}`,
    "utf8",
  );
}

/** Derive the request/response keys from an ephemeral X25519 shared secret. */
export function deriveDirectCandidatesKeys(
  shared: Buffer,
  seedRaw: Buffer,
): { requestKey: Buffer; responseKey: Buffer } {
  return {
    requestKey: Buffer.from(
      hkdfSync("sha256", shared, seedRaw, Buffer.from(DIRECT_CANDIDATES_REQUEST_INFO, "utf8"), KEY_LEN),
    ),
    responseKey: Buffer.from(
      hkdfSync("sha256", shared, seedRaw, Buffer.from(DIRECT_CANDIDATES_RESPONSE_INFO, "utf8"), KEY_LEN),
    ),
  };
}

/**
 * Validate + decrypt an incoming request. `hostId` is this gateway's own host id
 * and must match both the AAD and the sealed plaintext.
 *
 * Errors never contain candidate addresses, tickets or keys.
 */
export function openDirectCandidatesRequest(
  hostKeyPair: KeyPair,
  hostId: string,
  raw: unknown,
): DirectCandidatesRequestContext {
  if (hostId.length === 0) {
    throw new DirectCandidatesError("BAD_REQUEST", "hostId is not configured");
  }
  const request = parseRequest(raw);
  const ephPubRaw = decodeExact(request.ephPub, "ephPub", EPH_PUB_LEN);
  const seedRaw = decodeExact(request.seed, "seed", SEED_LEN);
  const boxRaw = b64uDecode(request.box, "box");
  if (boxRaw.length < NONCE_LEN + TAG_LEN) {
    throw new DirectCandidatesError("BAD_REQUEST", "box is too short");
  }
  if (boxRaw.length > DIRECT_CANDIDATES_MAX_BODY) {
    throw new DirectCandidatesError("BAD_REQUEST", "box is too large");
  }

  let shared: Buffer;
  try {
    shared = ecdh(hostKeyPair.privateKey, ephPubRaw);
  } catch {
    throw new DirectCandidatesError("BAD_REQUEST", "invalid ephemeral public key");
  }
  const { requestKey, responseKey } = deriveDirectCandidatesKeys(shared, seedRaw);

  let plain: Buffer;
  try {
    plain = new Aead(requestKey).decrypt(
      boxRaw,
      directCandidatesRequestAad(hostId, request.ephPub, request.seed),
    );
  } catch {
    throw new DirectCandidatesError("BAD_REQUEST", "cannot decrypt request");
  }

  let inner: unknown;
  try {
    inner = JSON.parse(plain.toString("utf8"));
  } catch {
    throw new DirectCandidatesError("BAD_REQUEST", "request plaintext is not JSON");
  }
  if (typeof inner !== "object" || inner === null || Array.isArray(inner)) {
    throw new DirectCandidatesError("BAD_REQUEST", "request plaintext must be an object");
  }
  const body = inner as Record<string, unknown>;
  if (body.v !== DIRECT_CANDIDATES_PROTOCOL_VERSION) {
    throw new DirectCandidatesError("BAD_REQUEST", "unsupported inner protocol version");
  }
  if (body.hostId !== hostId) {
    throw new DirectCandidatesError("BAD_REQUEST", "hostId mismatch");
  }

  return {
    hostId,
    ephPub: request.ephPub,
    seed: request.seed,
    responseKey,
  };
}

/** Encrypt the candidates+ticket response using the keys from the request context. */
export function sealDirectCandidatesResponse(
  ctx: DirectCandidatesRequestContext,
  payload: DirectCandidatesResponsePayload,
  options: { nonce?: Buffer } = {},
): { v: number; box: string } {
  const inner = Buffer.from(
    JSON.stringify({
      v: DIRECT_CANDIDATES_PROTOCOL_VERSION,
      candidates: payload.candidates,
      ticket: payload.ticket,
    }),
    "utf8",
  );
  // The request key may be used more than once if a data-plane observer
  // replays the same sealed request, so never reuse the Aead counter's zero
  // nonce for the response. Production uses a fresh random nonce; tests may
  // pin it for the cross-language conformance vector.
  const nonce = options.nonce ?? randomBytes(NONCE_LEN);
  const box = new Aead(ctx.responseKey).encryptWithNonce(
    inner,
    directCandidatesResponseAad(ctx.hostId, ctx.ephPub, ctx.seed),
    nonce,
  );
  return { v: DIRECT_CANDIDATES_PROTOCOL_VERSION, box: box.toString("base64url") };
}
