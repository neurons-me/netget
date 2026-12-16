// me-proof/2 on netget's side (modules/NetGetX/Auth/meProofV2.ts, connectCheckAuth.ts), the owner's grants after a
// claim (GatewayClaimsManager.ts OWNER_CLAIM_SCOPES) and the page's half of "<username>.localhost @ 127.0.0.1"
// (session/gatewayConnect.js). Pure: no monad, no network.
//
// The agent side is this.gui's own protocol (packages/GUI/Typescript/src/agent), imported from source, so the bytes the
// agent signs and the bytes netget checks are proven to be the same bytes.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const V = await import('../src/modules/NetGetX/Auth/meProofV2.ts');
// The bytes, their parser, sha256 and Ed25519: this.me's proof codec (the workspace's local this.me, see docs/OneEntry.md).
const Codec = await import('this.me');
const A = await import('../src/modules/NetGetX/Auth/connectCheckAuth.ts');
const { OWNER_CLAIM_SCOPES, FULL_ADMIN_SCOPES, ownerClaimGrants } = await import('../src/modules/NetGetX/Auth/GatewayClaimsManager.ts');
const C = await import('../src/htmls/Netget-REACT/frontend_local/src/session/gatewayConnect.js');
const P = await import('../../../../packages/GUI/Typescript/src/agent/protocol.ts');
const Adm = await import('../../../../packages/GUI/Typescript/src/agent/admittedOperations.ts');

const NOW = 1_800_000_000_000;
const HASH = crypto.createHash('sha256').update('me-proof-v2:suign').digest('hex');
const OTHER = crypto.createHash('sha256').update('me-proof-v2:other').digest('hex');
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
const rawPub = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
const pemPub = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const other = crypto.generateKeyPairSync('ed25519');
const sign = (bytes: string, key = privateKey) => crypto.sign(null, Buffer.from(bytes, 'utf8'), key).toString('base64url');
const nonce = () => crypto.randomBytes(16).toString('base64url');
const header = (bytes: string, key = privateKey) => Codec.encodeProofHeader({ bytes, signature: sign(bytes, key) });

// ── the same bytes on both sides ─────────────────────────────────────────────────────────────────────────────────────
{
  const body = { gatewayId: 'gw-1', challenge: '{"gatewayId":"gw-1","nonce":"abcdefghijklmnop","purpose":"gateway-claim","timestamp":1}' };
  assert.equal(Codec.canonicalJson(body), P.canonicalBody(body), 'canonicalBody: the codec === this.gui');
  assert.equal(C.canonicalBody(body), P.canonicalBody(body), 'canonicalBody: the page === this.gui');
  const fields = P.buildCallFields({ operation: { kind: V.CLAIM_KIND, method: 'POST', path: V.claimPath('gw-1'), bodyHash: Codec.sha256Hex(Codec.canonicalJson(body)), audience: 'http://127.0.0.1:8161', ttlMs: 120_000 }, requestingOrigin: 'http://127.0.0.1', identityHash: HASH, keyId: 'k1', identityNamespace: 'suign.localhost', nonce: nonce(), issuedAt: NOW });
  const bytes = P.buildV2Bytes(fields);
  assert.equal(Codec.buildV2Bytes(fields as any), bytes, 'buildV2Bytes: netget === this.gui');
  assert.deepEqual(Codec.parseV2Bytes(bytes), P.parseV2Bytes(bytes), 'parseV2Bytes agrees');
  assert.equal(Codec.parseV2Bytes(bytes.replace('me-proof/2\n', '')), null, 'no tag: not v2');
  assert.equal(Codec.parseV2Bytes(JSON.stringify(fields)), null, 'a v1-style JSON message is not v2');
  assert.equal(Codec.parseV2Bytes('me-proof/2\n' + JSON.stringify(fields)), null, 'not canonical (key order): refused');
  assert.equal(Codec.parseV2Bytes(bytes.replace('}', ',"extra":1}')), null, 'an unknown field: refused');
  // signature: raw and PEM keys, tampering
  const proof = { bytes, signature: sign(bytes) };
  assert.equal(await Codec.verifyProof(rawPub, proof), true);
  assert.equal(await Codec.verifyProof(pemPub, proof), true);
  assert.equal(await Codec.verifyProof(rawPub, { ...proof, bytes: bytes.replace('gw-1', 'gw-2') }), false, 'tampered bytes');
  assert.equal(await Codec.verifyProof(rawPub, { bytes, signature: sign(bytes, other.privateKey) }), false, 'another key');
  assert.deepEqual(Codec.decodeProofHeader(Codec.encodeProofHeader(proof)), proof);
  assert.equal(Codec.decodeProofHeader(Buffer.from(JSON.stringify({ ...proof, publicKey: 'x' })).toString('base64url')), null, 'extra field in the header');
}

