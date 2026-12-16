/**
 * meProofV2.ts -- netget's server-side check of a me-proof/2 (this.gui src/agent/protocol.ts, Agent-Protocol.md R7).
 *
 * The bytes, their parser, sha256/bodyHash and Ed25519 verification are this.me's proof codec (src/proof-codec.ts), the
 * one codec the agent that signs and every verifier import; this file keeps only what netget checks for its own acts.
 *
 * A v2 proof is what the IDENTITY AGENT signs (its own origin, its own key: <that .me>.keys.netget), never the page at
 * 127.0.0.1. Its bytes are "me-proof/2\n" + canonical JSON; the tag is inside the signed bytes, so a v2 message never
 * parses as a v1 one and the reverse.
 *
 * The rule (Sui, 2026-12-16): netget accepts a v2 proof ONLY after checking that it signs everything the v1 proof it
 * replaces signed for the same act -- the domain (audience), the namespace, the one-time nonce and the expiry, plus
 * whatever the act itself binds (the request for a read; the gateway and challenge for a claim). Nothing is taken
 * from the proof's own say-so: every expected value comes from netget's own state (the setup session's challenge, the
 * anchored key and namespace of gateway-claims.json, this door's origin) and is compared byte for byte.
 *
 *   v1 claim (gatewaySetupSession.ts)   op, gatewayId, namespace, identityHash, keyId, challenge, timestamp
 *   v2 claim ('call', netget.gateway.bootstrap)
 *                                        kind, bodyHash = sha256(canonicalBody({ challenge, gatewayId })), namespace,
 *                                        identityHash, keyId, nonce, issuedAt/expiresAt, audience, origin
 *   v1 request (lua/middleware/me_sig.lua)
 *                                        method, path, query, bodyHash, nonce, timestamp, identity, namespace (in the key)
 *   v2 request ('read')                  method, path, query, bodyHash, nonce, issuedAt/expiresAt, audience, origin,
 *                                        identityHash, keyId. A v2 read carries no namespace field: the namespace is
 *                                        bound by the key, which must be the one anchored for that identity AND that
 *                                        namespace on this gateway (one keys.netget per .me) -- see verifyRequestProofV2.
 */

import {
  EMPTY_BODY_SHA256,
  bodyHash,
  parseV2Bytes,
  verifyProof,
  type V2CallFields,
  type V2Fields,
  type V2Proof,
  type V2ReadFields,
} from 'this.me';

export { EMPTY_BODY_SHA256 };
export type { V2CallFields, V2Fields, V2Proof, V2ReadFields };

export const CLAIM_KIND = 'netget.gateway.bootstrap';

/** v1's window for a request proof is +-60 s (me_sig.lua TIMESTAMP_SKEW); a v2 proof may not live longer than that. */
export const MAX_REQUEST_PROOF_LIFETIME_MS = 2 * 60 * 1000;
/** The agent's own rule for the claim (admittedOperations.ts shortLived: ttl <= 600 s). */
export const MAX_CLAIM_PROOF_LIFETIME_MS = 10 * 60 * 1000;
/** Clock skew tolerated on issuedAt (the agent's clock vs this machine's). */
export const CLOCK_SKEW_MS = 60 * 1000;

const HASH_RE = /^[0-9a-f]{64}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;

export type V2Refusal =
  | 'V2_MALFORMED' | 'V2_WRONG_OP' | 'V2_WRONG_KIND' | 'V2_DOMAIN_MISMATCH' | 'V2_ORIGIN_MISMATCH'
  | 'V2_NAMESPACE_MISMATCH' | 'V2_IDENTITY_MISMATCH' | 'V2_KEY_MISMATCH' | 'V2_NONCE_INVALID' | 'V2_NONCE_REPLAYED'
  | 'V2_EXPIRED' | 'V2_NOT_YET_VALID' | 'V2_LIFETIME_TOO_LONG' | 'V2_METHOD_MISMATCH' | 'V2_PATH_MISMATCH'
  | 'V2_QUERY_MISMATCH' | 'V2_BODY_MISMATCH' | 'V2_KEY_NOT_ANCHORED' | 'V2_SIGNATURE_INVALID';

export type V2Check<T> = { ok: true; fields: T } | { ok: false; error: V2Refusal };

/** The bindings every v2 proof must carry for netget, whatever the act: domain, nonce, expiry. */
function checkCommon(f: V2Fields, expected: { audience: string; origin?: string | null; now: number; maxLifetimeMs: number }): V2Refusal | null {
  if (f.audience !== expected.audience) return 'V2_DOMAIN_MISMATCH';
  if (expected.origin != null && f.origin !== expected.origin) return 'V2_ORIGIN_MISMATCH';
  if (!NONCE_RE.test(f.nonce)) return 'V2_NONCE_INVALID';
  if (f.expiresAt <= f.issuedAt) return 'V2_EXPIRED';
  if (f.expiresAt - f.issuedAt > expected.maxLifetimeMs) return 'V2_LIFETIME_TOO_LONG';
  if (expected.now > f.expiresAt) return 'V2_EXPIRED';
  if (f.issuedAt > expected.now + CLOCK_SKEW_MS) return 'V2_NOT_YET_VALID';
  if (!HASH_RE.test(f.identityHash)) return 'V2_IDENTITY_MISMATCH';
  return null;
}

