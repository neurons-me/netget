// signedTreeWrite.ts against a real, disposable monad: the owner's CLI write is accepted; a wrong password, another
// user's key, and the installation token alone are not. The value is read back.
//
// Needs a this.me with projectPublic (modules/monad requires >= 5.1.0):
//   NODE_OPTIONS="--import <register.mjs>" npx tsx tests/signed-tree-write-monad-e2e.test.ts
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as ThisMe from 'this.me';
import { ownerSigner, signedTreeWrite, type TreeSigner } from '../src/runtime/signedTreeWrite.ts';
import { escapeDomainKey } from '../src/runtime/domainTree.ts';

const me = ThisMe as any;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-signed-write-'));
process.env.HOME = path.join(tmp, 'home');
delete process.env.MONAD_INTERNAL_TOKEN;

const ROOT = 'signed-write.test';
const ANA = `ana.${ROOT}`;
const here = path.dirname(fileURLToPath(import.meta.url));
const monadSrc = process.env.MONAD_SRC || path.resolve(here, '../../../monad/Typescript/src/index.ts');
const { createMonadApp } = await import(pathToFileURL(monadSrc).href);
const monadRoot = path.join(tmp, 'monad');
fs.mkdirSync(monadRoot, { recursive: true });
const app: any = await createMonadApp({
  cwd: monadRoot, seed: 'signed-write-e2e-seed', namespace: ROOT,
  stateDir: path.join(monadRoot, 'me-state'), claimDir: path.join(monadRoot, 'claims'), selfConfigPath: path.join(monadRoot, 'self.json'),
});
const server: http.Server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const origin = `http://127.0.0.1:${(server.address() as any).port}`;

// A claim as the browser makes it: the proof is signed with the session key, whose public half the monad keeps.
async function claim(signer: TreeSigner, headers: Record<string, string> = {}) {
  const timestamp = Date.now();
  const message = me.normalizeProofMessage({ identityHash: signer.identityHash, expression: signer.identityHash, namespace: signer.namespace, rootNamespace: ROOT, challenge: null, timestamp });
  const res = await fetch(`${origin}/`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ operation: 'claim', namespace: signer.namespace, secret: `claim-secret-${signer.namespace}`, identityHash: signer.identityHash, proof: { message, signature: await signer.sign(message), publicKey: signer.publicKey, timestamp } }),
  });
  assert.equal(res.status, 201, `claim ${signer.namespace}: ${await res.text()}`);
}
// Read back the way the generator reads the tree (monadHttpClient.readFromMonad).
const { readFromMonad } = await import('../src/kernel/monadHttpClient.ts');
const read = async (namespace: string, p: string) => (await readFromMonad(origin, namespace, p)).value;

