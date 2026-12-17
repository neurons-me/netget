// The machine's own door signs HERE: "<username>.localhost @ 127.0.0.1" claimed and checked with NO agent window, the
// page signing as the .me the person signed in with on the card (this.gui agent/pageSigner.ts createPageSigner), against
// a DISPOSABLE monad this file starts and deletes (never the real 'netget' one). Same rig as gateway-local-claim.test.ts;
// the agent is replaced by the page signer. Proven:
//   * the page's key is derived from the signed-in .me (the same key every time; nothing stored), registered once in
//     suign.localhost's keychain by the root (the keychain's bootstrap path), and found again on a later sign-in;
//   * netget accepts the page's claim (me-proof/2) and the monad binds the gateway to suign.localhost on it;
//   * the page-signed GET /connect/check-auth answers owner, also from a NEW signer (a later sign-in, same .me);
//   * a .me whose keychain already holds another key, not held by this browser, is refused in words
//     (KEYCHAIN_HAS_OTHER_KEYS), nothing registered;
//   * the case of a gateway claimed before v2 (owner anchored with a keychain key this browser holds, no namespace recorded
//     in the claim): the page signs with THAT key once unlocked with its passphrase (KEY_LOCKED before, a wrong passphrase
//     opens nothing), and check-auth answers owner, reading the anchored namespace as <username>.<root>
//     (connectCheckAuth.ts anchoredNamespaceOf); without the root it is refused as before;
//   * the page signs only the operations the agent would (a call that is not admitted is refused before signing).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-local-claim-page-'));
process.env.NETGET_DATA_DIR = tmpDataDir;
const TEST_MONAD_NAME = 'netget-local-claim-page-test-' + process.pid + '-' + Date.now();
process.env.NETGET_MONAD_NAME = TEST_MONAD_NAME;
process.env.NETGET_MONAD_NAMESPACE = 'localhost';

const { createSetupSession, verifySetupCode, issueClaimChallenge, commitSignedClaim } =
  await import('../src/modules/NetGetX/Auth/gatewaySetupSession.ts');
const { startNetgetMonad, getGatewayRootNamespace } = await import('../src/kernel/netgetMonadProcess.ts');
const { GatewayClaimsManager, OWNER_CLAIM_SCOPES } = await import('../src/modules/NetGetX/Auth/GatewayClaimsManager.ts');
const { buildGatewayIdentityResponse } = await import('../src/modules/NetGetX/Auth/gatewayIdentityResponse.ts');
const { answerCheckAuthV2, anchoredNamespaceOf } = await import('../src/modules/NetGetX/Auth/connectCheckAuth.ts');
const { createNonceBook } = await import('../src/modules/NetGetX/Auth/meProofV2.ts');
const { deleteMonadProcess } = await import('monad.ai');
// @ts-expect-error -- the workspace build of this.me, found upwards (see _meDist.ts)
const { deriveBranchProofSeed, importEd25519SigningKey, normalizeProofMessage, signEd25519Proof } = await import((await import('./_meDist.ts')).meDistUrl());
const C = await import('../src/htmls/Netget-REACT/frontend_local/src/session/gatewayConnect.js');
const { createPageSigner, derivePageKey } = await import('../../../../packages/GUI/Typescript/src/agent/pageSigner.ts');

const GATEWAY_ID = 'local-claim-page-test-gw';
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
  checkAuth: async (proof: string) => (await answerCheckAuthV2({ header: proof, method: 'GET', path: C.CHECK_AUTH_PATH, rawQuery: '', proto: 'http', host: '127.0.0.1', origin: PAGE, mainServerName: null, claims: claims(), rootNamespace, useNonce })).body,
});

// What QRConnect hands the caller after the card's sign-in (identityConnect.ts PageSession): never a seed.
const sessionOf = (identity: { namespace: string; identityHash: string; sign(m: string): Promise<string> }) =>
  Object.freeze({ semanticNamespace: identity.namespace, identityHash: identity.identityHash, transportOrigin: origin, signPayload: (m: string) => identity.sign(m) });
const keychainOf = async (namespace: string) => ((await fetch(origin + '/api/v1/keychain/keys?namespace=' + encodeURIComponent(namespace)).then((r) => r.json())) as any).keys || [];

