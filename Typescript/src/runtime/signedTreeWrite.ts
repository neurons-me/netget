// signedTreeWrite.ts -- a signed write to the tree from the CLI, the same write the panel makes in the browser.
//
// The browser session (this.gui createCleakerSession.signAndWrite) signs
//   normalizeProofMessage({ operation: 'write', expression, value, identityHash, namespace, expectedHeadHash })
// with the Ed25519 key deriveBranchProofSeed(compoundSeed, username) -- the key whose public half the monad stored when
// the namespace was claimed (cleaker prove()). This module derives the same key from the same username and password,
// so the monad cannot tell a CLI write from a panel write, and checks it exactly the same way.
//
// The password is used once to derive the key and is never stored or sent. Only identities whose root is the compound
// seed (username + password) can sign here; an identity with a random root (recovery phrase) signs from the panel.
// The internal token is never sent: a write to the tree is the owner's, not this installation's.
import ME from 'this.me';
import * as ThisMe from 'this.me';

const ME_RESEED = Symbol.for('me.internal.reseed');
const ME_IDENTITY = Symbol.for('me.identity');
const ME_SEED = Symbol.for('me.seed');

type MeCrypto = {
  deriveBranchProofSeed(seed: string, expression: string): Promise<Uint8Array | string>;
  importEd25519SigningKey(seed: Uint8Array | string): Promise<{ privateKey: CryptoKey; publicKey: CryptoKey }>;
  signEd25519Proof(privateKey: CryptoKey, message: string): Promise<string>;
  normalizeProofMessage(fields: Record<string, unknown>): string;
};
const meCrypto = ThisMe as unknown as MeCrypto;

export interface TreeSigner {
  /** The namespace this signer writes to (`<username>.<root>`, or the root itself for the root's owner). */
  namespace: string;
  identityHash: string;
  /** Raw Ed25519 public key, base64url (what the monad holds from the claim). */
  publicKey: string;
  sign(message: string): Promise<string>;
}

/**
 * The signer for `namespace`, from the owner's username and password. Nothing is kept but the derived key, inside
 * the returned closure.
 */
export async function ownerSigner(username: string, password: string, namespace: string): Promise<TreeSigner> {
  const who = String(username || '').trim();
  const ns = String(namespace || '').trim().toLowerCase();
  if (!who) throw new Error('A username is required to sign.');
  if (!password) throw new Error('A password is required to sign.');
  if (!ns) throw new Error('A namespace is required to sign.');

  const kernel: any = new (ME as any)();
  kernel[ME_RESEED](who, password);
  const seed = String(kernel[ME_SEED] ?? '').trim();
  const identityHash = String(kernel[ME_IDENTITY]?.hash ?? '').trim();
  if (!seed || !/^[0-9a-f]{64}$/.test(identityHash)) throw new Error('.me did not derive an identity from these credentials.');

  const { privateKey, publicKey } = await meCrypto.importEd25519SigningKey(await meCrypto.deriveBranchProofSeed(seed, who));
  const raw = Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64url');
  return { namespace: ns, identityHash, publicKey: raw, sign: (m: string) => meCrypto.signEd25519Proof(privateKey, m) };
}

export interface SignedWriteResult {
  ok: boolean;
  status: number;
  body: any;
}

/**
 * One signed write of `value` at `expression` in the signer's namespace, through the monad at `origin`.
 * A head that moved between the read and the write (409) is retried once with the new head.
 */
export async function signedTreeWrite(
  origin: string,
  signer: TreeSigner,
  expression: string,
  value: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<SignedWriteResult> {
  const base = String(origin || '').replace(/\/+$/, '');
  const namespace = signer.namespace;
  const headers = { accept: 'application/json', 'content-type': 'application/json', 'x-forwarded-host': namespace };
  let last: SignedWriteResult = { ok: false, status: 0, body: null };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const headRes = await fetchImpl(`${base}/api/v1/write-head?namespace=${encodeURIComponent(namespace)}`, { headers });
    const head = await headRes.json().catch(() => null);
    if (!headRes.ok) return { ok: false, status: headRes.status, body: head };
    const expectedHeadHash = head?.expectedHeadHash ?? null;
    const fields = { operation: 'write', expression, value, identityHash: signer.identityHash, namespace, expectedHeadHash };
    const signedPayload = meCrypto.normalizeProofMessage(fields);
    const signature = await signer.sign(signedPayload);
    const res = await fetchImpl(`${base}/`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...fields, signature, signedPayload }),
    });
    const body = await res.json().catch(() => null);
    last = { ok: res.ok, status: res.status, body };
    if (res.status !== 409) return last;
  }
  return last;
}