// ── the claim: v2 only when it binds what v1 bound ──────────────────────────────────────────────────────────────────
{
  const gatewayId = 'gw-1';
  const challenge = '{"gatewayId":"gw-1","nonce":"abcdefghijklmnop","purpose":"gateway-claim","timestamp":1}';
  const audience = 'http://127.0.0.1:8161';
  const origin = 'http://127.0.0.1';
  const make = (over: Record<string, unknown> = {}, body = { gatewayId, challenge }) => {
    const f = { v: 'me-proof/2', op: 'call', kind: V.CLAIM_KIND, identityHash: HASH, keyId: 'k1', namespace: 'suign.localhost', method: 'POST', path: V.claimPath(body.gatewayId), bodyHash: Codec.sha256Hex(Codec.canonicalJson(body)), nonce: nonce(), issuedAt: NOW, expiresAt: NOW + 120_000, origin, audience, ...over };
    const bytes = Codec.buildV2Bytes(f as any);
    return { bytes, signature: sign(bytes) };
  };
  const expected = { gatewayId, challenge, audience, origin, now: NOW + 1000 };
  const ok = V.checkClaimProofV2(make(), expected);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const refused = (proof: { bytes: string; signature: string }, exp: Record<string, unknown> = {}) => {
    const r = V.checkClaimProofV2(proof, { ...expected, ...exp });
    return r.ok ? 'ACCEPTED' : r.error;
  };
  // gatewayId and challenge (v1: signed directly; v2: through path + bodyHash, recomputed from netget's record)
  assert.equal(refused(make({}, { gatewayId: 'gw-2', challenge })), 'V2_PATH_MISMATCH', 'another gateway');
  assert.equal(refused(make({ path: V.claimPath(gatewayId) }, { gatewayId: 'gw-2', challenge })), 'V2_BODY_MISMATCH', 'another gateway in the body only');
  assert.equal(refused(make({}, { gatewayId, challenge: challenge.replace('abcdefghijklmnop', 'ponmlkjihgfedcba') })), 'V2_BODY_MISMATCH', 'another challenge');
  // domain, origin
  assert.equal(refused(make({ audience: 'http://127.0.0.1:9999' })), 'V2_DOMAIN_MISMATCH', 'another authority');
  assert.equal(refused(make({ origin: 'http://evil.localhost' })), 'V2_ORIGIN_MISMATCH', 'another page');
  // nonce, expiry
  assert.equal(refused(make({ nonce: 'short' })), 'V2_NONCE_INVALID');
  assert.equal(refused(make(), { now: NOW + 121_000 }), 'V2_EXPIRED', 'past expiresAt');
  assert.equal(refused(make({ expiresAt: NOW + 11 * 60_000 })), 'V2_LIFETIME_TOO_LONG', 'longer than the agent allows');
  assert.equal(refused(make({ expiresAt: NOW })), 'V2_EXPIRED', 'expiresAt <= issuedAt');
  assert.equal(refused(make({ issuedAt: NOW + 5 * 60_000, expiresAt: NOW + 6 * 60_000 })), 'V2_NOT_YET_VALID', 'issued in the future');
  // the act and the namespace
  assert.equal(refused(make({ kind: 'netget.gateway.grant' })), 'V2_WRONG_KIND');
  assert.equal(refused(make({ namespace: 'Suign.localhost' })), 'V2_NAMESPACE_MISMATCH', 'a namespace not in its canonical spelling');
  assert.equal(refused(make({ identityHash: 'nothex' })), 'V2_IDENTITY_MISMATCH');
  {
    const f = { v: 'me-proof/2', op: 'read', identityHash: HASH, keyId: 'k1', method: 'GET', path: V.claimPath(gatewayId), query: '[]', bodyHash: V.EMPTY_BODY_SHA256, nonce: nonce(), issuedAt: NOW, expiresAt: NOW + 60_000, origin, audience };
    const bytes = Codec.buildV2Bytes(f as any);
    assert.equal(refused({ bytes, signature: sign(bytes) }), 'V2_WRONG_OP', 'a read is not a claim');
  }
  assert.equal(refused({ bytes: 'me-proof/2\n{}', signature: 'x' }), 'V2_MALFORMED');
}