try {
  const ana = await ownerSigner('ana', 'ana-password', ANA);
  const bob = await ownerSigner('bob', 'bob-password', `bob.${ROOT}`);
  await claim(ana);
  await claim(bob);

  const DECL = `netget.domains.${escapeDomainKey('ana.example')}`;
  const record = { type: 'redirect', target: 'https://ana.example.org' };

  // the owner, from the CLI
  const ok = await signedTreeWrite(origin, ana, DECL, record);
  assert.equal(ok.status, 200, `owner write: ${JSON.stringify(ok.body)}`);
  assert.deepEqual(await read(ANA, DECL), record, 'what was written reads back');

  // a wrong password derives another key: refused
  const wrong = await ownerSigner('ana', 'guessed', ANA);
  assert.equal((await signedTreeWrite(origin, wrong, DECL, { type: 'redirect', target: 'https://evil.example' })).status, 403, 'wrong password');

  // another user's key, aimed at ana's node: refused
  const bobAtAna: TreeSigner = { ...bob, namespace: ANA };
  assert.equal((await signedTreeWrite(origin, bobAtAna, DECL, { type: 'redirect', target: 'https://evil.example' })).status, 403, 'another user');

  // the installation token alone writes nothing in the tree
  const head = (await (await fetch(`${origin}/api/v1/write-head?namespace=${ANA}`)).json()).expectedHeadHash;
  const tokenOnly = await fetch(`${origin}/`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-host': ANA, 'x-monad-internal-token': String(process.env.MONAD_INTERNAL_TOKEN || '') },
    body: JSON.stringify({ operation: 'write', expression: DECL, value: { type: 'redirect', target: 'https://evil.example' }, namespace: ANA, expectedHeadHash: head }),
  });
  assert.equal(tokenOnly.status, 403, 'token without a signature');

  assert.deepEqual(await read(ANA, DECL), record, 'none of the refused writes changed the record');

  // ── domains-migrate: the old records move into the root's tree, signed by the root's owner ──
  const { runDomainsMigrate } = await import('../src/runtime/domainsMigrate.ts');
  const admin = await ownerSigner('admin', 'admin-password', ROOT);
  await claim(admin, { 'x-monad-internal-token': String(process.env.MONAD_INTERNAL_TOKEN || '') }); // a root claim needs the installation
  const legacy = [
    { domain: 'old-one.example', type: 'server', target: '127.0.0.1:8181', owner: 'netget' },
    { domain: 'old-two.example', type: 'redirect', target: 'https://two.example.org' },
    { domain: 'ana-old.example', type: 'server', target: '127.0.0.1:9000', owner: 'ana' },
  ];
  const readRootDomains = async () => ((await read(ROOT, 'netget.domains')) ?? {}) as Record<string, unknown>;
  const migrate = (signer: TreeSigner) => runDomainsMigrate({ root: ROOT, readLegacy: async () => legacy, readRootDomains, apply: true, origin, signer: async () => signer });

  const refused = await migrate(await ownerSigner('admin', 'guessed', ROOT));
  assert.equal(refused.applied?.ok, false, 'a wrong password moves nothing');
  assert.deepEqual(await readRootDomains(), {}, 'and leaves the root untouched');

  const moved = await migrate(admin);
  assert.equal(moved.applied?.ok, true, `migration: ${moved.applied?.error}`);
  assert.deepEqual(moved.applied?.verified.sort(), ['old-one.example', 'old-two.example'], 'written and read back');
  assert.deepEqual(moved.plan.needsOwner, [{ domain: 'ana-old.example', owner: 'ana' }], "ana's domain is hers to sign");
  const tree = await readRootDomains();
  assert.deepEqual(tree['old-one__DOT__example'], { type: 'server', target: '127.0.0.1:8181' });
  assert.deepEqual(tree['old-two__DOT__example'], { type: 'redirect', target: 'https://two.example.org' });

  const again = await migrate(admin);
  assert.equal(again.plan.events.length, 0, 'a second run writes nothing');
  assert.deepEqual(again.plan.same.sort(), ['old-one.example', 'old-two.example']);

  // the tree view the generator serves from now has them, from the root
  const { readDomainTree } = await import('../src/runtime/domainTree.ts');
  const served = await readDomainTree(ROOT, read);
  assert.deepEqual(served.served.map((d) => [d.domain, d.source]).sort(), [['old-one.example', 'root'], ['old-two.example', 'root']]);
  // removing: the root writes null; the generator's tree reader reports it REMOVED and serves only the other one
  const removed = await signedTreeWrite(origin, admin, `netget.domains.${escapeDomainKey('old-one.example')}`, null);
  assert.equal(removed.status, 200, `remove: ${JSON.stringify(removed.body)}`);
  const afterRemove = await readDomainTree(ROOT, read);
  assert.deepEqual(afterRemove.served.map((d) => d.domain), ['old-two.example'], 'the removed domain is no longer served');
  assert.deepEqual(afterRemove.notServed.find((n) => n.domain === 'old-one.example')?.reason, 'REMOVED',
    `the tree still speaks for the name (raw branch: ${JSON.stringify(await readRootDomains())})`);

  console.log('signed-tree-write-monad-e2e ok');
} finally {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
