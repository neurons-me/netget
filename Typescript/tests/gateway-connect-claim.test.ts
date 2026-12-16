// "Connect your .me" end to end on netget's side, against a DISPOSABLE monad this file starts and deletes (never the
// real 'netget' one; NETGET_MONAD_NAME and NETGET_DATA_DIR are set before any import, as in gateway-setup-session.test.ts).
//
// The agent is played here by a device key registered in the identity's keychain (the key the agent keeps at
// <that .me>.keys.netget); it never leaves this file's closure. What netget builds and sends comes from
// session/gatewayConnect.js: the public identity, the claim fields, the proof. Proven:
//   * unowned (/gateway-identity bootstrapped false) -> claim; the claim built by gatewayConnect is accepted by the real
//     commitSignedClaim and re-verified by the monad's gateway authority;
//   * owned -> check-auth; the standing from the snapshot the signed /check-auth answers from (lua/handlers/auth.lua
//     isOwner/isAdmin/scopes) is owner for the claimant and "recognized" for another identity (no admin), whose own
//     claim is refused;
//   * the signer is the namespace the QR shows (edited), and nothing private crosses.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-gateway-connect-'));
process.env.NETGET_DATA_DIR = tmpDataDir;
const TEST_MONAD_NAME = `netget-connect-test-${process.pid}-${Date.now()}`;
process.env.NETGET_MONAD_NAME = TEST_MONAD_NAME;

const { createSetupSession, verifySetupCode, issueClaimChallenge, commitSignedClaim } =
  await import('../src/modules/NetGetX/Auth/gatewaySetupSession.ts');
const { startNetgetMonad, getGatewayRootNamespace } = await import('../src/kernel/netgetMonadProcess.ts');
const { GatewayClaimsManager } = await import('../src/modules/NetGetX/Auth/GatewayClaimsManager.ts');
const { buildGatewayIdentityResponse } = await import('../src/modules/NetGetX/Auth/gatewayIdentityResponse.ts');
const { deleteMonadProcess } = await import('monad.ai');
// @ts-expect-error -- the workspace build of this.me, found upwards (see _meDist.ts)
const { deriveBranchProofSeed, importEd25519SigningKey, normalizeProofMessage, signEd25519Proof } = await import((await import('./_meDist.ts')).meDistUrl());
const C = await import('../src/htmls/Netget-REACT/frontend_local/src/session/gatewayConnect.js');

const GATEWAY_ID = 'connect-test-gw';
const ARRIVAL = { scheme: 'http', port: 80 } as any;
const MACHINE = { hostname: 'connect-test', ip: '127.0.0.1' };