// ── a signed request (GET /connect/check-auth): v2 only when it binds what the v1 X-Me-Proof bound ─────────────────────
{
  const audience = 'http://127.0.0.1';
  const readBytes = (over: Record<string, unknown> = {}) => Codec.buildV2Bytes({ v: 'me-proof/2', op: 'read', identityHash: HASH, keyId: 'k1', method: 'GET', path: '/connect/check-auth', query: '[]', bodyHash: V.EMPTY_BODY_SHA256, nonce: nonce(), issuedAt: NOW, expiresAt: NOW + 60_000, origin: 'http://127.0.0.1', audience, ...over } as any);
  const used = new Set<string>();
  const base = {
    method: 'GET', path: '/connect/check-auth', query: '[]', audience, origin: 'http://127.0.0.1', now: NOW + 1000,
    anchored: (h: string) => (h === HASH ? { publicKey: rawPub, namespace: 'suign.localhost' } : h === OTHER ? { publicKey: rawPub, namespace: null } : null),
    useNonce: (n: string) => (used.has(n) ? false : (used.add(n), true)),
  };
  const check = async (bytes: string, over: Record<string, unknown> = {}, key = privateKey) => {
    const r = await V.verifyRequestProofV2({ bytes, signature: sign(bytes, key) }, { ...base, ...over } as any);
    return r.ok ? 'ACCEPTED:' + r.namespace : r.error;
  };
  const once = readBytes();
  assert.equal(await check(once), 'ACCEPTED:suign.localhost', 'the namespace comes from the anchor of the key that signed');
  assert.equal((await V.verifyRequestProofV2({ bytes: once, signature: sign(once) }, base as any)).ok, false, 'the same proof twice: replay');
  assert.equal(await check(readBytes(), { path: '/check-auth' }), 'V2_PATH_MISMATCH');
  assert.equal(await check(readBytes(), { query: '[["a","1"]]' }), 'V2_QUERY_MISMATCH');
  assert.equal(await check(readBytes(), { method: 'POST' }), 'V2_METHOD_MISMATCH');
  assert.equal(await check(readBytes(), { bodyHash: Codec.sha256Hex('x') }), 'V2_BODY_MISMATCH');
  assert.equal(await check(readBytes(), { audience: 'http://suign.localhost' }), 'V2_DOMAIN_MISMATCH', 'signed for another door');
  assert.equal(await check(readBytes({ expiresAt: NOW + 3 * 60_000 })), 'V2_LIFETIME_TOO_LONG', 'longer than v1\'s window');
  assert.equal(await check(readBytes(), { now: NOW + 61_000 }), 'V2_EXPIRED');
  assert.equal(await check(readBytes({ identityHash: OTHER })), 'V2_NAMESPACE_MISMATCH', 'an anchored key with no anchored namespace');
  assert.equal(await check(readBytes({ identityHash: 'a'.repeat(64) })), 'V2_KEY_NOT_ANCHORED');
  assert.equal(await check(readBytes(), {}, other.privateKey), 'V2_SIGNATURE_INVALID', 'a key that is not the anchored one');
  const { bytes: callBytes } = { bytes: Codec.buildV2Bytes({ v: 'me-proof/2', op: 'call', kind: V.CLAIM_KIND, identityHash: HASH, keyId: 'k1', namespace: 'suign.localhost', method: 'POST', path: '/connect/check-auth', bodyHash: V.EMPTY_BODY_SHA256, nonce: nonce(), issuedAt: NOW, expiresAt: NOW + 60_000, origin: 'http://127.0.0.1', audience } as any) };
  assert.equal(await check(callBytes), 'V2_WRONG_OP');
}

