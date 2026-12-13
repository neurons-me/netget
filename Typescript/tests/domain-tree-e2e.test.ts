import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { meDistUrl } from './_meDist.ts';

// The domains a gateway serves come from the namespace tree, end to end, against a REAL monad (this workspace's own
// modules/monad source, not the npm monad.ai: the guards that make the tree trustworthy live there):
//   * a user declares elbuentono.com in their own node, signed; the root (the installation's owner) approves THAT
//     declaration (netget.hosting, with its config hash); the generator serves it, next to the root's own domains;
//   * a declaration nobody approved is not served; a declaration changed after its approval is not served
//     (CONFIG_CHANGED) until approved again; the root's own entry wins over an approval for the same name;
//   * nothing without the right signature reaches the tree (an unsigned write, the internal token alone, a user
//     approving their own domain), so it can never reach the map or ACME;
//   * ACME is asked only for served domains with no certificate, once, then waits after a failure;
//   * a read that fails keeps the map the router has.
//
// Needs a this.me with projectPublic (modules/monad requires it). Until it is published, run with a loader that
// points `this.me` at such a build: NODE_OPTIONS="--import <register.mjs>" npx tsx tests/domain-tree-e2e.test.ts

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-domain-tree-'));
const dataDir = path.join(tmp, 'netget-data');
fs.mkdirSync(path.join(dataDir, 'runtime'), { recursive: true });
process.env.NETGET_DATA_DIR = dataDir;
process.env.NETGET_LETSENCRYPT_LIVE_DIR = path.join(tmp, 'live');
process.env.HOME = path.join(tmp, 'home');
delete process.env.MONAD_INTERNAL_TOKEN;

const ROOT = 'tree-e2e.test';
process.env.NETGET_MONAD_NAMESPACE = ROOT;
const here = path.dirname(fileURLToPath(import.meta.url));
const monadSrc = process.env.MONAD_SRC || path.resolve(here, '../../../monad/Typescript/src/index.ts');
const { createMonadApp } = await import(pathToFileURL(monadSrc).href);
const { resetKernelStateForTests } = await import(pathToFileURL(path.join(path.dirname(monadSrc), 'kernel/manager.ts')).href);
const { toStableJson } = await import(pathToFileURL(path.join(path.dirname(monadSrc), 'claim/replay.ts')).href);
const { deriveBranchProofSeed, importEd25519SigningKey, normalizeProofMessage, signEd25519Proof } = await import(meDistUrl());

const monadRoot = path.join(tmp, 'monad');
fs.mkdirSync(monadRoot, { recursive: true });
const app: any = await createMonadApp({
  cwd: monadRoot, seed: 'domain-tree-e2e-seed', namespace: ROOT,
  stateDir: path.join(monadRoot, 'me-state'), claimDir: path.join(monadRoot, 'claims'), selfConfigPath: path.join(monadRoot, 'self.json'),
});
let server: import('node:http').Server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const origin = `http://127.0.0.1:${(server.address() as any).port}`;
process.env.NETGET_MONAD_ORIGIN = origin;
const TOKEN = String(process.env.MONAD_INTERNAL_TOKEN || '');
assert.ok(TOKEN, 'the monad issued its internal token');
const INSTALLATION = { 'x-monad-internal-token': TOKEN };

const { readDomainTree, domainConfigHash, escapeDomainKey } = await import('../src/runtime/domainTree.ts');
const { generateDomainMap, getDomainMapPath } = await import('../src/runtime/domainMap.ts');
const { provisionTreeCerts } = await import('../src/runtime/domainAcme.ts');
const { readFromMonad } = await import('../src/kernel/monadHttpClient.ts');

type Identity = { namespace: string; identityHash: string; sign: (m: string) => Promise<string> };
async function post(p: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${origin}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}
async function claim(namespace: string, identityHash: string, secret: string, headers: Record<string, string> = {}): Promise<Identity> {
  const { privateKey, publicKey } = await importEd25519SigningKey(await deriveBranchProofSeed(secret, namespace));
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64url');
  const timestamp = Date.now();
  const message = normalizeProofMessage({ identityHash, expression: identityHash, namespace, rootNamespace: ROOT, challenge: null, timestamp });
  const res = await post('/', { operation: 'claim', namespace, secret, identityHash, proof: { message, signature: await signEd25519Proof(privateKey, message), publicKey: publicKeyRaw, timestamp } }, headers);
  assert.equal(res.status, 201, `claim ${namespace}: ${JSON.stringify(res.json)}`);
  return { namespace, identityHash, sign: (m: string) => signEd25519Proof(privateKey, m) };
}
async function write(namespace: string, signer: Identity | null, p: string, value: unknown, headers: Record<string, string> = {}) {
  const head = (await (await fetch(`${origin}/api/v1/write-head?namespace=${encodeURIComponent(namespace)}`)).json()).expectedHeadHash;
  const fields = { path: p, value, namespace, expectedHeadHash: head };
  const body = signer ? { ...fields, signedPayload: toStableJson(fields), signature: await signer.sign(toStableJson(fields)) } : fields;
  return post('/', body, { 'x-forwarded-host': namespace, ...headers });
}
const readTree = () => readDomainTree(ROOT, async (ns, p) => (await readFromMonad(origin, ns, p)).value);
const noLegacy = async () => [];
const mapDomains = () => JSON.parse(fs.readFileSync(getDomainMapPath(), 'utf8')).domains as Record<string, any>;

