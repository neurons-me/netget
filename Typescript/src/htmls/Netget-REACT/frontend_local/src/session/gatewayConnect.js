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
// 2026-12-16: the claim and the standing accept the AGENT's me-proof/2 (/setup/claim's `v2`, GET /connect/check-auth),
// verified by netget only when it binds what v1 bound (modules/NetGetX/Auth/meProofV2.ts). The flow for
// <username>.localhost is below (prepareClaim / commitClaim / askStanding). Mounted on the machine's own door (127.0.0.1)
// by session/useLocalClaim.js through this.gui's QR.me (Cleaker identityConnect / standing); after the owner's standing,
// the root/ view (session/LocalRootPanel.jsx; helpers at the end of this file). See docs/OneEntry.md.
import { bodyHash, canonicalJson } from 'this.me';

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

// ── claims of the form <username>.localhost @ 127.0.0.1 (Sui, 2026-12-16) ───────────────────────────────────────────────
// The person taps the QR, types a username (suign) and the gateway is claimed with owner suign.localhost: a namespace
// local to this installation (monad's isNamespaceLocalToThisInstallation: its root is the monad's own root, localhost).
// The IDENTITY AGENT signs every step (its own window, its own origin, its key <that .me>.keys.netget); this page only
// carries what it returns. Each agent step opens a window, so each must be started by a click (popup blockers):
//   1. prepareClaim (network only): /setup/verify-code (the install code netget printed), /setup/challenge.
//   2. click -> agent signs claimOperation (the admitted call netget.gateway.bootstrap) -> claimProofV2 -> /setup/claim.
//   3. click -> agent signs checkAuthOperation (a read of GET /connect/check-auth at this door) -> the standing.

export const LOCAL_ROOT = 'localhost';
export const CLAIM_KIND = 'netget.gateway.bootstrap';
export const CHECK_AUTH_PATH = '/connect/check-auth';
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** <username>.localhost from what the person typed ("suign" or "suign.localhost"); throws USERNAME_INVALID otherwise. */
export function localClaimNamespace(input, root = LOCAL_ROOT) {
  const r = lower(root);
  let u = lower(input);
  if (u.endsWith('.' + r)) u = u.slice(0, -(r.length + 1));
  if (!LABEL.test(u)) throw new Error('USERNAME_INVALID');
  return u + '.' + r;
}

/** The QR's line: "<namespace> @ <door>" (e.g. "suign.localhost @ 127.0.0.1"). */
export function doorLine(namespace, door = '127.0.0.1') {
  return lower(namespace) + ' @ ' + String(door || '').trim();
}

/** What a call's bodyHash covers: this.me's canonical JSON (the proof codec every signer and verifier imports). */
export const canonicalBody = canonicalJson;

/**
 * The claim the agent is asked to sign: the admitted call netget.gateway.bootstrap (this.gui admittedOperations.ts),
 * for exactly this session's gatewayId and challenge, addressed to the authority /setup/challenge named (audience).
 * Precompute it BEFORE the click: the agent's window must open synchronously inside it.
 */
export async function claimOperation({ challenge, root = LOCAL_ROOT, ttlMs = 120000 }) {
  if (!challenge || !challenge.gatewayId || !challenge.challenge) throw new Error('CHALLENGE_REQUIRED');
  if (!challenge.audience) throw new Error('AUDIENCE_REQUIRED');
  const body = { challenge: String(challenge.challenge), gatewayId: String(challenge.gatewayId) };
  return Object.freeze({
    action: 'call',
    kind: CLAIM_KIND,
    namespace: lower(root),
    audience: new URL(String(challenge.audience)).origin,
    method: 'POST',
    path: '/api/v1/gateway/' + encodeURIComponent(body.gatewayId) + '/bootstrap',
    body,
    bodyHash: bodyHash(body),
    ttlMs,
  });
}

/** The read the agent signs for the standing: exactly GET /connect/check-auth, no query, at this door. */
export function checkAuthOperation({ audience, root = LOCAL_ROOT, ttlMs = 60000 }) {
  return Object.freeze({
    action: 'read',
    namespace: lower(root),
    audience: new URL(String(audience)).origin,
    method: 'GET',
    path: CHECK_AUTH_PATH,
    query: '[]',
    ttlMs,
  });
}