// ── GET /connect/check-auth's answer (the route is a pass-through to this) ─────────────────────────────────────────────
{
  const claims = {
    gatewayId: 'gw-1', owner: HASH, admins: { [HASH]: true }, grants: ownerClaimGrants(HASH, { [HASH]: [] }), pubkeys: { [HASH]: rawPub },
    usernames: { [HASH]: 'suign' }, namespaces: { [HASH]: 'suign.localhost' }, version: 'v', updatedAt: '',
  } as any;
  const bytes = (over: Record<string, unknown> = {}) => Codec.buildV2Bytes({ v: 'me-proof/2', op: 'read', identityHash: HASH, keyId: 'k1', method: 'GET', path: '/connect/check-auth', query: '[]', bodyHash: V.EMPTY_BODY_SHA256, nonce: nonce(), issuedAt: NOW, expiresAt: NOW + 60_000, origin: 'http://127.0.0.1', audience: 'http://127.0.0.1', ...over } as any);
  const ask = async (h: string | null, over: Record<string, unknown> = {}) => await A.answerCheckAuthV2({ header: h, method: 'GET', path: '/connect/check-auth', rawQuery: '', proto: 'http', host: '127.0.0.1', origin: 'http://127.0.0.1', mainServerName: null, claims, useNonce: V.createNonceBook(() => NOW), now: NOW + 1000, ...over } as any);
  const owner = await ask(header(bytes()));
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  assert.deepEqual(owner.body, { authenticated: true, proof: 'me-proof/2', identityHash: HASH, namespace: 'suign.localhost', isOwner: true, isAdmin: true, scopes: OWNER_CLAIM_SCOPES, gatewayId: 'gw-1' });
  const standing = C.standingFrom(owner.body);
  assert.equal(standing.role, 'owner');
  assert.equal(standing.logs, true, 'the owner reads the logs right after the claim');
  assert.equal(((await ask(null)).body as any).error, 'ME_PROOF_REQUIRED');
  assert.equal(((await ask('not-base64-json')).body as any).error, 'ME_PROOF_INVALID');
  assert.equal(((await ask(header(bytes()), { host: 'evil.example' })).body as any).error, 'NOT_THIS_DOOR', 'a host that is not one of this gateway\'s doors');
  assert.equal(((await ask(header(bytes({ audience: 'http://localhost' })))).body as any).error, 'V2_DOMAIN_MISMATCH', 'signed for localhost, asked at 127.0.0.1');
  assert.equal(((await ask(header(bytes()), { origin: 'http://other.localhost' })).body as any).error, 'V2_ORIGIN_MISMATCH');
  assert.equal((await ask(header(bytes()), { claims: { ...claims, owner: null } })).status, 503, 'unclaimed: nothing to answer');
  assert.equal((await ask(header(bytes({ audience: 'https://netget.site' })), { proto: 'https', host: 'netget.site', mainServerName: 'netget.site', origin: null })).status, 200, 'the configured main server name is a door');
  assert.equal(A.canonicalQuery('b=2&a=1'), '[["b","2"],["a","1"]]', 'query pairs in order, never sorted');
}