async function post(origin: string, urlPath: string, body: unknown) {
  const res = await fetch(`${origin}${urlPath}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}

async function claimIdentity(origin: string, username: string, secret: string, rootNamespace: string) {
  const namespace = `${username}.${rootNamespace}`;
  const identityHash = crypto.createHash('sha256').update(`connect-test:${username}`).digest('hex');   // the 64-hex shape a real identity has
  const { privateKey, publicKey } = await importEd25519SigningKey(await deriveBranchProofSeed(secret, username));
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64url');
  const timestamp = Date.now();
  const message = normalizeProofMessage({ identityHash, expression: username, namespace, rootNamespace, challenge: null, timestamp });
  const res = await post(origin, '/', { operation: 'claim', namespace, secret, identityHash, proof: { message, signature: await signEd25519Proof(privateKey, message), publicKey: publicKeyRaw, timestamp } });
  if (res.status !== 201) throw new Error(`setup: claim ${res.status} ${JSON.stringify(res.json)}`);
  return { namespace, identityHash, sign: (m: string) => signEd25519Proof(privateKey, m) };
}

// The agent: a key generated here, registered in the identity's keychain; only its public half and signatures leave.
async function agentKey(origin: string, identity: { namespace: string; identityHash: string; sign(m: string): Promise<string> }) {
  const raw = crypto.randomBytes(32);
  const { privateKey, publicKey } = await importEd25519SigningKey(new Uint8Array(raw));
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64url');
  const nonce = crypto.randomBytes(16).toString('base64url');
  const timestamp = Date.now();
  const newKey = { publicKey: publicKeyRaw, label: 'keys.netget' };
  const signature = await identity.sign(normalizeProofMessage({ op: 'keychain-register', namespace: identity.namespace, newKey, nonce, timestamp, identityHash: identity.identityHash }));
  const res = await post(origin, '/api/v1/keychain/keys', { namespace: identity.namespace, identityHash: identity.identityHash, newKey, nonce, timestamp, signature });
  if (res.status !== 201) throw new Error(`setup: keychain ${res.status} ${JSON.stringify(res.json)}`);
  return {
    // what the agent hands back to 127.0.0.1 after the person approves: public identity only
    connection: { namespace: identity.namespace, identityHash: identity.identityHash, keyId: res.json.key.keyId as string, monad: origin, openedAt: Date.now() },
    sign: (fields: Record<string, unknown>) => signEd25519Proof(privateKey, normalizeProofMessage(fields)),
    secretBytes: raw,
  };
}

// What lua/handlers/auth.lua check_auth answers for an identity me_sig.lua verified, from the same snapshot.
function checkAuthAnswer(identityHash: string) {
  const claims = new GatewayClaimsManager().read() as any;
  return {
    authenticated: true, identityHash,
    isOwner: claims?.owner === identityHash,
    isAdmin: Boolean(claims?.admins && claims.admins[identityHash] === true),
    scopes: (claims?.grants && claims.grants[identityHash]) || [],
    gatewayId: claims?.gatewayId || '',
  };
}

const started = await startNetgetMonad();
assert.ok(started.running, `the disposable monad must start: ${started.message}`);
const origin = started.origin;
const rootNamespace = getGatewayRootNamespace();
{
  const dir = path.join(tmpDataDir, 'runtime');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'apps.json'), JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), apps: {
    'test-surface': { id: 'test-surface', name: 'test-surface', host: '127.0.0.1', port: 0, lastSeenMs: Date.now(), ttlMs: 45_000, trust: 'owner', metadata: { namespace: rootNamespace, endpoint: origin }, tags: [] },
  } }), 'utf8');
}

try {
  const alice = await claimIdentity(origin, 'alice', 'alice-secret-not-real', rootNamespace);
  const bob = await claimIdentity(origin, 'bob', 'bob-secret-not-real', rootNamespace);
  const aliceAgent = await agentKey(origin, alice);
  const bobAgent = await agentKey(origin, bob);

  // The QR shows the edited namespace: that is the signer, and the agent must answer for it.
  const signer = C.signerNamespace({ edited: alice.namespace, entry: { namespace: 'localhost' } });
  assert.equal(signer, alice.namespace);
  assert.equal(C.signerKeyPath(signer), `${alice.namespace}.keys.netget`);
  const aliceId = C.publicIdentity(aliceAgent.connection);
  assert.equal(C.sameSigner(aliceId, signer), true);
  assert.throws(() => C.publicIdentity({ ...aliceAgent.connection, seed: 'x' }), /NOT_PUBLIC/, 'a seed from the agent is refused');

  // Unowned -> claim.
  assert.equal(C.connectStep(buildGatewayIdentityResponse(new GatewayClaimsManager().read() as any, ARRIVAL, MACHINE)), 'claim');
  const { code } = createSetupSession(GATEWAY_ID);
  const { setupToken } = verifySetupCode(code) as { ok: true; setupToken: string };
  const issued = issueClaimChallenge(setupToken, 'http://127.0.0.1', '/') as { ok: true; challenge: string; state: string; gatewayId?: string };
  assert.ok(issued.ok, JSON.stringify(issued));
  const fields = C.claimFields({ challenge: { gatewayId: GATEWAY_ID, challenge: issued.challenge }, identity: aliceId, timestamp: Date.now() });
  const proof = C.claimProof({ fields, signature: await aliceAgent.sign(fields), state: issued.state });
  // nothing private on the wire
  const wire = JSON.stringify({ setupToken: 'redacted', proof });
  for (const enc of ['hex', 'base64', 'base64url'] as const) assert.ok(!wire.includes(aliceAgent.secretBytes.toString(enc)), `no key material on the wire (${enc})`);
  assert.deepEqual(Object.keys(proof).sort(), ['identityHash', 'keyId', 'namespace', 'signature', 'state', 'timestamp']);
  const committed = await commitSignedClaim(setupToken, proof as any);
  assert.equal(committed.ok, true, (committed as any).message);

  // Owned -> check-auth; the standing.
  const after = buildGatewayIdentityResponse(new GatewayClaimsManager().read() as any, ARRIVAL, MACHINE);
  assert.equal(after.bootstrapped, true);
  assert.equal(C.connectStep(after), 'check-auth');
  const owner = C.standingFrom(checkAuthAnswer(alice.identityHash));
  assert.equal(owner.role, 'owner', 'the claimant is the owner');
  assert.deepEqual(owner.scopes, (new GatewayClaimsManager().read() as any)?.grants?.[alice.identityHash] || [], 'the scopes are the grants the snapshot holds for it');
  console.log('owner standing:', C.standingText(owner));
  const other = C.standingFrom(checkAuthAnswer(bob.identityHash));
  assert.equal(other.role, 'recognized', 'another .me: recognized, no admin role');
  assert.deepEqual(other.scopes, []);
  assert.equal(C.standingFrom({ authenticated: false }).role, 'none', 'an unverified proof: none');

  // A non-admin cannot claim an owned gateway.
  {
    const { code: c2 } = createSetupSession(GATEWAY_ID);
    const { setupToken: t2 } = verifySetupCode(c2) as { ok: true; setupToken: string };
    const i2 = issueClaimChallenge(t2, 'http://127.0.0.1', '/') as { ok: true; challenge: string; state: string };
    const bobId = C.publicIdentity(bobAgent.connection);
    const f2 = C.claimFields({ challenge: { gatewayId: GATEWAY_ID, challenge: i2.challenge }, identity: bobId, timestamp: Date.now() });
    const r2 = await commitSignedClaim(t2, C.claimProof({ fields: f2, signature: await bobAgent.sign(f2), state: i2.state }) as any);
    assert.equal(r2.ok, false, 'bob is refused');
    assert.equal(C.standingFrom(checkAuthAnswer(bob.identityHash)).role, 'recognized', 'and stays without a role');
  }
} finally {
  await deleteMonadProcess(TEST_MONAD_NAME).catch(() => {});
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
}
console.log('gateway-connect-claim: ok');
