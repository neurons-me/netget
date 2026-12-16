import assert from 'node:assert/strict';

// The old domain records (users.<owner>.domains) move to the root's tree: runtime/domainsMigrate.ts plans (and, with
// --apply, writes signed). The signed write against a real monad is covered by signed-tree-write-monad-e2e.test.ts;
// this covers the plan. (A pre-.me sqlite source existed until 2026-12-16; no installation had rows left in it.)

const { runDomainsMigrate, describeMigrationPlan } = await import('../src/runtime/domainsMigrate.ts');

const rows = [
  { domain: 'legacy-one.example', type: 'server', target: '127.0.0.1:8181', owner: 'netget' },
  { domain: 'legacy-two.example', type: 'server', target: '127.0.0.1:8182' },
  { domain: 'legacy-bareport.example', type: 'server', target: '127.0.0.1:8181', owner: 'netget' },
  { domain: 'someone-else.example', type: 'server', target: '127.0.0.1:9000', owner: 'ana' },
  { domain: 'same.example', type: 'server', target: '127.0.0.1:7000' },
  { domain: 'conflict.example', type: 'server', target: '127.0.0.1:7001' },
  { domain: 'notype.example', target: '127.0.0.1:7002' },
];

// ── the plan against what the root already holds ──
const ROOT = 'gw.test';
const rootDomains = { same__DOT__example: { type: 'server', target: '127.0.0.1:7000' }, conflict__DOT__example: { type: 'server', target: '127.0.0.1:9999' } };
let writes = 0;
const report = await runDomainsMigrate({
  root: ROOT,
  readLegacy: async () => rows,
  readRootDomains: async () => rootDomains,
  write: async () => { writes += 1; return { ok: true, status: 200, body: null }; },
});
assert.equal(writes, 0, 'without apply nothing is written');
assert.equal(report.applied, undefined);
const plan = report.plan;
assert.deepEqual(plan.events.map((e) => [e.namespace, e.path, e.data]), [
  [ROOT, 'netget.domains.legacy-bareport__DOT__example', { type: 'server', target: '127.0.0.1:8181' }],
  [ROOT, 'netget.domains.legacy-one__DOT__example', { type: 'server', target: '127.0.0.1:8181' }],
  [ROOT, 'netget.domains.legacy-two__DOT__example', { type: 'server', target: '127.0.0.1:8182' }],
]);
assert.deepEqual(plan.same, ['same.example']);
assert.deepEqual(plan.conflicts.map((c) => c.domain), ['conflict.example'], 'a different record in the tree is never overwritten');
assert.deepEqual(plan.needsOwner, [{ domain: 'someone-else.example', owner: 'ana' }], "another owner's domain goes to their node, signed by them");
assert.deepEqual(plan.skipped.map((s) => s.domain), ['notype.example']);
const text = describeMigrationPlan(plan).join('\n');
assert.match(text, /To write \(3\)/);
assert.match(text, /! conflict\.example/);
assert.match(text, /~ someone-else\.example\s+\(ana\)/);

// ── apply: needs the signer and the origin; the signer must be the root's ──
await assert.rejects(runDomainsMigrate({ root: ROOT, readLegacy: async () => rows, readRootDomains: async () => rootDomains, apply: true }), /root owner/);
const notRoot = { namespace: `ana.${ROOT}`, identityHash: 'x', publicKey: 'y', sign: async () => 'z' };
await assert.rejects(runDomainsMigrate({
  root: ROOT, readLegacy: async () => rows, readRootDomains: async () => rootDomains, apply: true, origin: 'http://m', signer: async () => notRoot,
}), /belong to gw\.test/);

// apply with a refusing monad: nothing reported as moved
const refused = await runDomainsMigrate({
  root: ROOT, readLegacy: async () => rows, readRootDomains: async () => rootDomains, apply: true, origin: 'http://m',
  signer: async () => ({ ...notRoot, namespace: ROOT }),
  write: async () => ({ ok: false, status: 403, body: { error: 'NAMESPACE_WRITE_FORBIDDEN' } }),
});
assert.equal(refused.applied?.ok, false);
assert.match(String(refused.applied?.error), /403/);
assert.deepEqual(refused.applied?.verified, []);

console.log('migrate-legacy-domains ok');