// ── the owner's grants after a claim ────────────────────────────────────────────────────────────────────────────────
{
  assert.ok(OWNER_CLAIM_SCOPES.includes('gateway:control:logs-read'), 'the owner may read the logs');
  for (const s of FULL_ADMIN_SCOPES) assert.ok(OWNER_CLAIM_SCOPES.includes(s), 'and holds every admin scope: ' + s);
  assert.ok(!FULL_ADMIN_SCOPES.includes('gateway:control:logs-read' as any), 'a delegated admin still gets logs only by an explicit grant');
  assert.deepEqual(ownerClaimGrants(HASH, { [HASH]: [] })[HASH], OWNER_CLAIM_SCOPES, 'empty (what the monad writes today) -> the claim scopes');
  assert.deepEqual(ownerClaimGrants(HASH, {})[HASH], OWNER_CLAIM_SCOPES, 'absent -> the claim scopes');
  assert.deepEqual(ownerClaimGrants(HASH, { [HASH]: ['apps:read'] })[HASH], ['apps:read'], 'explicit owner grants are kept');
  assert.deepEqual(ownerClaimGrants(HASH, { [HASH]: [], [OTHER]: [] })[OTHER], [], 'another admin is not touched');
  assert.deepEqual(ownerClaimGrants(null, { [OTHER]: [] }), { [OTHER]: [] }, 'no owner: nothing added');
}

// ── the page: <username>.localhost @ 127.0.0.1 ──────────────────────────────────────────────────────────────────────
{
  assert.equal(C.localClaimNamespace('suign'), 'suign.localhost');
  assert.equal(C.localClaimNamespace(' Suign.LocalHost '), 'suign.localhost', 'typed with the root, any case');
  for (const bad of ['', 'a.b', 'suign.cleaker.me', '-x', 'x_y', 'a'.repeat(64)]) assert.throws(() => C.localClaimNamespace(bad), /USERNAME_INVALID/, bad);
  assert.equal(C.doorLine('suign.localhost'), 'suign.localhost @ 127.0.0.1');
  const challenge = { gatewayId: 'gw-1', challenge: '{"gatewayId":"gw-1","nonce":"abcdefghijklmnop","purpose":"gateway-claim","timestamp":1}', state: 's', audience: 'http://127.0.0.1:8161/' };
  const op = await C.claimOperation({ challenge });
  assert.equal(P.validateOperation(op), null, 'the agent accepts the claim\'s shape');
  const admitted = await Adm.validateCall(op as any);
  assert.equal(admitted.ok, true, 'and admits it as netget.gateway.bootstrap: ' + JSON.stringify(admitted));
  assert.equal(op.audience, 'http://127.0.0.1:8161', 'the authority as an origin');
  assert.equal(op.bodyHash, Codec.sha256Hex(Codec.canonicalJson({ gatewayId: 'gw-1', challenge: challenge.challenge })), 'the hash netget recomputes');
  await assert.rejects(() => C.claimOperation({ challenge: { ...challenge, audience: null } }), /AUDIENCE_REQUIRED/);
  const read = C.checkAuthOperation({ audience: 'http://127.0.0.1' });
  assert.equal(P.validateOperation(read), null, 'the agent accepts the standing read');
  // the agent's answer must be the signer asked for, with public identity only
  const grant = { proof: 'p', identity: { namespace: 'suign.localhost', identityHash: HASH, keyId: 'k1' } };
  assert.deepEqual(C.claimProofV2({ grant, state: 's', signer: 'suign.localhost' }), { state: 's', v2: 'p' });
  assert.throws(() => C.claimProofV2({ grant, state: 's', signer: 'ana.localhost' }), /SIGNER_MISMATCH/);
  assert.throws(() => C.grantFor({ ...grant, identity: { ...grant.identity, seed: 'x' } }, 'suign.localhost'), /NOT_PUBLIC/);
}

