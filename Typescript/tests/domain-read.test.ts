// domainRead.ts: one view of the domains while two stores exist -- the tree first, the legacy store for the rest.
import assert from 'node:assert/strict';
import { mergeDomains, readDomains, readDomain } from '../src/runtime/domainRead.ts';
import type { DomainTreeView } from '../src/runtime/domainTree.ts';

const tree: DomainTreeView = {
  served: [
    { domain: 'gw.example', type: 'redirect', target: 'https://x.example', source: 'root', owner: 'gw.test' },
    { domain: 'ana.example', type: 'proxy', target: '127.0.0.1:4100', source: 'node', owner: 'ana.gw.test',
      connections: [{ path: '/api', target: '127.0.0.1:4000' }] },
  ],
  notServed: [{ domain: 'changed.example', owner: 'bob.gw.test', reason: 'CONFIG_CHANGED' }],
};
const legacy = [
  // Moved to the tree: the old record must not shadow it, whatever it says.
  { domain: 'GW.example', type: 'proxy', target: '127.0.0.1:9999', owner: 'netget', sslCertificate: '/old/cert' },
  { domain: 'old.example', type: 'static', target: '/srv/old', owner: 'netget', email: 'ops@old.example', sslMode: 'letsencrypt' },
  { type: 'proxy', target: '127.0.0.1:1' }, // no domain: not a record
  // The tree speaks for this name (not served: changed after approval): the old record does not come back.
  { domain: 'changed.example', type: 'proxy', target: '127.0.0.1:2', owner: 'netget' },
];
const certs: Record<string, { cert: string; key: string }> = { 'gw.example': { cert: '/le/gw/fullchain.pem', key: '/le/gw/privkey.pem' } };
const certOf = (d: string) => certs[d] ?? null;

const merged = mergeDomains(tree, legacy, certOf);
assert.deepEqual(merged.map((d) => [d.domain, d.source]), [
  ['gw.example', 'root'], ['ana.example', 'node'], ['old.example', 'legacy'],
], 'tree first, then legacy only for names the tree lacks (case-insensitive); a row without a name is dropped');

const gw = merged[0];
assert.equal(gw.type, 'redirect');
assert.equal(gw.target, 'https://x.example', 'the tree wins over the legacy record of the same name');
assert.equal(gw.sslCertificate, '/le/gw/fullchain.pem', 'a tree domain takes its certificate from disk');
assert.equal(gw.sslCertificateKey, '/le/gw/privkey.pem');
assert.equal(gw.semanticPath, 'gw.test.netget.domains.gw__DOT__example');

const ana = merged[1];
assert.equal(ana.owner, 'ana.gw.test');
assert.equal(ana.sslCertificate, undefined, 'no certificate on disk, none invented');
assert.deepEqual(ana.connections, [{ path: '/api', target: '127.0.0.1:4000' }]);

const old = merged[2];
assert.equal(old.email, 'ops@old.example', 'a legacy record keeps its own fields');
assert.equal(old.sslMode, 'letsencrypt');
assert.ok(!merged.some((d) => d.domain === 'changed.example'), 'a domain the tree does not serve is not listed');

// readDomains / readDomain with injected readers.
const opts = { readTree: async () => tree, readLegacy: async () => legacy, certOf };
assert.equal((await readDomains(opts)).length, 3);
assert.equal((await readDomain('ANA.example', opts))?.source, 'node', 'lookup is case-insensitive');
assert.equal(await readDomain('missing.example', opts), undefined);
assert.equal(await readDomain('', opts), undefined);

// A failed tree read is a failure, never an empty list that would hide the tree's domains.
await assert.rejects(readDomains({ ...opts, readTree: async () => { throw new Error('monad down'); } }), /monad down/);

// A record the root wrote as null is a removal: not served, and it hides the old record of that name; a withdrawn
// (null) approval is simply no approval.
const { readDomainTree } = await import('../src/runtime/domainTree.ts');
const branches: Record<string, unknown> = {
  'gw.test netget/domains': { gone__DOT__example: null, kept__DOT__example: { type: 'redirect', target: 'https://k.example' } },
  'gw.test netget/hosting': { withdrawn__DOT__example: null },
};
const view = await readDomainTree('gw.test', async (ns, p) => branches[`${ns} ${p}`]);
assert.deepEqual(view.served.map((d) => d.domain), ['kept.example']);
assert.deepEqual(view.notServed, [{ domain: 'gone.example', owner: 'gw.test', reason: 'REMOVED' }]);
const afterRemoval = mergeDomains(view, [{ domain: 'gone.example', type: 'proxy', target: '127.0.0.1:3', owner: 'netget' }], certOf);
assert.deepEqual(afterRemoval.map((d) => d.domain), ['kept.example'], 'a removed domain does not come back from the old store');

console.log('domain-read.test.ts: all assertions passed');
