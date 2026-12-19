// GET /connect/local-runtimes (Auth/connectLocalRuntimes.ts, runtime/localRuntimes.ts): this installation's own monads,
// answered only to the gateway's owner (or the explicit gateway:control:runtimes-read grant), through the agent's
// me-proof/2 -- the same verification as GET /connect/check-auth. Proven, on a disposable registry (no monad, no port):
//   * no proof -> 401, including a real request from 127.0.0.1 to the mounted route (loopback is not authority)
//   * a verified identity that is not the installation's authority (a branch claim, an admin without the grant) -> 403
//   * the owner -> 200 with ONLY the local registry: { source:'local-registry', name, root, status, pidAlive, port,
//     endpoint (loopback) }, no discovery, the door (netget.site) never a root, derived machine aliases labelled as such
//   * a proof signed for /connect/check-auth does not open /connect/local-runtimes; a used proof does not open it twice
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Disposable home: whatever the mounted route reads (gateway claims cache) is under it, never the real one.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-local-runtimes-'));
process.env.HOME = path.join(TMP, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });

const Codec = await import('this.me');
const V = await import('../src/modules/NetGetX/Auth/meProofV2.ts');
const L = await import('../src/modules/NetGetX/Auth/connectLocalRuntimes.ts');
const R = await import('../src/runtime/localRuntimes.ts');
const { OWNER_CLAIM_SCOPES, FULL_ADMIN_SCOPES } = await import('../src/modules/NetGetX/Auth/GatewayClaimsManager.ts');

const NOW = 1_800_000_000_000;
const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const OWNER = hash('local-runtimes:owner');
const ANA = hash('local-runtimes:ana');
const GRANTED = hash('local-runtimes:granted');
const keys = Object.fromEntries([OWNER, ANA, GRANTED].map((h) => [h, crypto.generateKeyPairSync('ed25519')]));
const raw = (h: string) => (keys[h].publicKey.export({ format: 'jwk' }) as { x: string }).x;
const header = (bytes: string, h: string) => Codec.encodeProofHeader({ bytes, signature: crypto.sign(null, Buffer.from(bytes, 'utf8'), keys[h].privateKey).toString('base64url') });
const nonce = () => crypto.randomBytes(16).toString('base64url');
const read = (h: string, over: Record<string, unknown> = {}) => Codec.buildV2Bytes({ v: 'me-proof/2', op: 'read', identityHash: h, keyId: 'k1', method: 'GET', path: L.CONNECT_LOCAL_RUNTIMES_PATH, query: '[]', bodyHash: V.EMPTY_BODY_SHA256, nonce: nonce(), issuedAt: NOW, expiresAt: NOW + 60_000, origin: 'http://127.0.0.1', audience: 'http://127.0.0.1', ...over } as any);

const claims = {
  gatewayId: 'gw-local', owner: OWNER,
  admins: { [OWNER]: true, [ANA]: true },
  grants: { [OWNER]: [...OWNER_CLAIM_SCOPES], [ANA]: [...FULL_ADMIN_SCOPES], [GRANTED]: [L.RUNTIMES_READ_SCOPE] },
  pubkeys: { [OWNER]: raw(OWNER), [ANA]: raw(ANA), [GRANTED]: raw(GRANTED) },
  usernames: {}, namespaces: { [OWNER]: 'owner.localhost', [ANA]: 'ana.localhost', [GRANTED]: 'ops.localhost' }, version: 'v', updatedAt: '',
} as any;

// The registry: this machine's monad.ai records (MONADS_HOME), plus noise that must not become a runtime.
const HOME = path.join(TMP, 'monads');
const record = (dir: string, rec: Record<string, unknown> | string) => {
  fs.mkdirSync(path.join(HOME, dir), { recursive: true });
  fs.writeFileSync(path.join(HOME, dir, 'monad.json'), typeof rec === 'string' ? rec : JSON.stringify(rec));
};
record('main', { name: 'main', namespace: 'localhost', identity: 'localhost', port: 9101, pid: 101, status: 'running', endpoint: 'http://test-host.local:9101', stateDir: '/secret/state', claimDir: '/secret/claims' });
record('cleaker', { name: 'cleaker', namespace: 'cleaker.me', port: 9102, pid: 102, status: 'running', endpoint: 'https://cleaker.me' });
record('netget', { name: 'netget', namespace: 'http://127.0.0.1:9103', port: 9103, pid: 103, status: 'paused' });
record('old', { name: 'old', namespace: 'old.test', port: 9104, pid: 104, status: 'running' });
record('broken', '{not json');
record('noroot', { name: 'noroot', port: 9105, pid: 105 });
const alive = (pid: number) => pid === 101 || pid === 102;
const seams = { home: HOME, hostname: 'test-host', pidAlive: alive };

const ask = (h: string | null, over: Record<string, unknown> = {}) => L.answerLocalRuntimes({
  header: h, method: 'GET', rawQuery: '', proto: 'http', host: '127.0.0.1', origin: 'http://127.0.0.1', mainServerName: 'netget.site',
  claims, useNonce: V.createNonceBook(() => NOW), now: NOW + 1000, ...seams, ...over,
} as any);