// ── the root is the gateway's, not a constant; a root the monad does not serve is refused in words ─────────────────────
{
  assert.equal(C.claimRoot({ namespace: 'localhost' }), 'localhost');
  assert.equal(C.claimRoot({ namespace: 'Suis-MacBook-Air.local' }), 'suis-macbook-air.local', 'what the gateway declared');
  assert.equal(C.claimRoot(null), 'localhost', 'nothing declared: localhost');
  assert.equal(C.localClaimNamespace('suign', 'suis-macbook-air.local'), 'suign.suis-macbook-air.local');
  const t = (root: string | null) => ({
    gatewayIdentity: async () => ({ bootstrapped: false, owner: null }),
    verifyCode: async () => ({ ok: true, setupToken: 'tok' }),
    challenge: async () => ({ ok: true, gatewayId: 'gw-1', challenge: '{"gatewayId":"gw-1","nonce":"abcdefghijklmnop","purpose":"gateway-claim","timestamp":1}', state: 's', audience: 'http://127.0.0.1:8161', root }),
  });
  let refusal: unknown = null;
  await C.prepareClaim({ username: 'suign', setupCode: 'CODE', origin: 'http://127.0.0.1', transports: t('suis-macbook-air.local') }).catch((e: unknown) => { refusal = e; });
  assert.match(String((refusal as Error)?.message), /^ROOT_NOT_SERVED:suis-macbook-air\.local$/, 'the monad serves the hostname root: refused before the agent is asked');
  assert.match(String(C.explainClaimError(refusal)), /serves "suis-macbook-air\.local", not localhost.*ME_NAMESPACE=localhost/, 'and said in words');
  const ok = await C.prepareClaim({ username: 'suign', setupCode: 'CODE', origin: 'http://127.0.0.1', transports: t('localhost') }) as any;
  assert.equal(ok.signer, 'suign.localhost');
  const legacy = await C.prepareClaim({ username: 'suign', setupCode: 'CODE', origin: 'http://127.0.0.1', transports: t(null) }) as any;
  assert.equal(legacy.signer, 'suign.localhost', 'a gateway that does not say its root: the claim goes on and the monad decides');
  const hosted = await C.prepareClaim({ username: 'suign', setupCode: 'CODE', origin: 'http://127.0.0.1', root: 'suis-macbook-air.local', transports: t('suis-macbook-air.local') }) as any;
  assert.equal(hosted.signer, 'suign.suis-macbook-air.local', 'the root is configurable');
  assert.equal(C.explainClaimError(new Error('SETUP_CODE_REFUSED')), 'That install code was not accepted (wrong, expired or used up). Run netget claim for a new one.');
}

// ── the shared vectors (this.me tests/vectors/proof-codec.json): netget's claim check accepts the codec's own call ───
{
  const fs = await import('node:fs');
  const VEC = JSON.parse(fs.readFileSync(new URL('../../../../me/Typescript/tests/vectors/proof-codec.json', import.meta.url), 'utf8'));
  const call = VEC.v2.find((v: any) => v.fields.op === 'call');
  const proof = Codec.decodeProofHeader(call.header)!;
  const checked = V.checkClaimProofV2(proof, { gatewayId: 'vector-gw', challenge: 'Zm9vYmFyYmF6cXV4MTIzNDU2', audience: 'http://127.0.0.1:8161', origin: 'http://127.0.0.1', now: call.fields.issuedAt + 1000 });
  assert.equal(checked.ok, true, 'the vector call passes netget\'s claim check: ' + JSON.stringify(checked));
  assert.equal(await Codec.verifyProof(VEC.key.pem, proof), true, 'and verifies with the vector key');
}

console.log('me-proof-v2: ok');
