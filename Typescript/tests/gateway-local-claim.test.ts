// "<username>.localhost @ 127.0.0.1" end to end on netget's side, against a DISPOSABLE monad this file starts and deletes
// (never the real 'netget' one; NETGET_DATA_DIR / NETGET_MONAD_NAME / NETGET_MONAD_NAMESPACE are set before any import).
//
// The identity agent is played by a key registered in suign.localhost's keychain as keys.netget (one key per .me). It
// signs exactly what this.gui's agent signs (packages/GUI/Typescript/src/agent/protocol.ts buildCallFields /
// buildReadFields, "me-proof/2\n" + canonical JSON); the page's half is session/gatewayConnect.js. Proven:
//   * owner = suign.localhost passes the installation guard (monad isNamespaceLocalToThisInstallation; root localhost);
//   * netget accepts the agent's claim (v2) only when it binds what the v1 claim bound, and refuses every variant that
//     does not, before anything is forwarded or written;
//   * a v2 claim that netget accepts is forwarded as signed and the monad verifies it on its own at bootstrap
//     (monad.ai after 3.0.2: gatewayAuthority.ts bootstrapGatewayAuthorityV2) -- the gateway is bound on the v2 path,
//     with no v1 fallback; this needs the monad under test to be that code (tests/_monadUnderTest.mjs, package.json test:local-claim:monad-repo);
//   * after a claim the owner holds OWNER_CLAIM_SCOPES, logs-read included;
//   * the agent-signed GET /connect/check-auth answers owner for suign.localhost and nothing for an unanchored .me.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-local-claim-'));
process.env.NETGET_DATA_DIR = tmpDataDir;
const TEST_MONAD_NAME = 'netget-local-claim-test-' + process.pid + '-' + Date.now();
process.env.NETGET_MONAD_NAME = TEST_MONAD_NAME;
process.env.NETGET_MONAD_NAMESPACE = 'localhost';

const { createSetupSession, verifySetupCode, issueClaimChallenge, commitSignedClaim } =
  await import('../src/modules/NetGetX/Auth/gatewaySetupSession.ts');
const { startNetgetMonad, getGatewayRootNamespace } = await import('../src/kernel/netgetMonadProcess.ts');
const { GatewayClaimsManager, OWNER_CLAIM_SCOPES } = await import('../src/modules/NetGetX/Auth/GatewayClaimsManager.ts');
const { buildGatewayIdentityResponse } = await import('../src/modules/NetGetX/Auth/gatewayIdentityResponse.ts');
const { answerCheckAuthV2 } = await import('../src/modules/NetGetX/Auth/connectCheckAuth.ts');
const { createNonceBook } = await import('../src/modules/NetGetX/Auth/meProofV2.ts');
const { deleteMonadProcess } = await import('monad.ai');
// @ts-expect-error -- the workspace build of this.me, found upwards (see _meDist.ts)
const { deriveBranchProofSeed, importEd25519SigningKey, normalizeProofMessage, signEd25519Proof } = await import((await import('./_meDist.ts')).meDistUrl());
const C = await import('../src/htmls/Netget-REACT/frontend_local/src/session/gatewayConnect.js');
const P = await import('../../../../packages/GUI/Typescript/src/agent/protocol.ts');

const GATEWAY_ID = 'local-claim-test-gw';
const PAGE = 'http://127.0.0.1';
const ARRIVAL = { scheme: 'http', port: 80 } as any;
const MACHINE = { hostname: 'local-claim-test', ip: '127.0.0.1' };

