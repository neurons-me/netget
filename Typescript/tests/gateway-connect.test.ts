// "Connect your .me" on the machine's own door (127.0.0.1): netget's side, pure (session/gatewayConnect.js).
// The model (Sui, 2026-12-15): the QR.me defaults to localhost and the edited namespace is the signer; one key per .me,
// <that .me>.keys.netget, kept by the agent; no owner -> the existing claim (netget-claim-gateway), an owner -> the signed
// /check-auth; only public identity and signatures reach this page.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { webcrypto } from 'node:crypto';
import { normalizeProofMessage } from 'this.me';

const FE = '../src/htmls/Netget-REACT/frontend_local/src';
const C = await import(`${FE}/session/gatewayConnect.js`);
const { resolveEntry } = await import(`${FE}/session/entryContext.js`);

const HASH = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

// ── the signer: localhost by default, whatever the person typed otherwise ─────────────────────────────────────────────
{
  const machine = resolveEntry({ host: '127.0.0.1', boot: null, declared: null, pathname: '/' });
  assert.equal(C.signerNamespace({ entry: machine }), 'localhost', '127.0.0.1 with nothing declared: localhost signs');
  assert.equal(C.signerNamespace({}), 'localhost', 'nothing at all: localhost');
  assert.equal(C.signerNamespace({ edited: 'Cleaker.me', entry: machine }), 'cleaker.me', 'the edited address is the signer');
  assert.equal(C.signerNamespace({ edited: 'sui.me', entry: machine }), 'sui.me');
  assert.equal(C.signerNamespace({ edited: 'not a name/', entry: machine }), 'localhost', 'a malformed edit does not sign');
  const declared = resolveEntry({ host: '127.0.0.1', boot: null, declared: { namespace: 'cleaker.me', mainServerName: null }, pathname: '/' });
  assert.equal(C.signerNamespace({ entry: declared }), 'cleaker.me', 'a declared namespace is the default, not localhost');
  assert.equal(C.signerNamespace({ edited: 'localhost', entry: declared }), 'localhost', 'and an edit still wins');
  assert.equal(C.signerKeyPath('sui.me'), 'sui.me.keys.netget', 'one key per .me: <that .me>.keys.netget');
  assert.equal(C.signerKeyPath(''), 'localhost.keys.netget');
  assert.equal(C.NETGET_KEY_PATH, 'keys.netget');
}

// ── only public identity crosses from the agent ──────────────────────────────────────────────────────────────────────────
{
  const id = C.publicIdentity({ namespace: 'Sui.me', identityHash: HASH, keyId: 'k1', monad: 'http://127.0.0.1:5392', openedAt: 1 });
  assert.deepEqual({ ...id }, { namespace: 'sui.me', identityHash: HASH, keyId: 'k1' }, 'reduced to namespace, identityHash, keyId');
  for (const extra of ['seed', 'privateKey', 'secret', 'password', 'mnemonic', 'jwk', 'token']) {
    assert.throws(() => C.publicIdentity({ namespace: 'sui.me', identityHash: HASH, keyId: 'k1', [extra]: 'x' }), /NOT_PUBLIC/, `${extra}: refused`);
  }
  assert.throws(() => C.publicIdentity({ namespace: 'sui.me', identityHash: 'nope', keyId: 'k1' }), /IDENTITY_HASH_INVALID/);
  assert.throws(() => C.publicIdentity(null), /CONNECTION_REQUIRED/);
  assert.equal(C.sameSigner(id, 'sui.me'), true);
  assert.equal(C.sameSigner({ namespace: 'ana.cleaker.me' }, 'cleaker.me'), true, 'a handle of the signer namespace');
  assert.equal(C.sameSigner({ namespace: 'evil.me' }, 'cleaker.me'), false, 'the agent may not swap the signer');
}

// ── claim when unowned, check-auth when owned ────────────────────────────────────────────────────────────────────────────
assert.equal(C.connectStep({ bootstrapped: false, owner: null }), 'claim');
assert.equal(C.connectStep({ bootstrapped: true, owner: HASH }), 'check-auth');
assert.equal(C.connectStep(null), 'check-auth', 'unreadable: only read, never claim');
assert.equal(C.connectStep({ bootstrapped: false, owner: HASH }), 'check-auth', 'an owner named anywhere: no claim');