const ANA = `ana.${ROOT}`;
const BOB = `bob.${ROOT}`;
const EBT = 'elbuentono.com';
const REDIRECT = { type: 'redirect', target: 'https://elbuentono.com.mx' };

try {
  const ana = await claim(ANA, 'ana-identity', 'ana-secret');
  const bob = await claim(BOB, 'bob-identity', 'bob-secret');
  const root = await claim(ROOT, 'root-identity', 'root-secret', INSTALLATION);

  // ── the root's own domains, signed by the root's owner ──
  assert.equal((await write(ROOT, root, `netget.domains.${escapeDomainKey('neurons.me')}`, { type: 'static', target: '/srv/sites/neurons.me/current' })).status, 200);
  assert.equal((await write(ROOT, root, `netget.domains.${escapeDomainKey('cleaker.me')}`, { type: 'proxy' })).status, 200);

  // ── a user declares, the root approves that exact declaration ──
  assert.equal((await write(ANA, ana, `netget.domains.${escapeDomainKey(EBT)}`, REDIRECT)).status, 200);
  assert.equal((await write(ROOT, root, `netget.hosting.${escapeDomainKey(EBT)}`, { owner: ANA, configHash: domainConfigHash(REDIRECT) })).status, 200);
  // bob declares something nobody approved
  assert.equal((await write(BOB, bob, `netget.domains.${escapeDomainKey('bob.example')}`, { type: 'redirect', target: 'https://bob.example.org' })).status, 200);

  // ── what never reaches the tree ──
  assert.equal((await write(ANA, null, `netget.domains.${escapeDomainKey('evil.example')}`, REDIRECT)).status, 403, 'unsigned');
  assert.equal((await write(ANA, null, `netget.domains.${escapeDomainKey('evil.example')}`, REDIRECT, INSTALLATION)).status, 403, 'the internal token is not a .me signature');
  assert.equal((await write(BOB, bob, `netget.hosting.${escapeDomainKey('bob.example')}`, { owner: BOB, configHash: 'x' })).status, 403, 'a node cannot approve itself');
  assert.equal((await write(ROOT, bob, `netget.hosting.${escapeDomainKey('bob.example')}`, { owner: BOB, configHash: 'x' })).status, 403, 'a user cannot sign for the root');

  // ── the generator ──
  let tree = await readTree();
  assert.deepEqual(tree.served.map((d) => `${d.domain}:${d.source}`), ['cleaker.me:root', `${EBT}:node`, 'neurons.me:root']);
  await generateDomainMap({ readTree: async () => tree, readLegacy: noLegacy });
  let map = mapDomains();
  assert.deepEqual(Object.keys(map).sort(), ['cleaker.me', EBT, 'neurons.me']);
  assert.equal(map[EBT].type, 'redirect');
  assert.equal(map[EBT].target, 'https://elbuentono.com.mx');
  assert.equal(map[EBT].ssl.enabled, false, 'no certificate on disk yet');
  assert.ok(!('bob.example' in map), 'not approved: not served');

  // ── ACME: only what is served and has no certificate ──
  const asked: string[] = [];
  const attemptsPath = path.join(dataDir, 'runtime', 'acme-attempts.json');
  let t = 1_000_000;
  const deps = {
    hasCert: (d: string) => fs.existsSync(path.join(process.env.NETGET_LETSENCRYPT_LIVE_DIR!, d, 'fullchain.pem')),
    provision: async (d: string) => {
      asked.push(d);
      if (d === 'neurons.me') return { ok: false, message: 'DNS does not point here' };
      const live = path.join(process.env.NETGET_LETSENCRYPT_LIVE_DIR!, d);
      fs.mkdirSync(live, { recursive: true });
      fs.writeFileSync(path.join(live, 'fullchain.pem'), 'cert'); fs.writeFileSync(path.join(live, 'privkey.pem'), 'key');
      return { ok: true, message: 'issued' };
    },
    attemptsPath, now: () => t,
  };
  const first = await provisionTreeCerts(tree.served, deps);
  assert.deepEqual(asked.sort(), ['cleaker.me', EBT, 'neurons.me'], 'exactly the served names, never bob.example');
  assert.deepEqual(first.failed, ['neurons.me']);
  asked.length = 0;
  t += 10 * 60 * 1000;
  const second = await provisionTreeCerts(tree.served, deps);
  assert.deepEqual(asked, [], 'issued ones are not asked again; the failed one waits');
  assert.deepEqual(second.waiting, ['neurons.me']);
  t += 61 * 60 * 1000;
  await provisionTreeCerts(tree.served, deps);
  assert.deepEqual(asked, ['neurons.me'], 'asked again after the wait');
  await generateDomainMap({ readTree: async () => tree, readLegacy: noLegacy });
  assert.equal(mapDomains()[EBT].ssl.enabled, true, 'the certificate on disk is in the map');

  // ── the landing's status: served / declared (a request checked against the node) / unknown ──
  const { getDomainStatusPath } = await import('../src/runtime/domainMap.ts');
  fs.writeFileSync(path.join(dataDir, 'runtime', 'domain-requests.json'), JSON.stringify({
    'bob.example': { owner: BOB, at: 1 },                       // bob really declared it: listed, with the hash to approve
    'ghost.example': { owner: ANA, at: 2 },                     // ana declares nothing for it: not listed
    'outside.example': { owner: 'eve.elsewhere.test', at: 3 },  // not a node of this root: not even read
    [EBT]: { owner: ANA, at: 4 },                               // already served: stays "served"
  }));
  await generateDomainMap({ readTree: async () => tree, readLegacy: noLegacy });
  const status = JSON.parse(fs.readFileSync(getDomainStatusPath(), 'utf8'));
  assert.equal(status.root, ROOT);
  assert.equal(status.domains[EBT].state, 'served');
  assert.equal(status.domains[EBT].cert, true);
  assert.equal(status.domains['neurons.me'].acme.failures, 2, 'the failed ACME attempts are shown (first, and the retry after the wait)');
  assert.equal(status.domains['bob.example'].state, 'declared');
  assert.equal(status.domains['bob.example'].owner, BOB);
  assert.equal(status.domains['bob.example'].configHash, domainConfigHash({ type: 'redirect', target: 'https://bob.example.org' }));
  assert.ok(!('ghost.example' in status.domains), 'a request without a declaration is not listed');
  assert.ok(!('outside.example' in status.domains), 'a request from outside this root is not listed');
  // the root approves exactly what the status showed: served on the next generation
  assert.equal((await write(ROOT, root, `netget.hosting.${escapeDomainKey('bob.example')}`, { owner: BOB, configHash: status.domains['bob.example'].configHash })).status, 200);
  tree = await readTree();
  assert.ok(tree.served.some((d) => d.domain === 'bob.example' && d.source === 'node' && d.owner === BOB), 'approved from the landing\'s status: served');

  // ── a declaration changed after its approval is not served until approved again ──
  const CHANGED = { type: 'redirect', target: 'https://somewhere-else.example' };
  assert.equal((await write(ANA, ana, `netget.domains.${escapeDomainKey(EBT)}`, CHANGED)).status, 200);
  tree = await readTree();
  assert.ok(tree.notServed.some((n) => n.domain === EBT && n.reason === 'CONFIG_CHANGED'));
  await generateDomainMap({ readTree: async () => tree, readLegacy: noLegacy });
  map = mapDomains();
  assert.ok(!(EBT in map), 'changed: not served');
  assert.deepEqual(Object.keys(map).sort(), ['bob.example', 'cleaker.me', 'neurons.me'], 'the rest stays');
  assert.equal((await write(ROOT, root, `netget.hosting.${escapeDomainKey(EBT)}`, { owner: ANA, configHash: domainConfigHash(CHANGED) })).status, 200);
  tree = await readTree();
  await generateDomainMap({ readTree: async () => tree, readLegacy: noLegacy });
  assert.equal(mapDomains()[EBT].target, 'https://somewhere-else.example', 're-approved: served with the new target');

  // ── the root's own entry wins over an approval for the same name ──
  const NEURONS_OVER = { type: 'redirect', target: 'https://ana.example' };
  assert.equal((await write(ANA, ana, `netget.domains.${escapeDomainKey('neurons.me')}`, NEURONS_OVER)).status, 200);
  assert.equal((await write(ROOT, root, `netget.hosting.${escapeDomainKey('neurons.me')}`, { owner: ANA, configHash: domainConfigHash(NEURONS_OVER) })).status, 200);
  tree = await readTree();
  assert.equal(tree.served.find((d) => d.domain === 'neurons.me')?.source, 'root');
  assert.ok(tree.notServed.some((n) => n.domain === 'neurons.me' && n.reason === 'ROOT_DECLARES_IT'));

  // ── migration: the legacy store into the root's own netget.domains, signed by the root's owner, idempotent ──
  const legacy = [
    { domain: 'netget.site', type: 'proxy', owner: 'netget' },
    { domain: 'cleaker.me', type: 'proxy', owner: 'netget' },                                   // already in the tree, same
    { domain: 'neurons.me', type: 'static', target: '/old/path', owner: 'netget' },            // in the tree, different
    { domain: 'abellae.com', type: 'static', target: '/srv/sites/abellae.com/current', owner: 'netget' },
    { domain: 'someones.example', type: 'proxy', owner: 'pablo' },                             // belongs to pablo's node
  ];
  const readRootDomains = async () => ((await readFromMonad(origin, ROOT, 'netget/domains')).value ?? {}) as Record<string, unknown>;
  const rootCommit = async (events: unknown[]) => {
    const head = (await (await fetch(`${origin}/api/v1/write-head?namespace=${encodeURIComponent(ROOT)}`)).json()).expectedHeadHash;
    const fields = { events, identityHash: root.identityHash, namespace: ROOT, expectedHeadHash: head };
    const res = await post('/api/v1/commit', { ...fields, signature: await root.sign(normalizeProofMessage(fields)) });
    const ok = res.status >= 200 && res.status < 300; return { ok, error: ok ? undefined : `${res.status} ${res.json?.error}` };
  };
  const anaCommit = async (events: unknown[]) => {
    const head = (await (await fetch(`${origin}/api/v1/write-head?namespace=${encodeURIComponent(ROOT)}`)).json()).expectedHeadHash;
    const fields = { events, identityHash: ana.identityHash, namespace: ROOT, expectedHeadHash: head };
    const res = await post('/api/v1/commit', { ...fields, signature: await ana.sign(normalizeProofMessage(fields)) });
    const ok = res.status >= 200 && res.status < 300; return { ok, error: ok ? undefined : `${res.status} ${res.json?.error}` };
  };
  const { planDomainMigration, applyDomainMigration } = await import('../src/runtime/domainMigration.ts');
  let plan = planDomainMigration(ROOT, legacy, await readRootDomains());
  assert.deepEqual(plan.events.map((e) => e.path), [`netget.domains.${escapeDomainKey('abellae.com')}`, `netget.domains.${escapeDomainKey('netget.site')}`]);
  assert.deepEqual(plan.same, ['cleaker.me']);
  assert.deepEqual(plan.conflicts.map((c) => c.domain), ['neurons.me'], 'a different record in the tree is never overwritten');
  assert.deepEqual(plan.needsOwner, [{ domain: 'someones.example', owner: 'pablo' }]);
  const refused = await applyDomainMigration(plan, anaCommit, readRootDomains);
  assert.equal(refused.ok, false, 'a user signature cannot migrate into the root');
  const migrated = await applyDomainMigration(plan, rootCommit, readRootDomains);
  assert.equal(migrated.ok, true, JSON.stringify(migrated));
  assert.deepEqual(migrated.verified.sort(), ['abellae.com', 'netget.site'], 'read back and compared');
  plan = planDomainMigration(ROOT, legacy, await readRootDomains());
  assert.deepEqual(plan.events, [], 'a second run changes nothing');
  assert.deepEqual(plan.same.sort(), ['abellae.com', 'cleaker.me', 'netget.site']);
  tree = await readTree();
  assert.ok(tree.served.some((d) => d.domain === 'abellae.com' && d.source === 'root'));

  // ── a read that fails keeps the map the router has; an empty generation does not replace a full one ──
  const before = fs.readFileSync(getDomainMapPath(), 'utf8');
  await new Promise((r) => server.close(r));
  await assert.rejects(generateDomainMap({ readTree, readLegacy: noLegacy }), 'the monad is gone: the generation fails');
  assert.equal(fs.readFileSync(getDomainMapPath(), 'utf8'), before, 'and the map is untouched');
  await generateDomainMap({ readTree: async () => ({ served: [], notServed: [] }), readLegacy: noLegacy });
  assert.equal(fs.readFileSync(getDomainMapPath(), 'utf8'), before, 'an empty answer does not wipe the map');

  console.log('domain-tree-e2e ok');
} finally {
  if (server.listening) await new Promise((r) => server.close(r));
  resetKernelStateForTests();
  delete process.env.MONAD_INTERNAL_TOKEN;
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(0);
