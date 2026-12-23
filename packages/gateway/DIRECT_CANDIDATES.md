# rdsh-gateway Direct Candidates (feature 75)

Contract for the App's early direct-candidates request. It lets the App fetch
LAN candidates + a one-time direct ticket **without waiting for the DSH page
to load**, using a one-shot end-to-end encrypted envelope. The request is sent
through the existing host data plane (relay node or Hub built-in relay), with
the existing `rdsh_host` cookie. The Hub API and tunnel protocol are unchanged.

## Scope

- Only hosts with **no access code** (`gate.accessCode === null`) can mint a
  ticket through this endpoint. Gate-on hosts return `GATE_REQUIRED`.
- The App must have the host's pinned X25519 E2EE public key (the same key the
  page E2EE uses).
- The endpoint is only handled by the **plain** inner dispatcher of
  `startJoin`; the direct listener is a separate server and never exposes it.

## Flow

1. The App performs the existing host-entry handshake with its Bearer access
   token and **does not follow redirects**:

   ```
   GET <hub>/h/<hostId>/
   Authorization: Bearer <access token>
   Accept: application/json
   ```

   On success the Hub answers `302` with:

   - `Location: <data-plane>/h/<hostId>/` (may be relative)
   - `Set-Cookie: rdsh_host=<signed host cookie>`

2. The App sends the sealed request to the data plane, with the host cookie:

   ```
   POST <data-plane>/h/<hostId>/__rdsh/direct-candidates/app
   Cookie: rdsh_host=<host cookie>
   Content-Type: application/json
   ```

   Do **not** send `Authorization: Bearer` to the data plane. The App does
   **not** follow redirects on this POST; a 3xx response is treated as failure
   and the App falls back to the page path.

3. The data-plane edge verifies the host cookie (same as page traffic) and
   forwards the request over the existing tunnel. The gateway sees
   `/__rdsh/direct-candidates/app`.

4. The gateway validates the outer version, host gate, and envelope; it mints
   candidates + one ticket and returns the encrypted response.

## Request

JSON body:

```json
{
  "v": 1,
  "ephPub": "<unpadded base64url(32-byte X25519 ephemeral public key)>",
  "seed": "<unpadded base64url(16 random bytes)>",
  "box": "<unpadded base64url([12-byte nonce][ciphertext][16-byte tag])>"
}
```

`box` plaintext (UTF-8 JSON):

```json
{"v":1,"hostId":"<hostId>"}
```

The whole request body is limited to 8 KiB.

## Response

JSON body:

```json
{
  "v": 1,
  "box": "<unpadded base64url([12-byte nonce][ciphertext][16-byte tag])>"
}
```

`box` plaintext (UTF-8 JSON):

```json
{"v":1,"candidates":[{"host":"192.168.x.x","port":12345}],"ticket":"..."}
```

The App rejects a decoded response `box` larger than 8 KiB (plus a small JSON
envelope allowance) and falls back to the page path.

## Crypto

`H_pub` is the host's static X25519 E2EE public key (`hostE2eeKeypair.publicRaw`),
raw 32 bytes, base64url-encoded in the App's pin. The App generates a fresh
ephemeral X25519 key pair `(a, A)` for every request. `A` is sent as `ephPub`.

```
shared = X25519(a, H_pub)                 # 32-byte raw
k_req  = HKDF-SHA256(shared, salt=seedRaw,
                     info="rdsh-direct-candidates/v1/request",  len=32)
k_resp = HKDF-SHA256(shared, salt=seedRaw,
                     info="rdsh-direct-candidates/v1/response", len=32)
```

- `seedRaw` is the base64url-decoded 16-byte `seed`.
- HKDF uses SHA-256; `info` is the exact UTF-8 string above.
- AEAD is AES-256-GCM. A packet is `[12-byte nonce][ciphertext][16-byte tag]`.
  The App uses a fresh ephemeral key for each request, so the request nonce is
  unique per request. The host must use a fresh random 12-byte nonce for every
  response packet (it must not reuse an `Aead` counter nonce if a data-plane
  observer replays the same request); the receiver reads the nonce from the
  packet.
- Request AAD (UTF-8):
  `rdsh-direct-candidates/v1/request|<hostId>|<ephPub>|<seed>`
- Response AAD (UTF-8):
  `rdsh-direct-candidates/v1/response|<hostId>|<ephPub>|<seed>`
- `hostId`, `ephPub`, and `seed` in the AAD are the exact strings: `hostId` is
  the raw host id; `ephPub` and `seed` are the unpadded base64url strings from
  the JSON (not the decoded bytes).