// 1. no proof: refused, whatever the address
{
  const r = await ask(null);
  assert.equal(r.status, 401);
  assert.deepEqual(r.body, { ok: false, error: 'ME_PROOF_REQUIRED' });
  assert.equal((await ask('garbage')).status, 401, 'an unreadable proof');
  assert.equal((await ask(null, { claims: { ...claims, owner: null } })).status, 401, 'no proof is 401 before anything else');
}

// 2. verified, but not the installation's authority
{
  const branch = await ask(header(read(ANA), ANA));
  assert.equal(branch.status, 403, JSON.stringify(branch.body));
  assert.deepEqual(branch.body, { ok: false, error: 'NOT_INSTALLATION_AUTHORITY' }, 'a branch claim (ana.localhost), even an admin with every admin scope, is not the installation');
  assert.equal(L.mayReadLocalRuntimes({ isOwner: false, scopes: [...FULL_ADMIN_SCOPES, 'gateway:control:logs-read'] }), false);
  assert.equal(L.mayReadLocalRuntimes(null), false);
}

// 3. the owner: the local registry and nothing else
{
  const r = await ask(header(read(OWNER), OWNER));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const body = r.body as any;
  assert.deepEqual(Object.keys(body).sort(), ['derivedAliases', 'gatewayId', 'localRuntimes', 'ok', 'source']);
  assert.equal(body.source, 'local-registry');
  assert.deepEqual(body.localRuntimes, [
    { source: 'local-registry', name: 'cleaker', root: 'cleaker.me', status: 'running', pidAlive: true, port: 9102, endpoint: 'http://127.0.0.1:9102' },
    { source: 'local-registry', name: 'main', root: 'localhost', status: 'running', pidAlive: true, port: 9101, endpoint: 'http://127.0.0.1:9101' },
    { source: 'local-registry', name: 'netget', root: 'localhost', status: 'paused', pidAlive: false, port: 9103, endpoint: 'http://127.0.0.1:9103' },
    { source: 'local-registry', name: 'old', root: 'old.test', status: 'dead', pidAlive: false, port: 9104, endpoint: 'http://127.0.0.1:9104' },
  ], 'one entry per record, loopback endpoints only, no state/claim paths, unreadable records skipped');
  assert.ok(!JSON.stringify(body).includes('/secret/'), 'no file paths of the records');
  assert.ok(!JSON.stringify(body).includes('test-host.local:9101'), 'the record\'s own endpoint is never passed on');
  assert.ok(body.localRuntimes.every((x: any) => x.root !== 'netget.site'), 'the door is not a root');
  assert.deepEqual(body.derivedAliases, { of: 'localhost', names: ['test-host', 'test-host.local'], creatable: false });
  assert.ok(!('discoveredRuntimes' in body) && !('monads' in body), 'no discovery in this projection');
  assert.equal(body.gatewayId, 'gw-local');

  // the explicit grant reads it too
  assert.equal((await ask(header(read(GRANTED), GRANTED))).status, 200, 'gateway:control:runtimes-read');

  // through the public door, with a proof for that door: the same rule (the door changes nothing)
  const pub = await ask(header(read(OWNER, { audience: 'https://netget.site', origin: 'https://netget.site' }), OWNER), { proto: 'https', host: 'netget.site', origin: 'https://netget.site' });
  assert.equal(pub.status, 200);
  const pubNoProof = await ask(null, { proto: 'https', host: 'netget.site', origin: 'https://netget.site' });
  assert.equal(pubNoProof.status, 401, 'and no proof through the public door: refused');
}

// 4. a proof is for one request
{
  const checkAuthProof = header(read(OWNER, { path: '/connect/check-auth' }), OWNER);
  const r = await ask(checkAuthProof);
  assert.equal(r.status, 401);
  assert.equal((r.body as any).error, 'V2_PATH_MISMATCH', 'a check-auth proof does not open the runtimes');
  const useNonce = V.createNonceBook(() => NOW);
  const once = header(read(OWNER), OWNER);
  assert.equal((await ask(once, { useNonce })).status, 200);
  const again = await ask(once, { useNonce });
  assert.equal(again.status, 401);
  assert.equal((again.body as any).error, 'V2_NONCE_REPLAYED');
  const q = await ask(header(read(OWNER), OWNER), { rawQuery: 'all=1' });
  assert.equal(q.status, 401);
  assert.equal((q.body as any).error, 'V2_QUERY_MISMATCH', 'a proof signed for no query does not open a request with one');
  const m = await ask(header(read(OWNER), OWNER), { method: 'POST' });
  assert.equal((m.body as any).error, 'V2_METHOD_MISMATCH', 'bound to GET');
  const old = header(read(OWNER, { issuedAt: NOW - 10 * 60_000, expiresAt: NOW - 9 * 60_000 }), OWNER);
  assert.equal(((await ask(old)).body as any).error, 'V2_EXPIRED', 'outside the time window');
  const long = header(read(OWNER, { expiresAt: NOW + 5 * 60_000 }), OWNER);
  assert.equal(((await ask(long)).body as any).error, 'V2_LIFETIME_TOO_LONG', 'longer than the read window');
  const forged = header(read(OWNER), ANA);
  assert.equal((await ask(forged)).status, 401, 'signed by another key');
}