async function post(origin: string, urlPath: string, body: unknown) {
  const res = await fetch(origin + urlPath, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}

async function claimIdentity(origin: string, username: string, secret: string, rootNamespace: string) {
  const namespace = username + '.' + rootNamespace;
  const identityHash = crypto.createHash('sha256').update('local-claim-test:' + username).digest('hex');
  const { privateKey, publicKey } = await importEd25519SigningKey(await deriveBranchProofSeed(secret, username));
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64url');
  const timestamp = Date.now();
  const message = normalizeProofMessage({ identityHash, expression: username, namespace, rootNamespace, challenge: null, timestamp });
  const res = await post(origin, '/', { operation: 'claim', namespace, secret, identityHash, proof: { message, signature: await signEd25519Proof(privateKey, message), publicKey: publicKeyRaw, timestamp } });
  if (res.status !== 201) throw new Error('setup: claim ' + res.status + ' ' + JSON.stringify(res.json));
  return { namespace, identityHash, sign: (m: string) => signEd25519Proof(privateKey, m) };
}

// The identity agent: keys.netget registered in the .me's keychain; it signs me-proof/2 for the operations it is asked.
async function agentFor(origin: string, identity: { namespace: string; identityHash: string; sign(m: string): Promise<string> }) {
  const raw = crypto.randomBytes(32);
  const { privateKey, publicKey } = await importEd25519SigningKey(new Uint8Array(raw));
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64url');
  const nonce = crypto.randomBytes(16).toString('base64url');
  const timestamp = Date.now();
  const newKey = { publicKey: publicKeyRaw, label: 'keys.netget' };
  const signature = await identity.sign(normalizeProofMessage({ op: 'keychain-register', namespace: identity.namespace, newKey, nonce, timestamp, identityHash: identity.identityHash }));
  const res = await post(origin, '/api/v1/keychain/keys', { namespace: identity.namespace, identityHash: identity.identityHash, newKey, nonce, timestamp, signature });
  if (res.status !== 201) throw new Error('setup: keychain ' + res.status + ' ' + JSON.stringify(res.json));
  const keyId = res.json.key.keyId as string;
  const signBytes = async (bytes: string) => Buffer.from(await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, new TextEncoder().encode(bytes))).toString('base64url');
  const grantOf = async (fields: Record<string, unknown>) => {
    const bytes = P.buildV2Bytes(fields as any);
    return { proof: P.base64url(JSON.stringify({ bytes, signature: await signBytes(bytes) })), identity: { namespace: identity.namespace, identityHash: identity.identityHash, keyId } };
  };
  const nonceNow = () => crypto.randomBytes(16).toString('base64url');
  return {
    keyId,
    secretBytes: raw,
    // what the agent answers after the person approves: this.gui's exact field builders
    agent: async (op: any, over: Record<string, unknown> = {}) => {
      const base = op.action === 'call'
        ? P.buildCallFields({ operation: op, requestingOrigin: PAGE, identityHash: identity.identityHash, keyId, identityNamespace: identity.namespace, nonce: nonceNow(), issuedAt: Date.now() })
        : P.buildReadFields({ operation: op, requestingOrigin: PAGE, identityHash: identity.identityHash, keyId, nonce: nonceNow(), issuedAt: Date.now() });
      return grantOf({ ...base, ...over });
    },
    signV1: (fields: Record<string, unknown>) => signEd25519Proof(privateKey, normalizeProofMessage(fields)),
  };
}

const started = await startNetgetMonad();
assert.ok(started.running, 'the disposable monad must start: ' + started.message);
const origin = started.origin;
const rootNamespace = getGatewayRootNamespace();
assert.equal(rootNamespace, 'localhost', 'the disposable gateway\'s root is localhost');
{
  const dir = path.join(tmpDataDir, 'runtime');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'apps.json'), JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), apps: {
    'test-surface': { id: 'test-surface', name: 'test-surface', host: '127.0.0.1', port: 0, lastSeenMs: Date.now(), ttlMs: 45_000, trust: 'owner', metadata: { namespace: rootNamespace, endpoint: origin }, tags: [] },
  } }), 'utf8');
}

