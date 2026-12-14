import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// The pre-.me sqlite `domains` table moves to the root's tree, not to the old kernel store: migrateLegacyDomains.ts
// only reads it, and runtime/domainsMigrate.ts plans (and, with --apply, writes signed). The signed write against a
// real monad is covered by signed-tree-write-monad-e2e.test.ts; this covers reading the file and the plan.

if (spawnSync('sqlite3', ['-version']).status !== 0) {
  console.log('migrate-legacy-domains: skipped (no sqlite3 CLI on this machine)');
  process.exit(0);
}

const sqlitePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'netget-migrate-sqlite-')), 'domains.db');
const sql = `
  CREATE TABLE domains (
    domain TEXT PRIMARY KEY, subdomain TEXT, email TEXT, sslMode TEXT,
    sslCertificate TEXT, sslCertificateKey TEXT, target TEXT, type TEXT,
    projectPath TEXT, rootDomain TEXT, owner TEXT, nginxConfig TEXT
  );
  INSERT INTO domains (domain, email, sslMode, sslCertificate, sslCertificateKey, target, type, owner)
  VALUES ('legacy-one.example', 'admin@neurons.me', 'letsencrypt', '/etc/letsencrypt/live/legacy-one.example/fullchain.pem', '/etc/letsencrypt/live/legacy-one.example/privkey.pem', '127.0.0.1:8181', 'server', 'netget');
  INSERT INTO domains (domain, email, sslMode, target, type) VALUES ('legacy-two.example', 'admin@neurons.me', 'none', '127.0.0.1:8182', 'server');
  INSERT INTO domains (domain, email, sslMode, target, type, owner) VALUES ('legacy-bareport.example', 'admin@neurons.me', 'none', '8181', 'server', 'netget');
  INSERT INTO domains (domain, target, type, owner) VALUES ('someone-else.example', '127.0.0.1:9000', 'server', 'ana');
  INSERT INTO domains (domain, target, type) VALUES ('same.example', '127.0.0.1:7000', 'server');
  INSERT INTO domains (domain, target, type) VALUES ('conflict.example', '127.0.0.1:7001', 'server');
  INSERT INTO domains (domain, target) VALUES ('notype.example', '127.0.0.1:7002');
  INSERT INTO domains (domain) VALUES ('');
`;
const made = spawnSync('sqlite3', [sqlitePath], { input: sql, encoding: 'utf8' });
if (made.status !== 0) throw new Error(made.stderr || `sqlite3 fixture setup failed (exit ${made.status})`);

const { readSqliteLegacyRows } = await import('../src/modules/NetGetX/Domains/migrateLegacyDomains.ts');
const { runDomainsMigrate, describeMigrationPlan } = await import('../src/runtime/domainsMigrate.ts');

// ── reading the file ──
const rows = readSqliteLegacyRows(sqlitePath);
assert.equal(rows.length, 7, 'the blank-domain row is not a record');
const byName = Object.fromEntries(rows.map((r) => [r.domain, r]));
assert.deepEqual(byName['legacy-one.example'], { domain: 'legacy-one.example', type: 'server', target: '127.0.0.1:8181', owner: 'netget' },
  'only what an owner declares is carried: certificate paths, email and sslMode stay out of the tree');
assert.equal(byName['legacy-bareport.example'].target, '127.0.0.1:8181', 'a bare port becomes 127.0.0.1:<port> (proxy_pass needs host:port)');
assert.equal(byName['legacy-two.example'].owner, undefined, 'no owner: the installation\'s');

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