// The claim signs exactly what the backend rebuilds (gatewaySetupSession.ts commitSignedClaim expectedMessage).
{
  const backend = fs.readFileSync(path.resolve('src/modules/NetGetX/Auth/gatewaySetupSession.ts'), 'utf8');
  const block = backend.slice(backend.indexOf('const expectedMessage = normalizeProofMessage({'));
  const backendKeys = block.slice(block.indexOf('{') + 1, block.indexOf('});')).split(',').map((l) => l.trim().split(':')[0].trim()).filter(Boolean);
  const identity = { namespace: 'localhost', identityHash: HASH, keyId: 'k1' };
  const fields = C.claimFields({ challenge: { gatewayId: 'gw-1', challenge: 'ch-1' }, identity, timestamp: 1000 });
  assert.deepEqual(Object.keys(fields), backendKeys, 'the same fields, in the same order, as the backend verifies');
  assert.equal(fields.op, 'netget-claim-gateway');
  assert.throws(() => C.claimFields({ challenge: {}, identity, timestamp: 1 }), /CHALLENGE_REQUIRED/);

  // The agent's side, played here: a key that never leaves this block signs; netget gets the signature only.
  const keys = await webcrypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const message = new TextEncoder().encode(normalizeProofMessage(fields));
  const signature = Buffer.from(await webcrypto.subtle.sign({ name: 'Ed25519' }, keys.privateKey, message)).toString('base64url');
  const proof = C.claimProof({ fields, signature, state: 'st-1' });
  assert.deepEqual(Object.keys(proof).sort(), ['identityHash', 'keyId', 'namespace', 'signature', 'state', 'timestamp']);
  const verified = await webcrypto.subtle.verify({ name: 'Ed25519' }, keys.publicKey, Buffer.from(proof.signature, 'base64url'), message);
  assert.equal(verified, true, 'the proof verifies against the public key over the backend message');
  const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey('pkcs8', keys.privateKey));
  const wire = JSON.stringify({ setupToken: 'x', proof });
  for (const enc of ['base64', 'base64url', 'hex']) {
    assert.ok(!wire.includes(pkcs8.toString(enc as BufferEncoding)) && !wire.includes(pkcs8.subarray(-32).toString(enc as BufferEncoding)), `no private key material on the wire (${enc})`);
  }
  assert.throws(() => C.claimProof({ fields, signature: '', state: 's' }), /SIGNATURE_REQUIRED/);
}

// ── the standing, from the signed /check-auth ────────────────────────────────────────────────────────────────────────────
{
  const owner = C.standingFrom({ authenticated: true, identityHash: HASH, isOwner: true, isAdmin: true, scopes: ['gateway:write', 'gateway:control:logs-read'], gatewayId: 'gw-1' });
  assert.equal(owner.role, 'owner');
  assert.equal(owner.logs, true);
  assert.equal(C.standingText(owner), 'owner of this gateway · gateway:write, gateway:control:logs-read');
  const admin = C.standingFrom({ authenticated: true, identityHash: OTHER, isOwner: false, isAdmin: true, scopes: ['gateway:write'] });
  assert.equal(admin.role, 'admin');
  assert.equal(admin.logs, false, 'admin without logs-read: no logs');
  const plain = C.standingFrom({ authenticated: true, identityHash: OTHER, isOwner: false, isAdmin: false, scopes: [] });
  assert.equal(plain.role, 'recognized', 'a non-admin is recognized, nothing more');
  assert.equal(C.standingText(plain), 'recognized, no admin role');
  assert.equal(C.standingFrom({ authenticated: false }).role, 'none', 'refused / unsigned: none');
  assert.equal(C.standingFrom(null).role, 'none');
  assert.equal(C.standingText(C.standingFrom(null)), 'not recognized by this gateway');
}

console.log('gateway-connect: ok');
