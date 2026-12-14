// signedTreeWrite.ts: the CLI signs a tree write with the same key the browser session signs with.
import assert from 'node:assert/strict';
import * as ThisMe from 'this.me';
import { ownerSigner, signedTreeWrite } from '../src/runtime/signedTreeWrite.ts';
import { deriveGatewayProofKey, deriveIdentityFromCredentials } from '../src/modules/NetGetX/Auth/GatewayIdentity.ts';

const me = ThisMe as any;
const ROOT = 'gw.test';

// 1. The key is the one cleaker's prove() derives for the same credentials: the public half the monad stored at claim.
const ana = await ownerSigner('ana', 'ana-password', `ana.${ROOT}`);
assert.equal(ana.publicKey, await deriveGatewayProofKey('ana', 'ana-password', ROOT), 'same key as prove() for these credentials');
assert.equal(ana.identityHash, deriveIdentityFromCredentials('ana', 'ana-password'), 'same identity as the browser');
assert.equal(ana.namespace, `ana.${ROOT}`);
const wrong = await ownerSigner('ana', 'not-her-password', `ana.${ROOT}`);
assert.notEqual(wrong.publicKey, ana.publicKey, 'another password is another key');
assert.notEqual(wrong.identityHash, ana.identityHash);
await assert.rejects(ownerSigner('', 'x', ROOT), /username/);
await assert.rejects(ownerSigner('ana', '', ROOT), /password/);
await assert.rejects(ownerSigner('ana', 'x', ''), /namespace/);

// 2. What goes on the wire: the browser's shape, signed over normalizeProofMessage of exactly those fields, verifiable
//    with the public key. The password and no installation token are ever sent.
const calls: Array<{ url: string; init: any }> = [];
let heads = ['h1', 'h2'];
let writeStatuses = [200];
const fakeFetch: typeof fetch = (async (url: any, init: any = {}) => {
  calls.push({ url: String(url), init });
  if (String(url).includes('/api/v1/write-head')) {
    return new Response(JSON.stringify({ expectedHeadHash: heads.shift() ?? null }), { status: 200 });
  }
  const status = writeStatuses.shift() ?? 200;
  return new Response(JSON.stringify(status === 200 ? { ok: true, memoryHash: 'm' } : { error: 'HEAD_MOVED' }), { status });
}) as any;

const value = { type: 'redirect', target: 'https://x.example' };
const r = await signedTreeWrite('http://monad.local/', ana, 'netget.domains.x__DOT__example', value, fakeFetch);
assert.equal(r.ok, true);
assert.equal(calls.length, 2);
assert.equal(calls[0].url, `http://monad.local/api/v1/write-head?namespace=ana.${ROOT}`);
assert.equal(calls[1].url, 'http://monad.local/');
assert.equal(calls[1].init.method, 'POST');
assert.equal(calls[1].init.headers['x-forwarded-host'], `ana.${ROOT}`);
assert.ok(!('x-monad-internal-token' in calls[1].init.headers), 'never the installation token');
const body = JSON.parse(calls[1].init.body);
assert.deepEqual(
  { operation: body.operation, expression: body.expression, value: body.value, identityHash: body.identityHash, namespace: body.namespace, expectedHeadHash: body.expectedHeadHash },
  { operation: 'write', expression: 'netget.domains.x__DOT__example', value, identityHash: ana.identityHash, namespace: `ana.${ROOT}`, expectedHeadHash: 'h1' },
);
assert.equal(body.signedPayload, me.normalizeProofMessage({ operation: 'write', expression: 'netget.domains.x__DOT__example', value, identityHash: ana.identityHash, namespace: `ana.${ROOT}`, expectedHeadHash: 'h1' }));
assert.ok(!JSON.stringify(calls).includes('ana-password'), 'the password never leaves the process');
const pub = await crypto.subtle.importKey('raw', Buffer.from(ana.publicKey, 'base64url'), { name: 'Ed25519' }, false, ['verify']);
const sigOk = await crypto.subtle.verify('Ed25519', pub, Buffer.from(body.signature, 'base64url'), new TextEncoder().encode(body.signedPayload))
  || await crypto.subtle.verify('Ed25519', pub, Buffer.from(body.signature, 'base64'), new TextEncoder().encode(body.signedPayload));
assert.ok(sigOk, 'the signature verifies with the public key the monad holds');

// 3. A head that moved (409) is retried once, with the new head; a second 409 is returned as is.
calls.length = 0; heads = ['h1', 'h2']; writeStatuses = [409, 200];
assert.equal((await signedTreeWrite('http://monad.local', ana, 'netget.domains.y', 1, fakeFetch)).status, 200);
assert.equal(JSON.parse(calls[3].init.body).expectedHeadHash, 'h2', 'the retry signs the new head');
calls.length = 0; heads = ['h1', 'h2', 'h3']; writeStatuses = [409, 409];
assert.equal((await signedTreeWrite('http://monad.local', ana, 'netget.domains.y', 1, fakeFetch)).status, 409);
assert.equal(calls.length, 4, 'one retry, not a loop');

console.log('signed-tree-write.test.ts: all assertions passed');
