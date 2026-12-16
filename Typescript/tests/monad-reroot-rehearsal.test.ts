// REHEARSAL, disposable only: what changes when a monad whose root is its HOSTNAME (no ME_NAMESPACE, as Sui's real monad
// runs today: root suis-macbook-air.local) and that already holds data is restarted with ME_NAMESPACE=localhost.
//
// Everything here is temporary: MONADS_HOME, NETGET_DATA_DIR and the monad name are fresh directories/names this file
// creates and deletes. It never reads or touches ~/.monad, ~/.get or any running monad. The same SEED is kept across the
// restart (a real monad keeps its stored SEED in env.json), so the only thing that changes is the root.
//
// Run: npx tsx tests/monad-reroot-rehearsal.test.ts   (npm run test:reroot-rehearsal)
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-reroot-rehearsal-'));
process.env.MONADS_HOME = path.join(tmp, 'monads');
process.env.NETGET_DATA_DIR = path.join(tmp, 'netget');
const NAME = 'reroot-rehearsal-' + process.pid + '-' + Date.now();
process.env.NETGET_MONAD_NAME = NAME;
const HOST_ROOT = 'rehearsal-mac.local';          // stands for suis-macbook-air.local
process.env.NETGET_MONAD_NAMESPACE = HOST_ROOT;
// The machine's hostname as the monad under test sees it (monad.ai kernel/manager.ts getDerivedRootNamespaces reads
// MONAD_MACHINE_HOSTNAME before os.hostname()), so this box plays a Mac named rehearsal-mac.local.
process.env.MONAD_MACHINE_HOSTNAME = HOST_ROOT;
process.env.NETGET_GATEWAY_SEED = 'reroot-rehearsal-seed-' + crypto.randomBytes(8).toString('hex');   // kept across the restart

const { createSetupSession, verifySetupCode, issueClaimChallenge, commitSignedClaim } = await import('../src/modules/NetGetX/Auth/gatewaySetupSession.ts');
const { startNetgetMonad, stopNetgetMonad } = await import('../src/kernel/netgetMonadProcess.ts');
const { fetchKeychainKey } = await import('../src/modules/NetGetX/Auth/keychainKeyVerification.ts');
const { resolveSurface } = await import('../src/kernel/topologyResolver.ts');
const { deleteMonadProcess } = await import('monad.ai');
// @ts-expect-error -- the workspace build of this.me, found upwards (see _meDist.ts)
const { deriveBranchProofSeed, importEd25519SigningKey, normalizeProofMessage, signEd25519Proof } = await import((await import('./_meDist.ts')).meDistUrl());
const C = await import('../src/htmls/Netget-REACT/frontend_local/src/session/gatewayConnect.js');