/** The agent's answer (this.gui AgentGrant), checked: a proof, and the public identity of exactly the signer asked for. */
export function grantFor(grant, signer) {
  if (!grant || typeof grant.proof !== 'string' || !grant.proof) throw new Error('GRANT_REQUIRED');
  const id = publicIdentity(grant.identity);
  if (id.namespace !== lower(signer)) throw new Error('SIGNER_MISMATCH');
  return Object.freeze({ proof: grant.proof, identity: id });
}

/** POST /setup/claim's proof for an agent-signed claim: the round-tripped state and the agent's me-proof/2, nothing else. */
export function claimProofV2({ grant, state, signer }) {
  const g = grantFor(grant, signer);
  if (!state) throw new Error('STATE_REQUIRED');
  return Object.freeze({ state: String(state), v2: g.proof });
}

/**
 * Step 1, network only (no window): the install code, then the challenge. transports: { gatewayIdentity(),
 * verifyCode(code) -> { setupToken }, challenge({ setupToken, returnOrigin, returnPath }) -> { gatewayId, challenge,
 * state, audience } }. root: the gateway's root (what /main-server-namespace declares; localhost by default). When the
 * gateway already has an owner it returns { owned: true } and only the standing is asked.
 */
export async function prepareClaim({ username, setupCode, origin, transports, root = LOCAL_ROOT }) {
  const signer = localClaimNamespace(username, root);
  if (connectStep(await transports.gatewayIdentity()) !== 'claim') return Object.freeze({ signer, owned: true });
  const code = String(setupCode || '').trim();
  if (!code) throw new Error('SETUP_CODE_REQUIRED');
  const verified = await transports.verifyCode(code);
  if (!verified || !verified.setupToken) throw new Error('SETUP_CODE_REFUSED');
  const challenge = await transports.challenge({ setupToken: verified.setupToken, returnOrigin: new URL(origin).origin, returnPath: '/' });
  if (!challenge || !challenge.state) throw new Error('CHALLENGE_REFUSED');
  // The root the gateway's monad actually serves (/setup/challenge 'root'). A claim must be <username>.<that root>: refuse
  // here, in words, rather than let the agent sign something the monad will call foreign.
  const served = lower(challenge.root);
  if (served && served !== lower(root)) throw new Error('ROOT_NOT_SERVED:' + served);
  const operation = await claimOperation({ challenge, root });
  return Object.freeze({ signer, owned: false, setupToken: verified.setupToken, state: challenge.state, operation });
}

/** Step 2, from a click: the agent signs the prepared claim, netget commits it. transports: { agent(op), claim({ setupToken, proof }) }. */
export async function commitClaim({ prepared, transports }) {
  if (!prepared || prepared.owned) throw new Error('NOTHING_TO_CLAIM');
  const grant = await transports.agent(prepared.operation);
  const proof = claimProofV2({ grant, state: prepared.state, signer: prepared.signer });
  const result = await transports.claim({ setupToken: prepared.setupToken, proof });
  if (!result || result.ok !== true) throw new Error('CLAIM_REFUSED:' + String((result && result.message) || 'unknown'));
  return Object.freeze({ signer: prepared.signer, ownerUsername: result.ownerUsername || prepared.signer.split('.')[0] });
}

/** Step 3, from a click: the agent signs the read, netget answers the standing. transports: { agent(op), checkAuth(proof) }. */
export async function askStanding({ signer, origin, transports, root = LOCAL_ROOT }) {
  const grant = grantFor(await transports.agent(checkAuthOperation({ audience: origin, root })), signer);
  const standing = standingFrom(await transports.checkAuth(grant.proof));
  return Object.freeze({ standing, text: standingText(standing), line: doorLine(signer, new URL(origin).host) });
}

/**
 * The gateway's root for the page: what /main-server-namespace declared (entryContext's entry.namespace on the machine's
 * door), else localhost. Never guessed from the address bar of another door.
 */
export function claimRoot(entry) {
  const ns = lower(entry && entry.namespace);
  return ns && NAMESPACE.test(ns) ? ns : LOCAL_ROOT;
}