// 5. the registry reader on its own
{
  assert.deepEqual(R.readLocalRuntimes({ home: path.join(TMP, 'nowhere') }), [], 'no registry: nothing');
  assert.deepEqual(R.derivedMachineAliases('box.example'), ['box.example']);
  assert.deepEqual(R.derivedMachineAliases('localhost'), []);
  assert.equal(R.rootName('HTTP://127.0.0.1:8000/x'), 'localhost');
  assert.equal(R.rootName('Cleaker.Me:443'), 'cleaker.me');
}

// 6. the mounted route, over real HTTP from 127.0.0.1, with no proof
{
  const express = (await import('express')).default;
  const router = (await import('../src/htmls/Netget-REACT/backend/routes/connect.js')).default;
  const app = express();
  app.use(router);
  const server = await new Promise<any>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}${L.CONNECT_LOCAL_RUNTIMES_PATH}`);
    assert.equal(res.status, 401, 'loopback without a proof');
    assert.deepEqual(await res.json(), { ok: false, error: 'ME_PROOF_REQUIRED' });
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const forwarded = await fetch(`http://127.0.0.1:${port}${L.CONNECT_LOCAL_RUNTIMES_PATH}`, { headers: { host: 'netget.site', 'x-forwarded-proto': 'https', 'x-forwarded-for': '127.0.0.1' } });
    assert.equal(forwarded.status, 401, 'a public request nginx forwards over loopback');
  } finally {
    await new Promise((r) => server.close(r));
  }
}

// 7. through the REAL gate (mountGatewayRouters: the standalone backend and the monad-mounted gateway both use it), with
// a signed proof, over HTTP. Before 2026-12-18 the gate filed this route as 'trusted' and answered every agent-signed
// read with ADMIN_SESSION_REQUIRED: it never reached its verifier. Every answer is JSON, never a page.
{
  const express = (await import('express')).default;
  const { getNetgetDataDir } = await import('../src/utils/netgetPaths.js');
  const { mountGatewayRouters } = await import('../src/gateway/monadModule.mjs');
  const { classifyRoute } = await import('../src/gateway/adminGate.mjs');
  assert.equal(classifyRoute('GET', L.CONNECT_LOCAL_RUNTIMES_PATH), 'own', 'the route verifies its own proof');
  assert.equal(classifyRoute('POST', L.CONNECT_LOCAL_RUNTIMES_PATH), 'trusted', 'only the GET');
  // what the mounted route reads: the claims cache and the registry, both disposable
  const runtimeDir = path.join(getNetgetDataDir(), 'runtime');
  assert.ok(runtimeDir.startsWith(TMP), 'the claims cache is under the disposable home');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(path.join(runtimeDir, 'gateway-claims.json'), JSON.stringify(claims));
  process.env.MONADS_HOME = HOME;
  const router = (await import('../src/htmls/Netget-REACT/backend/routes/connect.js')).default;
  const app = express();
  mountGatewayRouters(app, [router], { resolveSession: async () => null, isOwner: () => false });
  const server = await new Promise<any>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const port = server.address().port;
    const door = `http://127.0.0.1:${port}`;
    const live = (h: string) => read(h, { issuedAt: Date.now(), expiresAt: Date.now() + 60_000, origin: door, audience: door });
    const get = async (proof: string | null) => {
      const res = await fetch(door + L.CONNECT_LOCAL_RUNTIMES_PATH, { headers: proof ? { 'x-me-proof': proof } : {} });
      assert.match(String(res.headers.get('content-type')), /application\/json/, 'JSON, never a page');
      return { status: res.status, body: await res.json() as any };
    };
    const none = await get(null);
    assert.deepEqual([none.status, none.body.error], [401, 'ME_PROOF_REQUIRED'], 'no proof: the verifier answers, not the admin gate');
    const ana = await get(header(live(ANA), ANA));
    assert.deepEqual([ana.status, ana.body.error], [403, 'NOT_INSTALLATION_AUTHORITY'], 'a valid identity without the authority: 403');
    const owner = await get(header(live(OWNER), OWNER));
    assert.equal(owner.status, 200, 'the owner: 200 through the gate');
    assert.equal(owner.body.gatewayId, 'gw-local');
    assert.ok(owner.body.localRuntimes.some((r: any) => r.name === 'main'), 'the real registry');
    const granted = await get(header(live(GRANTED), GRANTED));
    assert.equal(granted.status, 200, 'the runtimes-read grant: 200 through the gate');
  } finally {
    await new Promise((r) => server.close(r));
    delete process.env.MONADS_HOME;
  }
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log('connect-local-runtimes: ok');
