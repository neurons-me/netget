/**
 * connectLocalRuntimes.ts -- GET /connect/local-runtimes: this installation's own monads (runtime/localRuntimes.ts),
 * for the root/ view of the machine's door, answered ONLY to the installation's authority.
 *
 * The rule (Sui, 2026-12-16): the caller is who the identity agent's me-proof/2 says it is, verified exactly like
 * GET /connect/check-auth (connectCheckAuth.ts: method, path, query, body, this door, one-time nonce, expiry, the key
 * anchored here with its namespace). Then the standing must be the gateway's OWNER or carry the explicit grant
 * `gateway:control:runtimes-read`. Nothing is inferred from a name: claiming a branch (ana.localhost) is authority over
 * that branch, not over the installation; being an admin is not this grant either.
 *
 * Where the request came from is not an input: nginx forwards public doors over loopback, so a loopback peer proves
 * nothing. With no proof the answer is 401, from any address.
 */
import { answerCheckAuthV2 } from './connectCheckAuth.js';
import type { GatewayClaimsSnapshot } from './GatewayClaimsManager.js';
import { localRuntimesProjection } from '../../../runtime/localRuntimes.js';

export const CONNECT_LOCAL_RUNTIMES_PATH = '/connect/local-runtimes';
export const RUNTIMES_READ_SCOPE = 'gateway:control:runtimes-read';

export type LocalRuntimesAnswer =
  | { status: 200; body: { ok: true } & ReturnType<typeof localRuntimesProjection> & { gatewayId: string } }
  | { status: 401 | 403 | 503; body: { ok: false; error: string } };

/** Whether a verified standing may read this installation's runtimes: the owner, or an explicit grant. */
export function mayReadLocalRuntimes(standing: { isOwner?: boolean; scopes?: readonly string[] } | null | undefined): boolean {
  return Boolean(standing && (standing.isOwner === true || (Array.isArray(standing.scopes) && standing.scopes.includes(RUNTIMES_READ_SCOPE))));
}

export async function answerLocalRuntimes(input: {
  header: string | null | undefined;
  method: string;
  rawQuery?: string | null;
  proto?: string | null;
  host?: string | null;
  origin?: string | null;
  mainServerName?: string | null;
  claims: GatewayClaimsSnapshot | null;
  /** This gateway's root, for claims recorded before v2 (connectCheckAuth.ts anchoredNamespaceOf). */
  rootNamespace?: string | null;
  useNonce: (nonce: string, expiresAt: number) => boolean;
  now?: number;
  /** Test seams: the registry directory, the machine's hostname, the pid check. */
  home?: string;
  hostname?: string;
  pidAlive?: (pid: number) => boolean;
}): Promise<LocalRuntimesAnswer> {
  const verified = await answerCheckAuthV2({ ...input, path: CONNECT_LOCAL_RUNTIMES_PATH });
  if (verified.status !== 200) return { status: verified.status, body: { ok: false, error: verified.body.error } };
  if (!mayReadLocalRuntimes(verified.body)) return { status: 403, body: { ok: false, error: 'NOT_INSTALLATION_AUTHORITY' } };
  const projection = localRuntimesProjection({ home: input.home, hostname: input.hostname, pidAlive: input.pidAlive });
  return { status: 200, body: { ok: true, ...projection, gatewayId: verified.body.gatewayId } };
}