try {
  const suign = await claimIdentity(origin, 'suign', 'suign-secret-not-real', rootNamespace);
  const ana = await claimIdentity(origin, 'ana', 'ana-secret-not-real', rootNamespace);

  // 1. the page key: the same for the same .me, different for another; registered once, by the root.
  const k1 = await derivePageKey(sessionOf(suign));
  const k2 = await derivePageKey(sessionOf(suign));
  assert.equal(k1.publicKeyRaw, k2.publicKeyRaw, 'the same .me derives the same page key');
  assert.notEqual((await derivePageKey(sessionOf(ana))).publicKeyRaw, k1.publicKeyRaw, 'another .me, another key');
  const page = createPageSigner({ session: sessionOf(suign), origin: PAGE });
  const { keyId } = await page.ready();
  const keys = await keychainOf('suign.localhost');
  assert.equal(keys.length, 1, 'one key registered');
  assert.equal(keys[0].keyId, keyId);
  assert.equal(keys[0].publicKey, k1.publicKeyPem, 'the keychain holds the page key');
  await page.ready();
  assert.equal((await keychainOf('suign.localhost')).length, 1, 'ready() again registers nothing');

  // 2. the page signs only what the agent would.
  await assert.rejects(() => page.agent({ action: 'call', kind: 'not.admitted', namespace: 'localhost', audience: origin, method: 'POST', path: '/x', body: {}, bodyHash: '0'.repeat(64), ttlMs: 1000 } as any), /CALL_REFUSED|INVALID_OPERATION/);

  // 3. claim, signed by the page (no window): netget accepts, the monad binds the gateway to suign.localhost.
  const { code } = createSetupSession(GATEWAY_ID);
  const prepared = await C.prepareClaim({ username: 'suign', setupCode: code, origin: PAGE, transports: transports(page.agent) }) as any;
  assert.equal(prepared.owned, false);
  const done = await C.commitClaim({ prepared, transports: transports(page.agent) });
  assert.equal(done.signer, 'suign.localhost');
  const authority = await fetch(origin + '/api/v1/gateway/' + GATEWAY_ID + '/authority').then((r) => r.json()) as any;
  assert.equal(authority.record?.owner, suign.identityHash, 'the monad bound the gateway to suign.localhost on the page\'s proof');
  assert.deepEqual(claims().grants?.[suign.identityHash], OWNER_CLAIM_SCOPES);
  console.log('local-claim-page: claimed with the page\'s own signature, no agent window');

  // 4. standing, signed by the page -- also from a fresh signer (a later sign-in of the same .me: same key, found again).
  const owner = await C.askStanding({ signer: 'suign.localhost', origin: PAGE, transports: transports(page.agent) });
  assert.equal(owner.standing.role, 'owner');
  const later = createPageSigner({ session: sessionOf(suign), origin: PAGE });
  const again = await C.askStanding({ signer: 'suign.localhost', origin: PAGE, transports: transports(later.agent) });
  assert.equal(again.standing.role, 'owner', 'a later sign-in signs with the same key');
  assert.equal((await keychainOf('suign.localhost')).length, 1, 'and registers nothing new');
  console.log('local-claim-page: ' + again.line + ' -- ' + again.text);

  // 5. ana: a page key, but no standing here; and a .me whose keychain already holds another key is refused in words.
  const anaPage = createPageSigner({ session: sessionOf(ana), origin: PAGE });
  const nobody = await C.askStanding({ signer: 'ana.localhost', origin: PAGE, transports: transports(anaPage.agent) });
  assert.equal(nobody.standing.role, 'none');
  const bea = await claimIdentity(origin, 'bea', 'bea-secret-not-real', rootNamespace);
  {
    const raw = crypto.randomBytes(32);
    const { publicKey } = await importEd25519SigningKey(new Uint8Array(raw));
    const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64url');
    const nonce = crypto.randomBytes(16).toString('base64url');
    const timestamp = Date.now();
    const newKey = { publicKey: publicKeyRaw, label: 'keys.netget' };
    const signature = await bea.sign(normalizeProofMessage({ op: 'keychain-register', namespace: bea.namespace, newKey, nonce, timestamp, identityHash: bea.identityHash }));
    assert.equal((await post(origin, '/api/v1/keychain/keys', { namespace: bea.namespace, identityHash: bea.identityHash, newKey, nonce, timestamp, signature })).status, 201);
  }
  await assert.rejects(() => createPageSigner({ session: sessionOf(bea), origin: PAGE }).ready(), /KEYCHAIN_HAS_OTHER_KEYS/);
  assert.equal((await keychainOf('bea.localhost')).length, 1, 'nothing added to a keychain that already had a key');

  // 6. anchoredNamespaceOf: a recorded namespace wins; a claim from before v2 (username only) reads <username>.<root>.
  assert.equal(anchoredNamespaceOf({ namespaces: { h: 'x.localhost' }, usernames: { h: 'y' } } as any, 'h', 'localhost'), 'x.localhost');
  assert.equal(anchoredNamespaceOf({ usernames: { h: 'Bea' } } as any, 'h', 'localhost'), 'bea.localhost');
  assert.equal(anchoredNamespaceOf({ usernames: { h: 'bea' } } as any, 'h', null), null, 'no root, no guess');
  assert.equal(anchoredNamespaceOf({ usernames: { h: 'a.b' } } as any, 'h', 'localhost'), null, 'a username is one label');
  assert.equal(anchoredNamespaceOf({ usernames: {} } as any, 'h', 'localhost'), null);

  // 7. the real-world case: a gateway claimed before v2 by cara with a keychain key this browser holds (the Keys page's
  // local vault), anchored as that key, and no namespace recorded. The page signs with that key once unlocked.
  const cara = await claimIdentity(origin, 'cara', 'cara-secret-not-real', rootNamespace);
  const caraSeed = crypto.randomBytes(32);
  const caraPair = await importEd25519SigningKey(new Uint8Array(caraSeed));
  const caraRaw = Buffer.from(await crypto.subtle.exportKey('raw', caraPair.publicKey)).toString('base64url');
  let caraKeyId = '';
  {
    const nonce = crypto.randomBytes(16).toString('base64url');
    const timestamp = Date.now();
    const newKey = { publicKey: caraRaw, label: 'netgetClaimTest', admin: true };
    const signature = await cara.sign(normalizeProofMessage({ op: 'keychain-register', namespace: cara.namespace, newKey, nonce, timestamp, identityHash: cara.identityHash }));
    const res = await post(origin, '/api/v1/keychain/keys', { namespace: cara.namespace, identityHash: cara.identityHash, newKey, nonce, timestamp, signature });
    assert.equal(res.status, 201);
    caraKeyId = res.json.key.keyId;
  }
  // this browser's vault, in memory: the entry by keyId, locked until its passphrase
  const unlocked = new Set<string>();
  const vault = {
    find: (ns: string, keyId: string) => (ns === 'cara.localhost' && keyId === caraKeyId ? { publicKeyRaw: caraRaw } : null),
    isUnlocked: (ns: string, raw: string) => unlocked.has(ns + ':' + raw),
    // like the real vault (localIdentityVault): a passphrase that does not open the envelope throws
    unlock: async (ns: string, raw: string, passphrase: string) => { if (passphrase !== 'cara-passphrase') throw new Error('Unable to unlock identity root'); unlocked.add(ns + ':' + raw); return true; },
    sign: async (ns: string, raw: string, bytes: string) => {
      if (!unlocked.has(ns + ':' + raw)) throw new Error('LOCAL_KEY_LOCKED');
      return signEd25519Proof(caraPair.privateKey, bytes);
    },
  };
  const oldClaims = { gatewayId: 'old', owner: cara.identityHash, admins: { [cara.identityHash]: true }, grants: { [cara.identityHash]: OWNER_CLAIM_SCOPES }, pubkeys: { [cara.identityHash]: caraRaw }, usernames: { [cara.identityHash]: 'cara' } } as any;
  const oldNonce = createNonceBook();
  const checkOld = async (proof: string, root: string | null) => (await answerCheckAuthV2({ header: proof, method: 'GET', path: C.CHECK_AUTH_PATH, rawQuery: '', proto: 'http', host: '127.0.0.1', origin: PAGE, mainServerName: null, claims: oldClaims, rootNamespace: root, useNonce: oldNonce })).body as any;
  const caraPage = createPageSigner({ session: sessionOf(cara), origin: PAGE, localKeys: vault });
  await assert.rejects(() => caraPage.ready(), (e: any) => e.reason === 'KEY_LOCKED' && e.key?.label === 'netgetClaimTest', 'held but locked: asks for its passphrase');
  assert.equal(await caraPage.unlock('wrong'), false, 'a wrong passphrase opens nothing');
  assert.equal(await caraPage.unlock('cara-passphrase'), true);
  assert.equal((await caraPage.ready()).keyId, caraKeyId, 'the page signs with the key the gateway anchored');
  assert.equal((await keychainOf('cara.localhost')).length, 1, 'no page key registered beside it');
  const old = await C.askStanding({ signer: 'cara.localhost', origin: PAGE, transports: { ...transports(caraPage.agent), checkAuth: (proof: string) => checkOld(proof, rootNamespace) } });
  assert.equal(old.standing.role, 'owner', 'owner of a gateway claimed before v2');
  const refused = await checkOld((await caraPage.agent(C.checkAuthOperation({ audience: PAGE }))).proof, null);
  assert.equal(refused.error, 'V2_NAMESPACE_MISMATCH', 'without the root the old claim names no namespace, as before');
  console.log('local-claim-page: gateway claimed before v2 -> ' + old.text);
} finally {
  await deleteMonadProcess(TEST_MONAD_NAME).catch(() => {});
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
}
console.log('gateway-local-claim-page: ok');