async function post(origin: string, p: string, body: unknown) {
  const res = await fetch(origin + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => null)) as any };
}
async function claimIdentity(origin: string, username: string, root: string, as: string = username) {
  const namespace = username + '.' + root;
  const identityHash = crypto.createHash('sha256').update('reroot:' + as).digest('hex');
  const { privateKey, publicKey } = await importEd25519SigningKey(await deriveBranchProofSeed(as + '-secret-not-real', username));
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64url');
  const timestamp = Date.now();
  const message = normalizeProofMessage({ identityHash, expression: username, namespace, rootNamespace: root, challenge: null, timestamp });
  const res = await post(origin, '/', { operation: 'claim', namespace, secret: as + '-secret-not-real', identityHash, proof: { message, signature: await signEd25519Proof(privateKey, message), publicKey: publicKeyRaw, timestamp } });
  return { status: res.status, error: res.json?.error ?? res.json?.target?.error ?? null, namespace, identityHash, sign: (m: string) => signEd25519Proof(privateKey, m) };
}
async function netgetKey(origin: string, id: { namespace: string; identityHash: string; sign(m: string): Promise<string> }) {
  const { privateKey, publicKey } = await importEd25519SigningKey(new Uint8Array(crypto.randomBytes(32)));
  const newKey = { publicKey: Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64url'), label: 'keys.netget' };
  const nonce = crypto.randomBytes(16).toString('base64url');
  const timestamp = Date.now();
  const signature = await id.sign(normalizeProofMessage({ op: 'keychain-register', namespace: id.namespace, newKey, nonce, timestamp, identityHash: id.identityHash }));
  const res = await post(origin, '/api/v1/keychain/keys', { namespace: id.namespace, identityHash: id.identityHash, newKey, nonce, timestamp, signature });
  assert.equal(res.status, 201, 'keychain: ' + JSON.stringify(res.json));
  return { keyId: res.json.key.keyId as string, signV1: (f: Record<string, unknown>) => signEd25519Proof(privateKey, normalizeProofMessage(f)) };
}
function writeApps(origin: string, roots: string[], aliases: string[] = []) {
  const dir = path.join(process.env.NETGET_DATA_DIR!, 'runtime');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'apps.json'), JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), apps: {
    ...Object.fromEntries(roots.map((root, i) => ['s' + i, { id: 's' + i, name: 's' + i, host: '127.0.0.1', port: 0, lastSeenMs: Date.now(), ttlMs: 45_000, trust: 'owner', metadata: { namespace: root, endpoint: origin, aliases }, tags: [] }])),
  } }), 'utf8');
}
async function claimGateway(gatewayId: string, id: { namespace: string; identityHash: string }, key: { keyId: string; signV1(f: Record<string, unknown>): Promise<string> }) {
  const { code } = createSetupSession(gatewayId);
  const { setupToken } = verifySetupCode(code) as { ok: true; setupToken: string };
  const issued = issueClaimChallenge(setupToken, 'http://127.0.0.1', '/') as { ok: true; challenge: string; state: string };
  const fields = C.claimFields({ challenge: { gatewayId, challenge: issued.challenge }, identity: C.publicIdentity({ namespace: id.namespace, identityHash: id.identityHash, keyId: key.keyId }), timestamp: Date.now() });
  return commitSignedClaim(setupToken, C.claimProof({ fields, signature: await key.signV1(fields), state: issued.state }) as any);
}
async function authority(origin: string, gatewayId: string) {
  const res = await fetch(origin + '/api/v1/gateway/' + encodeURIComponent(gatewayId) + '/authority');
  const body = await res.json().catch(() => null) as any;
  return body?.record ? { owner: body.record.owner, namespaces: body.record.namespaces } : null;
}