const claims = () => new GatewayClaimsManager(GATEWAY_ID, { ledger: false }).read() as any;
const useNonce = createNonceBook();
// The page's transports, in process: the same functions the /setup/* routes and GET /connect/check-auth call.
const transports = (agent: (op: any) => Promise<any>) => ({
  gatewayIdentity: async () => buildGatewayIdentityResponse(claims(), ARRIVAL, MACHINE),
  verifyCode: async (code: string) => verifySetupCode(code),
  challenge: async ({ setupToken, returnOrigin, returnPath }: any) => ({ ...(issueClaimChallenge(setupToken, returnOrigin, returnPath) as any), audience: origin }),
  agent,
  claim: async ({ setupToken, proof }: any) => commitSignedClaim(setupToken, proof),
  checkAuth: async (proof: string) => (await answerCheckAuthV2({ header: proof, method: 'GET', path: C.CHECK_AUTH_PATH, rawQuery: '', proto: 'http', host: '127.0.0.1', origin: PAGE, mainServerName: null, claims: claims(), useNonce })).body,
});

try {
  const suign = await claimIdentity(origin, 'suign', 'suign-secret-not-real', rootNamespace);
  const ana = await claimIdentity(origin, 'ana', 'ana-secret-not-real', rootNamespace);
  assert.equal(suign.namespace, 'suign.localhost');
  const suignAgent = await agentFor(origin, suign);
  const anaAgent = await agentFor(origin, ana);

  // 1. prepare (network only): the username becomes suign.localhost; the install code opens the session.
  const { code } = createSetupSession(GATEWAY_ID);
  const prepared = await C.prepareClaim({ username: 'suign', setupCode: code, origin: PAGE, transports: transports(suignAgent.agent) }) as any;
  assert.equal(prepared.owned, false, 'unowned: a claim');
  assert.equal(prepared.signer, 'suign.localhost');
  assert.equal(prepared.operation.kind, 'netget.gateway.bootstrap');
  assert.equal(prepared.operation.audience, new URL(origin).origin);
  await assert.rejects(() => C.prepareClaim({ username: 'suign', setupCode: '', origin: PAGE, transports: transports(suignAgent.agent) }), /SETUP_CODE_REQUIRED/);

  // 2. netget refuses every agent claim that does not bind what v1 bound -- before forwarding anything.
  const commit = (proof: any) => commitSignedClaim(prepared.setupToken, proof);
  const v2 = async (over: Record<string, unknown>, agent = suignAgent) => ({ state: prepared.state, v2: (await agent.agent(prepared.operation, over)).proof });
  const refusedWith = async (proof: any, re: RegExp, why: string) => {
    const r = await commit(proof);
    assert.equal(r.ok, false, why);
    assert.match((r as any).message, re, why + ': ' + (r as any).message);
  };
  await refusedWith(await v2({ audience: 'http://127.0.0.1:1' }), /V2_DOMAIN_MISMATCH/, 'signed for another authority');
  await refusedWith(await v2({ origin: 'http://evil.localhost' }), /V2_ORIGIN_MISMATCH/, 'signed for another page');
  await refusedWith(await v2({ bodyHash: P.EMPTY_BODY_SHA256 }), /V2_BODY_MISMATCH/, 'another body (gatewayId/challenge)');
  await refusedWith(await v2({ path: '/api/v1/gateway/other/bootstrap' }), /V2_PATH_MISMATCH/, 'another gateway');
  await refusedWith(await v2({ expiresAt: Date.now() + 60 * 60_000 }), /V2_LIFETIME_TOO_LONG/, 'an approval that lasts an hour');
  await refusedWith(await v2({ issuedAt: Date.now() - 10 * 60_000, expiresAt: Date.now() - 60_000 }), /V2_EXPIRED/, 'expired');
  await refusedWith(await v2({ nonce: 'short' }), /V2_NONCE_INVALID/, 'no real nonce');
  await refusedWith(await v2({ keyId: anaAgent.keyId }), /key|claim|Signature/i, 'another .me\'s key named as the signer');
  await refusedWith({ ...(await v2({})), identityHash: ana.identityHash }, /do not match what the agent signed/, 'a plain field that disagrees with the signed bytes');
  {
    // the right shape, signed by a key that is not suign's keys.netget
    const forged = await anaAgent.agent(prepared.operation, { namespace: suign.namespace, identityHash: suign.identityHash, keyId: suignAgent.keyId });
    await refusedWith({ state: prepared.state, v2: forged.proof }, /Signature verification failed/, 'signed by another key');
  }
  await refusedWith({ state: 'wrong', v2: (await v2({})).v2 }, /does not match the setup attempt/, 'another attempt\'s state');
  assert.equal(claims()?.owner ?? null, null, 'nothing was written by any refused claim');

  // 3. the claim the agent really signed: netget accepts it and forwards it as signed (X-Me-Proof, the canonical body
  // its bodyHash covers); the monad verifies me-proof/2 at bootstrap on its own and binds the gateway. No v1 fallback.
  const done = await C.commitClaim({ prepared, transports: transports(suignAgent.agent) });
  assert.equal(done.signer, 'suign.localhost');
  // The monad's own canonical record, read straight from it (not netget's cache, which also fills owner scopes):
  const authority = await fetch(origin + '/api/v1/gateway/' + GATEWAY_ID + '/authority').then((r) => r.json()) as any;
  assert.equal(authority.record?.owner, suign.identityHash, 'the monad bound the gateway to suign.localhost on the v2 proof');
  assert.equal(authority.record?.namespaces?.[suign.identityHash], 'suign.localhost');
  assert.deepEqual(authority.record?.grants?.[suign.identityHash], OWNER_CLAIM_SCOPES, 'the monad itself wrote the owner scopes (not [])');
  console.log('local-claim: the monad verified the agent\'s me-proof/2 at bootstrap and wrote the owner with its scopes');

  // 4. the owner, its namespace and its grants.
  const snap = claims();
  assert.equal(snap.owner, suign.identityHash, 'suign.localhost owns the gateway');
  assert.equal(snap.namespaces?.[suign.identityHash], 'suign.localhost', 'anchored with its namespace');
  assert.deepEqual(snap.grants?.[suign.identityHash], OWNER_CLAIM_SCOPES, 'the owner holds the claim scopes (they were empty before)');
  assert.ok(snap.grants[suign.identityHash].includes('gateway:control:logs-read'), 'logs-read included');
  assert.equal(C.connectStep(buildGatewayIdentityResponse(snap, ARRIVAL, MACHINE)), 'check-auth', 'owned: now only the standing');
  const again = await C.prepareClaim({ username: 'suign', setupCode: '', origin: PAGE, transports: transports(suignAgent.agent) }) as any;
  assert.equal(again.owned, true, 'an owned gateway asks for no install code');

  // 5. the standing, signed by the agent (GET /connect/check-auth).
  const owner = await C.askStanding({ signer: 'suign.localhost', origin: PAGE, transports: transports(suignAgent.agent) });
  assert.equal(owner.standing.role, 'owner');
  assert.equal(owner.standing.logs, true);
  assert.equal(owner.line, 'suign.localhost @ 127.0.0.1');
  console.log('local-claim: ' + owner.line + ' -- ' + owner.text);
  const nobody = await C.askStanding({ signer: 'ana.localhost', origin: PAGE, transports: transports(anaAgent.agent) });
  assert.equal(nobody.standing.role, 'none', 'ana.localhost holds no anchored key here: nothing');
  await assert.rejects(() => C.askStanding({ signer: 'suign.localhost', origin: PAGE, transports: transports(anaAgent.agent) }), /SIGNER_MISMATCH/, 'the agent answered for another .me');
  // nothing private crossed: the agents' key material never appears in anything the page sent
  const wire = JSON.stringify(await v2({}));
  for (const enc of ['hex', 'base64', 'base64url'] as const) assert.ok(!wire.includes(suignAgent.secretBytes.toString(enc)), 'no key material on the wire (' + enc + ')');
} finally {
  await deleteMonadProcess(TEST_MONAD_NAME).catch(() => {});
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
}
console.log('gateway-local-claim: ok');