const CLAIM_ERROR_TEXT = {
  USERNAME_INVALID: 'A username is one label: lowercase letters, digits and hyphens (for example suign).',
  SETUP_CODE_REQUIRED: 'Type the install code netget printed in the terminal (netget claim).',
  SETUP_CODE_REFUSED: 'That install code was not accepted (wrong, expired or used up). Run netget claim for a new one.',
  CHALLENGE_REFUSED: 'The gateway did not open the claim. Run netget claim for a new install code.',
  AUDIENCE_REQUIRED: 'The gateway did not say which monad holds its authority.',
  SIGNER_MISMATCH: 'Your .me agent answered for a different .me than the one you typed.',
  NOTHING_TO_CLAIM: 'This gateway already has an owner.',
};

/** One sentence for a claim error (the page's refusal), or null for an unknown one. */
export function explainClaimError(error) {
  const msg = String((error && error.message) || error || '');
  if (msg.startsWith('ROOT_NOT_SERVED:')) {
    const served = msg.slice('ROOT_NOT_SERVED:'.length);
    return 'This gateway\'s monad serves "' + served + '", not localhost: a claim here would be <username>.' + served
      + '. Making it localhost means restarting that monad with ME_NAMESPACE=localhost, which changes which names are its own -- decide and rehearse it first.';
  }
  if (msg.startsWith('CLAIM_REFUSED:')) return msg.slice('CLAIM_REFUSED:'.length);
  return CLAIM_ERROR_TEXT[msg] || null;
}

// ── root/ on the machine's door: this installation's runtimes, its root's users, and creating a root (CLI only) ─────────
// (Sui, 2026-12-16) Three things, never mixed:
//   * Runtimes locales: the monads THIS installation runs (its CLI registry), each with the root it was started with.
//     Only through GET /connect/local-runtimes, signed by the agent and answered only to the gateway's owner (or the
//     explicit gateway:control:runtimes-read grant). Never /.mesh/monads: that index also carries what was merely heard of.
//   * Usuarios bajo este root: the branches of the selected root (<username>.<root>), from its monad's directory.
//     Claiming one (ana.localhost) is authority over that branch, not over the installation.
//   * Crear namespace: not from this page in this cut. A root is a separate process whose root is frozen at boot; the
//     page shows the exact CLI command and what it needs, and runs nothing (monad-control-orders.md: HTTP orders closed).

export const LOCAL_RUNTIMES_PATH = '/connect/local-runtimes';
export const RUNTIMES_READ_SCOPE = 'gateway:control:runtimes-read';

/** Whether a standing may read the installation's runtimes: the owner, or the explicit grant. Never from a name. */
export function mayReadRuntimes(standing) {
  const s = standing || {};
  return s.role === 'owner' || (Array.isArray(s.scopes) && s.scopes.includes(RUNTIMES_READ_SCOPE));
}

/** The read the agent signs for the runtimes: exactly GET /connect/local-runtimes, no query, at this door. */
export function localRuntimesOperation({ audience, root = LOCAL_ROOT, ttlMs = 60000 }) {
  return Object.freeze({ ...checkAuthOperation({ audience, root, ttlMs }), path: LOCAL_RUNTIMES_PATH });
}

const STATUSES = ['running', 'starting', 'paused', 'stopped', 'dead'];

/** The projection as the page keeps it: local-registry entries only (anything else dropped), and the derived aliases. */
export function runtimesView(answer) {
  const a = answer && typeof answer === 'object' ? answer : {};
  const localRuntimes = (Array.isArray(a.localRuntimes) ? a.localRuntimes : [])
    .filter((r) => r && r.source === 'local-registry' && NAMESPACE.test(lower(r.root)))
    .map((r) => Object.freeze({
      name: String(r.name || ''),
      root: lower(r.root),
      status: STATUSES.includes(r.status) ? r.status : 'dead',
      port: Number.isInteger(r.port) ? r.port : null,
    }));
  const d = a.derivedAliases && typeof a.derivedAliases === 'object' ? a.derivedAliases : {};
  const derived = (Array.isArray(d.names) ? d.names : []).map(lower).filter((n) => NAMESPACE.test(n));
  return Object.freeze({ localRuntimes: Object.freeze(localRuntimes), derivedAliases: Object.freeze(derived) });
}

