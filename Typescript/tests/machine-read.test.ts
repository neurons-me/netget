// machine-read.test.ts -- the Namespaces page reads its machine honestly (machineRead.js, no React):
//   * a failed read is "not known" / unreachable, never an empty list; `empty` only from a valid answer that listed none;
//   * an HTML page with 200 is never data;
//   * nothing is inferred from an unrelated answer (no monad name, no "answering" from /apps-tree);
//   * every read keeps its provenance (source, authority, state, time).
import assert from 'node:assert/strict';
import { readSource, readMachine, machineFromReads, MACHINE_SOURCES } from '../src/htmls/Netget-REACT/frontend_local/src/session/machineRead.js';

const T = new Date('2026-12-18T23:30:00.000Z');
const now = () => T;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const html = (status = 200) => new Response('<!doctype html><html><body>app</body></html>', { status, headers: { 'content-type': 'text/html' } });
const fake = (routes: Record<string, () => Response | Promise<Response>>) => async (path: string) => {
  const r = routes[path];
  if (!r) throw new TypeError('fetch failed');
  return r();
};

const GOOD = {
  [MACHINE_SOURCES.declared]: () => json({ namespace: 'localhost', mainServerName: null }),
  [MACHINE_SOURCES.appsTree]: () => json({ success: true, root: 'localhost', apps: [{ name: 'neurons.me', entry: 'static', owner: 'localhost', source: 'root', releaseOnThisMachine: true, domains: [] }], notServed: [] }),
  [MACHINE_SOURCES.domains]: () => json({ success: true, domains: [], count: 0 }),
};

// ── readSource classifies, never throws ─────────────────────────────────────────────────────────────────────────────
{
  const ok = await readSource('declared', { fetchImpl: fake(GOOD) as any, now });
  assert.equal(ok.readState, 'ok');
  assert.equal(ok.source, 'GET /main-server-namespace');
  assert.equal(ok.authority, 'this gateway');
  assert.equal(ok.observedAt, T.toISOString());
  assert.equal((await readSource('appsTree', { fetchImpl: fake({ [MACHINE_SOURCES.appsTree]: () => html(200) }) as any, now })).readState, 'not-json', 'an HTML page with 200 is never data');
  assert.equal((await readSource('domains', { fetchImpl: fake({}) as any, now })).readState, 'unreachable', 'a network failure is unreachable');
  const refused = await readSource('appsTree', { fetchImpl: fake({ [MACHINE_SOURCES.appsTree]: () => json({ ok: false }, 502) }) as any, now });
  assert.deepEqual([refused.readState, refused.status], ['http-error', 502]);
  assert.equal((await readSource('appsTree', { fetchImpl: fake({ [MACHINE_SOURCES.appsTree]: () => json({ success: true }) }) as any, now })).readState, 'invalid', 'no apps array: unexpected shape');
  assert.equal((await readSource('domains', { fetchImpl: fake({ [MACHINE_SOURCES.domains]: () => new Response('{', { headers: { 'content-type': 'application/json' } }) }) as any, now })).readState, 'not-json', 'broken JSON');
}

// ── all good: what the reads establish, and only that ───────────────────────────────────────────────────────────────
{
  const m = machineFromReads(await readMachine({ fetchImpl: fake(GOOD) as any, now }));
  assert.equal(m.mainServer, null);
  assert.equal(m.mainServerUnknown, false, 'a valid answer with no main server name: none set (known)');
  assert.equal(m.namespaces.length, 1);
  assert.deepEqual(m.namespaces[0].states, ['declared'], 'declared by the gateway; nothing about a monad');
  assert.equal('monad' in m.namespaces[0], false, 'no monad name: these reads do not say which monad answers');
  assert.equal('live' in m.namespaces[0], false, '/apps-tree answering is not "the monad is answering"');
  assert.equal(m.namespacesUnknown, undefined);
  assert.match(m.coverage, /only this gateway's own root/i, 'the coverage is said');
  const b = m.branches.localhost;
  assert.equal(b.apps.length, 1);
  assert.deepEqual(b.domains, [], 'a valid empty domains answer is empty (known)');
  assert.equal(b.domainsUnknown, undefined);
  assert.deepEqual(m.sources.map((s: any) => [s.source, s.readState]), [['GET /main-server-namespace', 'ok'], ['GET /apps-tree', 'ok'], ['GET /domains', 'ok']]);
  assert.ok(m.sources.every((s: any) => s.observedAt === T.toISOString() && s.authority === 'this gateway'), 'every read keeps when and who');
  assert.match(m.sources[2].established, /0 domain\(s\) \(empty\)/);
}

// ── domains fail, apps fine: apps kept, domains NOT KNOWN (never "none") ───────────────────────────────────────────
{
  const m = machineFromReads(await readMachine({ fetchImpl: fake({ ...GOOD, [MACHINE_SOURCES.domains]: () => html(200) }) as any, now }));
  const b = m.branches.localhost;
  assert.equal(b.apps.length, 1, 'the apps of the root stay');
  assert.equal('domains' in b, false, 'no domains list at all');
  assert.match(b.domainsUnknown, /page, not data/);
  assert.equal(m.sources[2].readState, 'not-json');
}

// ── everything unreachable: not known, never "none" ───────────────────────────────────────────────────────────────
{
  const m = machineFromReads(await readMachine({ fetchImpl: fake({}) as any, now }));
  assert.equal(m.namespaces.length, 0);
  assert.match(m.namespacesUnknown, /did not answer/, 'the list is not known, and says why');
  assert.equal(m.mainServerUnknown, true, 'no answer: the main server name is not known (not "none set")');
  assert.deepEqual(m.branches, {});
  assert.ok(m.sources.every((s: any) => s.readState === 'unreachable'));
}

// ── declaration failed, tree answered: its root is listed, but not as "declared" ──────────────────────────────────
{
  const m = machineFromReads(await readMachine({ fetchImpl: fake({ ...GOOD, [MACHINE_SOURCES.declared]: () => json({}, 503) }) as any, now }));
  assert.deepEqual(m.namespaces.map((n: any) => [n.name, n.states]), [['localhost', ['unknown']]], 'known from the tree only: not declared');
  assert.equal(m.mainServerUnknown, true);
}

// ── the tree is of another root than the one declared: its apps are not copied under the declared root ─────────────
{
  const other = { ...GOOD, [MACHINE_SOURCES.appsTree]: () => json({ success: true, root: 'cleaker.me', apps: [{ name: 'x', entry: 'static', owner: 'cleaker.me', source: 'root', releaseOnThisMachine: true, domains: [] }], notServed: [] }) };
  const m = machineFromReads(await readMachine({ fetchImpl: fake(other) as any, now }));
  assert.equal(m.branches.localhost.apps, undefined, "never another root's apps");
  assert.match(m.branches.localhost.error, /cleaker\.me, not localhost/);
}

console.log('machine-read: ok');