/** The exact body the claim's bodyHash covers (admittedOperations.ts NETGET_GATEWAY_BOOTSTRAP: bodyKeys challenge, gatewayId). */
export function claimBody(input: { gatewayId: string; challenge: string }): { challenge: string; gatewayId: string } {
  return { challenge: input.challenge, gatewayId: input.gatewayId };
}

export function claimPath(gatewayId: string): string {
  return '/api/v1/gateway/' + encodeURIComponent(gatewayId) + '/bootstrap';
}

/**
 * The claim, signed by the agent as the admitted 'call' netget.gateway.bootstrap. Equivalent to the v1 claim only when
 * it binds THIS session's gatewayId and challenge (through bodyHash, recomputed here from netget's own record), the
 * claimant's namespace/identityHash/keyId, a fresh nonce, an expiry, the authority (audience) and the page (origin).
 * The signature is checked by the caller against the LIVE keychain key (fetchKeychainKey), like v1.
 */
export function checkClaimProofV2(proof: V2Proof, expected: {
  gatewayId: string; challenge: string; audience: string; origin?: string | null; now?: number;
}): V2Check<V2CallFields> {
  const f = parseV2Bytes(proof.bytes);
  if (!f) return { ok: false, error: 'V2_MALFORMED' };
  if (f.op !== 'call') return { ok: false, error: 'V2_WRONG_OP' };
  if (f.kind !== CLAIM_KIND) return { ok: false, error: 'V2_WRONG_KIND' };
  const common = checkCommon(f, { audience: expected.audience, origin: expected.origin, now: expected.now ?? Date.now(), maxLifetimeMs: MAX_CLAIM_PROOF_LIFETIME_MS });
  if (common) return { ok: false, error: common };
  if (f.method !== 'POST') return { ok: false, error: 'V2_METHOD_MISMATCH' };
  if (f.path !== claimPath(expected.gatewayId)) return { ok: false, error: 'V2_PATH_MISMATCH' };
  if (f.bodyHash !== bodyHash(claimBody(expected))) return { ok: false, error: 'V2_BODY_MISMATCH' };
  if (typeof f.namespace !== 'string' || !f.namespace || f.namespace !== f.namespace.trim().toLowerCase()) return { ok: false, error: 'V2_NAMESPACE_MISMATCH' };
  return { ok: true, fields: f };
}

export interface AnchoredIdentity {
  /** Raw base64url Ed25519 key anchored for this identity on this gateway (gateway-claims.json pubkeys). */
  publicKey: string | null;
  /** The namespace that key was anchored from (gateway-claims.json namespaces). */
  namespace: string | null;
}

/**
 * A signed request (the agent's 'read'), e.g. GET /connect/check-auth. Equivalent to the v1 X-Me-Proof only when it
 * binds the actual method, path, canonical query and body hash, this door (audience), a fresh one-time nonce, an expiry
 * no longer than v1's window, and an identity whose key is the one anchored here WITH its namespace -- the namespace
 * is bound through that key (a v2 read has no namespace field), so an identity with no anchored namespace is refused.
 */
export async function verifyRequestProofV2(proof: V2Proof, expected: {
  method: string; path: string; query: string; bodyHash?: string; audience: string; origin?: string | null; now?: number;
  anchored: (identityHash: string) => AnchoredIdentity | null;
  /** Marks the nonce used; false if it was already used. Called only once everything else passed. */
  useNonce: (nonce: string, expiresAt: number) => boolean;
}): Promise<V2Check<V2ReadFields> & { namespace?: string }> {
  const f = parseV2Bytes(proof.bytes);
  if (!f) return { ok: false, error: 'V2_MALFORMED' };
  if (f.op !== 'read') return { ok: false, error: 'V2_WRONG_OP' };
  const common = checkCommon(f, { audience: expected.audience, origin: expected.origin, now: expected.now ?? Date.now(), maxLifetimeMs: MAX_REQUEST_PROOF_LIFETIME_MS });
  if (common) return { ok: false, error: common };
  if (f.method !== String(expected.method).toUpperCase()) return { ok: false, error: 'V2_METHOD_MISMATCH' };
  if (f.path !== expected.path) return { ok: false, error: 'V2_PATH_MISMATCH' };
  if (f.query !== expected.query) return { ok: false, error: 'V2_QUERY_MISMATCH' };
  if (f.bodyHash !== (expected.bodyHash ?? EMPTY_BODY_SHA256)) return { ok: false, error: 'V2_BODY_MISMATCH' };
  const anchor = expected.anchored(f.identityHash);
  if (!anchor || !anchor.publicKey) return { ok: false, error: 'V2_KEY_NOT_ANCHORED' };
  if (!anchor.namespace) return { ok: false, error: 'V2_NAMESPACE_MISMATCH' };
  if (!(await verifyProof(anchor.publicKey, proof))) return { ok: false, error: 'V2_SIGNATURE_INVALID' };
  if (!expected.useNonce(f.nonce, f.expiresAt)) return { ok: false, error: 'V2_NONCE_REPLAYED' };
  return { ok: true, fields: f, namespace: anchor.namespace };
}

/** A one-process nonce book for request proofs (the backend is one process; the nonce lives until its proof expires). */
export function createNonceBook(now: () => number = Date.now) {
  const seen = new Map<string, number>();
  return (nonce: string, expiresAt: number): boolean => {
    const t = now();
    for (const [n, exp] of seen) if (exp < t) seen.delete(n);
    if (seen.has(nonce)) return false;
    seen.set(nonce, Math.max(expiresAt, t) + CLOCK_SKEW_MS);
    return true;
  };
}