- All base64url values are **unpadded**; implementations must reject
  non-canonical encodings.

The gateway derives the same `shared` with
`X25519(hostE2eeStaticPrivate, ephPub)`. It verifies the decrypted plaintext's
`v` and `hostId`. Only the host's static private key (paired with the pinned
`H_pub`) or the App's ephemeral private key can derive `shared`; the data plane
sees only `ephPub`, `seed`, and ciphertext.

## Versioning

- The outer `v` must be `1`. The gateway rejects any other outer version with
  `UNSUPPORTED` **before** decrypting.
- After decryption, the inner `v` must also be `1`; a mismatch is
  `BAD_REQUEST`.
- The App rejects a response with an unsupported outer (or inner) `v` and falls
  back to the page path.

## Authorization and gate

- The new endpoint is handled **before** the plain host access-code gate and is
  accessible only through the plain inner dispatcher of `startJoin`.
- The data-plane edge has already authenticated `rdsh_host`. The relay strips
  that cookie before forwarding, so the gateway does not independently verify
  it; this matches the existing `/__rdsh/direct-candidates` page endpoint.
- The gateway checks `gate.accessCode` itself. If set, it returns
  `GATE_REQUIRED` and **never** calls `mintTicket()`.
- No ticket is minted for malformed requests, unsupported versions, or an
  empty candidate list.

## Errors

Errors use the hub error shape:

```json
{"error":{"code":"CODE","message":"..."}}
```

| HTTP | `code` | Meaning |
|---|---|---|
| 403 | `GATE_REQUIRED` | host has an access code; use the page flow |
| 501 | `UNSUPPORTED` | direct support not configured, or unsupported outer version |
| 400 | `BAD_REQUEST` | malformed JSON/fields, bad crypto, wrong host id |
| 503 | `DIRECT_UNAVAILABLE` | no candidates available |
| 413 | `TOO_LARGE` | request body exceeds the 8 KiB limit |
| 409 | `REPLAY` | the same `(ephPub, seed)` sealed request was submitted twice |

The App treats every non-200 response (and any decrypt/parse failure) as
"fast path unavailable" and continues with the existing page bootstrap path.
Old hosts that do not implement this endpoint simply do not answer with this
contract; the App falls back.

## Compatibility

- Hub API, relay nodes, and the tunnel protocol are unchanged.
- Old gateways have no `/__rdsh/direct-candidates/app` route: the request is
  forwarded to DSH and fails; the App falls back.
- Old Apps never call this endpoint.
- The existing `/__rdsh/direct-candidates` endpoint used by page bootstrap is
  unchanged.

## Conformance vectors

These inputs are asserted by both
`packages/gateway/test/direct-candidates-crypto.test.ts` (Node) and
`rdsh-app/test/rdsh/rdsh_direct_candidates_crypto_test.dart` (Flutter). All
base64url values are unpadded.

| Field | Value |
|---|---|
| `hostId` | `host-test-1` |
| host static public key | `8_QhrWI21Ib1kYWzx49_vNFyDGQwbvmHOaVYSJD7BFo` |
| host static private key (Node test only) | `0Le1HCZ2sO4GPSHQeMY3qG-N8oyZXYDr554TTDtlQ2s` |
| app ephemeral private key (Dart test only) | `kD5Qe-x_V8O7KUYgh2wHjmzWVTpIe67CHnjO3GgBs1s` |
| `ephPub` | `toZOINxvQ0CNLaoH3sl4eITSqJV3EnLQq-pWbnkVDWs` |
| `seed` | `AAECAwQFBgcICQoLDA0ODw` |
| fixed request nonce | 12 zero bytes |
| request `box` | `AAAAAAAAAAAAAAAAdhYSgV1JcBMmlXcqWoBfiEHkiuzXCwJzc-0Mmiz6NpSYa12QJgTIbPP41zuoyQ` |
| fixed response nonce | 12 zero bytes (vector only; production is random) |
| response `box` (candidates `192.168.1.10:8442`, ticket `ticket-test`) | `AAAAAAAAAAAAAAAAjZSdwEmf3jLVavNi31Elz_lbW3n11QWQF7Ui1iTV5X7ZEgF-HkTjQF3PLmUm4VXyN9LQGjj6mDaAnLPlQ2WV_12PpBa45U8Cg6Mzf0laB1bAZotObY3mcCmc1V_Ul2BXxw` |
