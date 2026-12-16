// gatewayConnect.js -- netget's side of "connect your .me" on the machine's own door (127.0.0.1). Pure: no React, no
// window, no network; the transports (the identity agent, the gateway's routes) are the caller's.
//
// The model (closed with Sui, 2026-12-15):
//   * the door shows the bare QR.me; its namespace defaults to localhost (entryContext.js DEFAULT_MACHINE_NAMESPACE) and
//     the person may edit it. Whichever namespace is set is the SIGNER: netget never fixes it.
//   * ONE key per .me: <that .me>.keys.netget (this.gui Keys/appAdapters.ts NETGET_ADAPTER.keyPath). It never leaves
//     the agent; netget receives only public identity (namespace, identityHash, keyId) and signatures.
//   * the machine is the public <root>.netget.main.server.name; the authority is daemon.gateways.<gatewayId>, written
//     only by the monad after it verifies the signature.
//   * no owner yet (/gateway-identity: bootstrapped false) -> the existing claim (op netget-claim-gateway: POST
//     /setup/challenge, sign, POST /setup/claim; gatewaySetupSession.ts commitSignedClaim). An owner -> the signed
//     /check-auth (lua/handlers/auth.lua), whose answer is the standing.
//
// Not wired into the page yet: the QR.me of the bare landing (this.gui Cleaker/Namespace) has no identityConnect and does
// not report an edited address, and the agent's signature is not accepted by /check-auth or the claim today (they verify
// the v1 X-Me-Proof). See docs/OneEntry.md (2026-12-15 note).

export const NETGET_KEY_PATH = 'keys.netget';
export const DEFAULT_SIGNER_NAMESPACE = 'localhost';
export const CLAIM_OP = 'netget-claim-gateway';
const LOGS_READ_SCOPE = 'gateway:control:logs-read';

const NAMESPACE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const HASH = /^[0-9a-f]{64}$/;
const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();

/**
 * Who signs: the namespace the QR.me shows now. What the person typed wins; else what the door resolved; else localhost.
 * @param {{ edited?: string|null, entry?: { namespace?: string }|null }} input
 */
export function signerNamespace({ edited, entry } = {}) {
  for (const candidate of [edited, entry && entry.namespace]) {
    const ns = lower(candidate);
    if (ns && NAMESPACE.test(ns)) return ns;
  }
  return DEFAULT_SIGNER_NAMESPACE;
}

/** The .me path of the key that signs for netget, under the signer: <ns>.keys.netget. Public: a name, never a value. */
export function signerKeyPath(namespace) {
  return `${signerNamespace({ edited: namespace })}.${NETGET_KEY_PATH}`;
}

// What may cross from the agent to this page. Everything else is refused, so a private field cannot arrive by mistake.
const PUBLIC_IDENTITY_FIELDS = Object.freeze(['namespace', 'identityHash', 'keyId', 'monad', 'openedAt']);
const PRIVATE_NAME = /seed|secret|private|password|passphrase|mnemonic|phrase|pkcs8|jwk/i;

/**
 * The connection the agent returned (this.gui agent/connectMe.ts MeConnection), reduced to its public identity.
 * Throws on any field that is not public identity, or a malformed one.
 */
export function publicIdentity(connection) {
  if (!connection || typeof connection !== 'object') throw new Error('CONNECTION_REQUIRED');
  for (const key of Object.keys(connection)) {
    if (!PUBLIC_IDENTITY_FIELDS.includes(key) || PRIVATE_NAME.test(key)) throw new Error(`NOT_PUBLIC:${key}`);
  }
  const namespace = lower(connection.namespace);
  const identityHash = String(connection.identityHash || '').trim();
  const keyId = String(connection.keyId || '').trim();
  if (!NAMESPACE.test(namespace)) throw new Error('NAMESPACE_INVALID');
  if (!HASH.test(identityHash)) throw new Error('IDENTITY_HASH_INVALID');
  if (!keyId) throw new Error('KEY_ID_REQUIRED');
  return Object.freeze({ namespace, identityHash, keyId });
}

/** The connected .me must be the signer the QR shows (or one of its handles): the agent may not swap it. */
export function sameSigner(identity, signer) {
  const ns = lower(identity && identity.namespace);
  const want = lower(signer);
  return Boolean(ns && want && (ns === want || ns.endsWith(`.${want}`)));
}

/** Claim or check-auth, from /gateway-identity. Unknown or unreadable -> check-auth (it only reads; a claim writes). */
export function connectStep(gatewayIdentity) {
  const g = gatewayIdentity && typeof gatewayIdentity === 'object' ? gatewayIdentity : null;
  if (g && g.bootstrapped === false && !g.owner) return 'claim';
  return 'check-auth';
}

/**
 * The exact fields the claim signs (gatewaySetupSession.ts commitSignedClaim rebuilds the same message from its own
 * challenge record). challenge: what POST /setup/challenge answered.
 */
export function claimFields({ challenge, identity, timestamp }) {
  const id = publicIdentity(identity);
  if (!challenge || !challenge.gatewayId || !challenge.challenge) throw new Error('CHALLENGE_REQUIRED');
  if (!Number.isFinite(timestamp)) throw new Error('TIMESTAMP_REQUIRED');
  return Object.freeze({
    op: CLAIM_OP,
    gatewayId: String(challenge.gatewayId),
    namespace: id.namespace,
    identityHash: id.identityHash,
    keyId: id.keyId,
    challenge: String(challenge.challenge),
    timestamp,
  });
}

/** The proof of POST /setup/claim: public identity, the signature, the time and the round-tripped state. */
export function claimProof({ fields, signature, state }) {
  if (!fields || fields.op !== CLAIM_OP) throw new Error('FIELDS_REQUIRED');
  const sig = String(signature || '').trim();
  if (!sig) throw new Error('SIGNATURE_REQUIRED');
  if (!state) throw new Error('STATE_REQUIRED');
  return Object.freeze({
    namespace: fields.namespace, identityHash: fields.identityHash, keyId: fields.keyId,
    signature: sig, timestamp: fields.timestamp, state: String(state),
  });
}

/**
 * The standing, from the signed /check-auth answer: owner / admin / recognized / none, with the scopes it granted.
 * logs: the explicit gateway:control:logs-read grant (the same rule as gatewayCapabilities.js).
 */
export function standingFrom(answer) {
  if (!answer || answer.authenticated !== true) return Object.freeze({ role: 'none', scopes: [], logs: false, gatewayId: null, identityHash: null });
  const scopes = Array.isArray(answer.scopes) ? answer.scopes.filter((s) => typeof s === 'string') : [];
  const role = answer.isOwner === true ? 'owner' : answer.isAdmin === true ? 'admin' : 'recognized';
  return Object.freeze({
    role,
    scopes,
    logs: scopes.includes(LOGS_READ_SCOPE),
    gatewayId: answer.gatewayId ? String(answer.gatewayId) : null,
    identityHash: answer.identityHash ? String(answer.identityHash) : null,
  });
}

const ROLE_TEXT = { owner: 'owner of this gateway', admin: 'admin of this gateway', recognized: 'recognized, no admin role', none: 'not recognized by this gateway' };

/** One line for the QR card. */
export function standingText(standing) {
  const s = standing || { role: 'none', scopes: [] };
  const head = ROLE_TEXT[s.role] || ROLE_TEXT.none;
  return s.scopes && s.scopes.length ? `${head} · ${s.scopes.join(', ')}` : head;
}
