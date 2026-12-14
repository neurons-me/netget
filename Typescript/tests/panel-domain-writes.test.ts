// The panel's domain writes (frontend_local/src/utils/domainWrites.js): signed by the signed-in session, in its own node
// of the tree, checked with the gateway's own rules before anything is signed.
import assert from 'node:assert/strict';
import {
  domainKey, domainWriter, domainRecord, writeDomain, removeDomain, refreshRouting, checkConnections, checkRoute,
} from '../src/htmls/Netget-REACT/frontend_local/src/utils/domainWrites.js';

const ROOT = 'gw.test';
// A session whose identity holds `holds` (the namespaces the monad would accept a signed write into).
const calls: Array<[string, unknown, string]> = [];
const sessionHolding = (active: string, holds: string[]) => ({
  signAndWrite: async (expression: string, value: unknown, options: { namespace?: string } = {}) => {
    const target = options.namespace || active;
    if (!holds.includes(target)) throw Object.assign(new Error('NAMESPACE_WRITE_FORBIDDEN'), { status: 403, code: 'NAMESPACE_WRITE_FORBIDDEN' });
    calls.push([expression, value, target]);
    return { ok: true };
  },
});
const ctxAs = (namespace: string, holds: string[] = [namespace], authenticated = true) =>
  ({ authenticated, session: sessionHolding(namespace, holds), semanticNamespace: namespace });

// who signs
assert.equal(domainKey(' Shop.Example.COM '), 'shop__DOT__example__DOT__com');
assert.equal(domainWriter(null, ROOT).reason, 'SIGN_IN');
assert.equal(domainWriter(ctxAs(ROOT, [ROOT], false), ROOT).reason, 'SIGN_IN', 'an unauthenticated session signs nothing');
assert.equal(domainWriter({ authenticated: true, session: {}, semanticNamespace: ROOT }, ROOT).reason, 'SIGN_IN', 'a session that cannot sign');
assert.equal(domainWriter(ctxAs(ROOT), '').reason, 'NO_ROOT');
assert.equal((domainWriter(ctxAs(`ana.${ROOT}`), ROOT) as any).ok, true, 'a node of the root may write');
assert.equal(domainWriter(ctxAs('ana.other.test'), ROOT).reason, 'FOREIGN');
assert.equal(domainWriter(ctxAs(`ana.x${ROOT}`), ROOT).reason, 'FOREIGN', 'a suffix that is not a label boundary is foreign');

// where it goes: the root when the identity holds it, its own node when the monad refuses the root
const owner = domainWriter(ctxAs(`owner.${ROOT}`, [`owner.${ROOT}`, ROOT]), ROOT) as any;
assert.deepEqual(await writeDomain(owner, 'Shop.Example', { type: 'server', target: '127.0.0.1:4000' }), { where: 'root', namespace: ROOT });
assert.deepEqual(await removeDomain(owner, 'old.example'), { where: 'root', namespace: ROOT });
const ana = domainWriter(ctxAs(`ana.${ROOT}`), ROOT) as any;
assert.deepEqual(await writeDomain(ana, 'ana.example', { type: 'static', target: '/srv/ana' }), { where: 'node', namespace: `ana.${ROOT}` });
assert.deepEqual(calls, [
  ['netget.domains.shop__DOT__example', { type: 'server', target: '127.0.0.1:4000' }, ROOT],
  ['netget.domains.old__DOT__example', null, ROOT],
  ['netget.domains.ana__DOT__example', { type: 'static', target: '/srv/ana' }, `ana.${ROOT}`],
], 'a write is the record, a removal is null; each where its identity may write');
// any other failure is the answer, not a reason to write somewhere else
const broken = { ok: true, root: ROOT, namespace: `ana.${ROOT}`, session: { signAndWrite: async () => { throw Object.assign(new Error('MONAD_UNREACHABLE'), { status: 502 }); } } };
await assert.rejects(writeDomain(broken, 'x.example', { type: 'static', target: '/srv' }), /MONAD_UNREACHABLE/);

// what is written: only what an owner declares
assert.deepEqual(domainRecord({ type: 'Server', target: ' 127.0.0.1:4000 ' }), { type: 'server', target: '127.0.0.1:4000' });
assert.deepEqual(domainRecord({ type: 'redirect', target: 'https://x', connections: [], identity: '' }), { type: 'redirect', target: 'https://x' });
const conns = [{ prefix: '/api/fuel', target: '127.0.0.1:4001' }];
assert.deepEqual(domainRecord({ type: 'server', target: '127.0.0.1:4000', connections: conns, identity: 'abc' }),
  { type: 'server', target: '127.0.0.1:4000', connections: conns, identity: 'abc' });

// the gateway's rules, before signing
assert.equal(checkRoute('server', '127.0.0.1:4000').ok, true);
assert.equal(checkRoute('server', '127.0.0.1:443').ok, false, 'a gateway port is not a destination');
assert.equal(checkRoute('redirect', 'javascript:alert(1)').ok, false);
assert.equal(checkRoute('nonsense', 'x').ok, false);
assert.deepEqual(checkConnections(conns), { ok: true, connections: conns });
assert.equal(checkConnections([{ prefix: '/domains', target: '127.0.0.1:4001' }]).ok, false, 'a reserved prefix');
const dup = checkConnections([...conns, ...conns]);
assert.equal(dup.ok, false);
assert.match((dup as any).message, /línea 2/);
assert.equal(checkConnections([{ prefix: '/api/fuel', target: '10.0.0.5:4001' }]).ok, false, 'only loopback targets');
assert.equal(checkConnections([{ prefix: '/api', target: '127.0.0.1:4001' }]).ok, false, '/api is above /api/v1, which the monad answers');

// the rebuild request
const asked: Array<[string, any]> = [];
const ok = await refreshRouting(async (p: string, init: any) => { asked.push([p, init]); return new Response(JSON.stringify({ success: true, applied: 3 }), { status: 200 }); });
assert.deepEqual(ok, { success: true, applied: 3 });
assert.equal(asked[0][0], '/domains/refresh');
assert.equal(asked[0][1].method, 'POST');
await assert.rejects(refreshRouting(async () => new Response(JSON.stringify({ error: 'An admin session of this gateway is required.' }), { status: 403 })), /admin session/);

console.log('panel-domain-writes.test.ts: all assertions passed');