const findings: Record<string, unknown> = {};
const GW = 'rehearsal-gw';
try {
  // ── before: root = the hostname, with data ───────────────────────────────────────────────────────────────────────
  let started = await startNetgetMonad();
  assert.ok(started.running, started.message);
  // Both names point at the same monad, as on a machine where netget assumes localhost but the monad runs the hostname root.
  writeApps(started.origin, [HOST_ROOT, 'localhost']);
  const alice = await claimIdentity(started.origin, 'alice', HOST_ROOT);
  assert.equal(alice.status, 201, 'alice.' + HOST_ROOT + ' is claimed under the hostname root');
  const aliceKey = await netgetKey(started.origin, alice);
  const aliceGw = await claimGateway(GW, alice, aliceKey);
  assert.equal(aliceGw.ok, true, 'alice.' + HOST_ROOT + ' owns the gateway: ' + (aliceGw as any).message);
  const suignBefore = await claimIdentity(started.origin, 'probe', 'localhost');
  findings.before = {
    root: HOST_ROOT,
    'claim alice.<host>': alice.status,
    'gateway owner': (await authority(started.origin, GW))?.namespaces,
    'claim probe.localhost (a handle under localhost)': suignBefore.status + ' ' + suignBefore.error,
  };
  if (suignBefore.status === 201) {
    const k = await netgetKey(started.origin, suignBefore);
    const g = await claimGateway('rehearsal-gw-before', suignBefore, k);
    (findings.before as any)['probe.localhost claims a gateway'] = g.ok || (g as any).message;
  }

  // ── restart with ME_NAMESPACE=localhost, same seed, same state dir ─────────────────────────────────────────────────
  await stopNetgetMonad();
  process.env.NETGET_MONAD_NAMESPACE = 'localhost';
  started = await startNetgetMonad();
  assert.ok(started.running, started.message);
  const origin = started.origin;
  // What the monad reports to netget once its root is localhost: the root, and the hostname derived from it as an
  // alias (monad.ai runtime/netgetRegistration.ts; registration itself is off in tests, so it is written here).
  writeApps(origin, ['localhost'], [HOST_ROOT]);

  const auth = await authority(origin, GW);
  const aliceKeyAfter = await fetchKeychainKey(origin, alice.namespace, aliceKey.keyId);
  const aliceSurface = await resolveSurface({ namespace: alice.namespace });
  const suign = await claimIdentity(origin, 'suign', 'localhost');
  const suignKey = suign.status === 201 ? await netgetKey(origin, suign) : null;
  // alice first: a refused claim by someone else leaves netget's installation authorization pending for its vigencia,
  // which would answer her with INSTALLATION_AUTHORIZATION_ALREADY_PENDING (netget's behavior, not the reroot's).
  const aliceAgain = await claimGateway(GW, alice, aliceKey);
  const sameGw = suignKey ? await claimGateway(GW, suign, suignKey) : null;
  const otherAlice = await claimIdentity(origin, 'alice', 'localhost', 'mallory');
  const newGw = suignKey ? await claimGateway('rehearsal-gw-2', suign, suignKey) : null;
  const probeAgain = await claimIdentity(origin, 'probe', 'localhost');
  const probeKey = await fetchKeychainKey(origin, 'probe.localhost', 'none');
  void probeKey;
  findings.after = {
    root: 'localhost',
    'old gateway record (still in state)': auth,
    'alice.<host> keychain key readable': Boolean(aliceKeyAfter),
    'alice.<host> has a surface': Boolean(aliceSurface),
    'claim suign.localhost': suign.status,
    'suign.localhost claims the OLD gateway': sameGw && (sameGw.ok || (sameGw as any).message),
    'alice.<host> re-claims the OLD gateway': aliceAgain.ok || (aliceAgain as any).message,
    'suign.localhost claims a NEW gateway id': newGw && (newGw.ok || (newGw as any).message),
    'claim probe.localhost again (it was claimed BEFORE, under the hostname root)': probeAgain.status + ' ' + probeAgain.error,
    'another identity claims alice.localhost': otherAlice.status + ' ' + otherAlice.error,
  };
  console.log(JSON.stringify(findings, null, 2));

  // What the restart changes (asserted, so a monad release that changes any of it shows up here). Needs the monad
  // under test to derive the hostname from localhost (monad.ai after 3.0.2): npm run test:reroot-rehearsal with
  // NETGET_TEST_MONAD_AI pointing at that build (tests/_monadUnderTest.mjs).
  assert.equal(String((findings.before as any)['claim probe.localhost (a handle under localhost)']).startsWith('201'), true, 'before: a localhost spelling is folded into the hostname root and stored');
  assert.match(String((findings.before as any)['probe.localhost claims a gateway']), /live surface/, 'before: no gateway can be claimed by a localhost handle (the monad does not serve localhost)');
  assert.equal(auth?.owner, alice.identityHash, 'after: the old gateway record survives, still owned by alice.<host>');
  assert.ok(aliceKeyAfter, 'after: alice.<host>\'s keychain is still served (the hostname is derived from localhost)');
  assert.ok(aliceSurface, 'after: alice.<host> still has a surface (the monad reports the hostname as an alias)');
  assert.equal(aliceAgain.ok, true, 'after: alice.<host> can still use her gateway (re-bootstrap with her own key): ' + (aliceAgain as any).message);
  assert.equal(suign.status, 201, 'after: suign.localhost can be claimed');
  // Refused either way; which message depends on netget's installation authorization: alice's re-bootstrap just
  // above left the one netget issued for it pending (a re-bootstrap by the owner never consumes it), so netget
  // refuses before asking the monad; without that, the monad answers "already bound".
  assert.notEqual(sameGw?.ok, true, 'after: suign.localhost cannot take the gateway alice.<host> owns');
  assert.match(String((sameGw as any)?.message), /already bound|INSTALLATION_AUTHORIZATION_ALREADY_PENDING/, 'after: refused before anything is written');
  assert.equal((await authority(origin, GW))?.owner, alice.identityHash, 'after: and alice.<host> still owns it');
  assert.equal(newGw?.ok, true, 'after: suign.localhost can claim a gateway id nobody owns');
  assert.equal(probeAgain.status === 201, false, 'after: the localhost claim made BEFORE the restart still holds the name');
  assert.equal(otherAlice.status, 409, 'after: nobody else can take alice under the localhost spelling (one handle, one owner)');

} finally {
  await stopNetgetMonad().catch(() => {});
  await deleteMonadProcess(NAME).catch(() => {});
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log('monad-reroot-rehearsal: ok');
