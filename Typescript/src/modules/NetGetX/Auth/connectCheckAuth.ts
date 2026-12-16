/**
 * connectCheckAuth.ts -- the standing of an identity on this gateway, from a request the IDENTITY AGENT signed
 * (me-proof/2). The page at 127.0.0.1 never signs: it asks the agent for one read of exactly
 * GET /connect/check-auth at this door, and forwards that proof as X-Me-Proof.
 *
 * Same answer as lua/handlers/auth.lua check_auth (authenticated, identityHash, isOwner, isAdmin, scopes, gatewayId),
 * from the same snapshot (gateway-claims.json), plus the namespace the identity's key was anchored from. Accepted only
 * through meProofV2.ts verifyRequestProofV2: the same bindings as the v1 X-Me-Proof (method, path, query, body, nonce,
 * expiry, this domain, the anchored key and its namespace).
 *
 * The v1 /check-auth (nginx + me_sig.lua) is unchanged; moving it to v2 means porting verifyRequestProofV2 to Lua.
 */
import { decodeProofHeader } from 'this.me';
import { verifyRequestProofV2, EMPTY_BODY_SHA256, type V2Refusal } from './meProofV2.js';
import type { GatewayClaimsSnapshot } from './GatewayClaimsManager.js';

export const CONNECT_CHECK_AUTH_PATH = '/connect/check-auth';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** This gateway's own doors: loopback (any port) and its configured main server name. Never a host a request invents. */
export function isOwnDoorHost(hostname: string, mainServerName: string | null): boolean {
  const h = String(hostname || '').trim().toLowerCase();
  if (!h) return false;
  if (LOOPBACK.has(h) || h.endsWith('.localhost')) return true;
  return Boolean(mainServerName) && h === String(mainServerName).trim().toLowerCase();
}

/** The door this request came through, as an origin (scheme://host[:port]), or null if it is not one of ours. */
export function doorOrigin(input: { proto?: string | null; host?: string | null; mainServerName?: string | null }): string | null {
  const proto = String(input.proto || 'http').split(',')[0].trim().toLowerCase();
  if (proto !== 'http' && proto !== 'https') return null;
  const host = String(input.host || '').trim();
  if (!host) return null;
  let url: URL;
  try { url = new URL(proto + '://' + host); } catch { return null; }
  if (!isOwnDoorHost(url.hostname, input.mainServerName ?? null)) return null;
  return url.origin;
}

/** The same encoding as this.gui canonicalizeQuery and signedRequest.ts: [key, value] pairs in order, never sorted. */
export function canonicalQuery(rawQuery: string | null | undefined): string {
  return JSON.stringify(Array.from(new URLSearchParams(String(rawQuery || '')).entries()));
}

export type CheckAuthAnswer =
  | { status: 200; body: { authenticated: true; proof: 'me-proof/2'; identityHash: string; namespace: string; isOwner: boolean; isAdmin: boolean; scopes: string[]; gatewayId: string } }
  | { status: 401 | 503; body: { authenticated: false; error: V2Refusal | 'ME_PROOF_REQUIRED' | 'ME_PROOF_INVALID' | 'NOT_THIS_DOOR' | 'GATEWAY_NOT_CLAIMED' } };

export async function answerCheckAuthV2(input: {
  header: string | null | undefined;
  method: string;
  path: string;
  rawQuery?: string | null;
  proto?: string | null;
  host?: string | null;
  /** The Origin header, when the browser sent one: then it must be the origin the agent saw. */
  origin?: string | null;
  mainServerName?: string | null;
  claims: GatewayClaimsSnapshot | null;
  useNonce: (nonce: string, expiresAt: number) => boolean;
  now?: number;
}): Promise<CheckAuthAnswer> {
  if (!input.header) return { status: 401, body: { authenticated: false, error: 'ME_PROOF_REQUIRED' } };
  const proof = decodeProofHeader(input.header);
  if (!proof) return { status: 401, body: { authenticated: false, error: 'ME_PROOF_INVALID' } };
  const audience = doorOrigin({ proto: input.proto, host: input.host, mainServerName: input.mainServerName });
  if (!audience) return { status: 401, body: { authenticated: false, error: 'NOT_THIS_DOOR' } };
  const claims = input.claims;
  if (!claims || !claims.owner) return { status: 503, body: { authenticated: false, error: 'GATEWAY_NOT_CLAIMED' } };
  const checked = await verifyRequestProofV2(proof, {
    method: input.method,
    path: input.path,
    query: canonicalQuery(input.rawQuery),
    bodyHash: EMPTY_BODY_SHA256,
    audience,
    origin: input.origin || null,
    now: input.now,
    anchored: (identityHash) => ({
      publicKey: claims.pubkeys?.[identityHash] || null,
      namespace: (claims as GatewayClaimsSnapshot & { namespaces?: Record<string, string> }).namespaces?.[identityHash] || null,
    }),
    useNonce: input.useNonce,
  });
  if (checked.ok === false) return { status: 401, body: { authenticated: false, error: checked.error } };
  const identityHash = checked.fields.identityHash;
  return {
    status: 200,
    body: {
      authenticated: true,
      proof: 'me-proof/2',
      identityHash,
      namespace: String(checked.namespace),
      isOwner: claims.owner === identityHash,
      isAdmin: Boolean(claims.admins && claims.admins[identityHash] === true),
      scopes: (claims.grants && claims.grants[identityHash]) || [],
      gatewayId: claims.gatewayId || '',
    },
  };
}