/** From a click: the agent signs the read, netget answers the runtimes. transports: { agent(op), localRuntimes(proof) -> { status, body } }. */
export async function askLocalRuntimes({ signer, origin, transports, root = LOCAL_ROOT }) {
  const grant = grantFor(await transports.agent(localRuntimesOperation({ audience: origin, root })), signer);
  const answer = await transports.localRuntimes(grant.proof);
  if (!answer || answer.status !== 200) throw new Error('RUNTIMES_REFUSED:' + String((answer && answer.body && answer.body.error) || (answer && answer.status) || 'unknown'));
  return runtimesView(answer.body);
}

/** The branches of the selected root, from its monad's directory ({ users: [{ username }] }): <username>.<root>, sorted. */
export function usersUnderRoot(directory, root = LOCAL_ROOT) {
  const r = lower(root);
  const list = directory && Array.isArray(directory.users) ? directory.users : [];
  const names = list.map((u) => lower(u && (u.username || u.handle))).filter((u) => LABEL.test(u));
  return [...new Set(names)].sort().map((u) => Object.freeze({ username: u, namespace: u + '.' + r }));
}

export const CREATE_ROOT_REQUIREMENTS = Object.freeze([
  'Shell access to this machine (the command runs there, not from this page).',
  'A separate process: one monad per root, with its own port and state.',
  'Its root is frozen when it boots: changing it later means stopping it and starting another.',
]);

const PROCESS_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/**
 * The CLI command that would create a root, and why it may not be a good one. Pure: it runs nothing.
 * input: { name (process), namespace (root), localRuntimes, derivedAliases, host (this page's hostname) }.
 * blocked: a reason the command is not offered (derived alias of localhost, invalid, already running here); else null.
 */
export function createRootPreview({ name, namespace, localRuntimes = [], derivedAliases = [], host = '' }) {
  const ns = lower(namespace);
  const proc = lower(name);
  const warnings = [];
  let blocked = null;
  // The machine's derived names (from the runtimes answer) and this page's host when it is one (<host>.local).
  const derived = new Set(derivedAliases.map(lower).filter(Boolean));
  if (lower(host).endsWith('.local')) derived.add(lower(host));
  if (!ns || !NAMESPACE.test(ns)) blocked = 'NAMESPACE_INVALID';
  else if (ns === LOCAL_ROOT || /^127(?:\.\d{1,3}){3}$/.test(ns)) blocked = 'IS_LOCALHOST';
  else if (derived.has(ns)) blocked = 'DERIVED_ALIAS';
  else if (!proc || !PROCESS_NAME.test(proc)) blocked = 'PROCESS_NAME_INVALID';
  else if (localRuntimes.some((r) => r && lower(r.root) === ns && r.status !== 'dead' && r.status !== 'stopped')) blocked = 'ROOT_ALREADY_RUNNING';
  if (!blocked && ns.endsWith('.local')) warnings.push('*.local names are mDNS names of machines; it is probably an alias of this one, not a root.');
  if (!blocked && ns.endsWith('.' + LOCAL_ROOT)) warnings.push(ns + ' is a branch of localhost (a user), not a separate root: claim it as a user instead.');
  if (!blocked && localRuntimes.some((r) => r && lower(r.name) === proc)) warnings.push('A runtime named ' + proc + ' is already recorded here; the CLI will refuse or replace it.');
  const command = blocked ? null : 'monads start ' + proc + ' --namespace ' + ns;
  return Object.freeze({ command, blocked, warnings: Object.freeze(warnings), requirements: CREATE_ROOT_REQUIREMENTS });
}

const ROOT_ERROR_TEXT = {
  NAMESPACE_INVALID: 'A root is a DNS name: lowercase labels separated by dots.',
  IS_LOCALHOST: 'localhost is this machine\'s own root; it already exists.',
  DERIVED_ALIAS: 'That name is derived from this machine\'s hostname: an alias of localhost, not a root to create.',
  PROCESS_NAME_INVALID: 'A process name is lowercase letters, digits, - and _ (for example cleaker).',
  ROOT_ALREADY_RUNNING: 'A runtime of this installation already serves that root.',
};

/** One sentence for why a root is not offered, or null. */
export function explainRootBlock(blocked) {
  return ROOT_ERROR_TEXT[blocked] || null;
}
