import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The gateway (setup/claim, domains, admin sessions, OpenResty install and
// status) as a package a monad mounts -- src/gateway/monadModule.mjs -- instead
// of its own Express process on :3000 plus a second monad.
//
// Disposable everything: a temp NETGET_DATA_DIR, a temp monad on port 0 with
// its own state, and requests only to that one 127.0.0.1 port. No real
// gateway, no real data dir, no real monad is read or written.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-gateway-module-'));
const dataDir = path.join(tmp, 'netget-data');
fs.mkdirSync(path.join(dataDir, 'runtime'), { recursive: true });
process.env.NETGET_DATA_DIR = dataDir;
process.env.NETGET_MONAD_NAMESPACE = 'gateway-test.me';
// the gateway's own main server (its door), as the operator set it
fs.writeFileSync(path.join(dataDir, 'xConfig.json'), JSON.stringify({ mainServerName: 'main-door.example' }));

const here = path.dirname(fileURLToPath(import.meta.url));
const modulePath = path.resolve(here, '../src/gateway/monadModule.mjs');
process.env.SEED = 'some-other-seed-the-monad-overrides';
delete process.env.NETGET_GATEWAY_SEED;
const gateway = await import(modulePath);

// ── the pure pieces ─────────────────────────────────────────────────────────

const req = (headers: Record<string, string>, p = '/x') => ({ headers, path: p }) as any;

// A browser call from this host, from a local name, or from a listed host passes;
// any other origin does not; a call without an Origin (not cross-origin) passes.
assert.equal(gateway.isAllowedOrigin(undefined, req({})), true);
assert.equal(gateway.isAllowedOrigin('https://netget.site', req({ host: 'netget.site' })), true);
assert.equal(gateway.isAllowedOrigin('https://netget.site', req({ host: '127.0.0.1:8161', 'x-forwarded-host': 'netget.site' })), true);
assert.equal(gateway.isAllowedOrigin('http://local.cleaker', req({ host: 'local.netget' })), true);
assert.equal(gateway.isAllowedOrigin('http://localhost:5173', req({ host: 'local.netget' })), true);
assert.equal(gateway.isAllowedOrigin('https://cleaker.me', req({ host: 'netget.site' }), ['cleaker.me']), true);
assert.equal(gateway.isAllowedOrigin('https://www.cleaker.me', req({ host: 'netget.site' }), ['cleaker.me']), true);
assert.equal(gateway.isAllowedOrigin('https://evil.example', req({ host: 'netget.site' })), false);
assert.equal(gateway.isAllowedOrigin('https://cleaker.me', req({ host: 'netget.site' })), false, 'not listed, not allowed');
assert.equal(gateway.isAllowedOrigin('not a url', req({ host: 'netget.site' })), false);
assert.equal(gateway.isAllowedOrigin('https://netget.site.evil.example', req({ host: 'netget.site' })), false);

assert.deepEqual(gateway.parseHostList('cleaker.me, https://Other.Me ,,'), ['cleaker.me', 'other.me']);

// The monad answers /explain and /inspect itself: the gateway never takes them.
let delegated = 0;
const handler = (_q: any, _r: any, _n: any) => { delegated += 1; };
const wrapped = gateway.delegateExcept(handler);
let passedOn = 0;
wrapped(req({}, '/explain'), {}, () => { passedOn += 1; });
wrapped(req({}, '/inspect'), {}, () => { passedOn += 1; });
wrapped(req({}, '/setup/verify-code'), {}, () => { passedOn += 1; });
assert.equal(delegated, 1);
assert.equal(passedOn, 2);

// ── against a real monad ────────────────────────────────────────────────────

const { createMonadApp } = await import('monad.ai');

const monadRoot = path.join(tmp, 'monad');
fs.mkdirSync(monadRoot, { recursive: true });
const app: any = await createMonadApp({
  cwd: monadRoot,
  seed: 'gateway-module-test-seed',
  namespace: 'gateway-test.me',
  stateDir: path.join(monadRoot, 'me-state'),
  claimDir: path.join(monadRoot, 'claims'),
  selfConfigPath: path.join(monadRoot, 'self.json'),
  selfIdentity: 'gateway-test.me',
  selfHostname: 'gateway-test.me',
  selfEndpoint: 'http://127.0.0.1:0',
  selfTags: ['local'],
  port: 0,
  guiPkgDistDir: monadRoot,
  mePkgDistDir: monadRoot,
  cleakerPkgDistDir: monadRoot,
  reactUmdDir: monadRoot,
  reactDomUmdDir: monadRoot,
  routesPath: path.join(monadRoot, 'routes.js'),
  modules: [modulePath],
  logger: false,
});

assert.deepEqual(app.monadModules.failed, [], `module failed: ${JSON.stringify(app.monadModules.failed)}`);
assert.deepEqual(app.monadModules.loaded, [modulePath]);

const server: import('node:http').Server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const origin = `http://127.0.0.1:${(server.address() as any).port}`;

try {
  const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${origin}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  // A real gateway route, answered by the real router: no setup code exists in
  // the disposable data dir, so a code is refused (401), as JSON.
  // The gateway's own main server reads this monad cross-origin (netget.site -> cleaker.me): allowed without listing it
  // anywhere; a foreign origin still is not (2026-11-09: netget.site's page got 403 ORIGIN_NOT_ALLOWED).
  const fromDoor = await post('/setup/verify-code', { code: 'nope' }, { origin: 'https://main-door.example' });
  assert.notEqual(fromDoor.status, 403, 'the main server door is an allowed origin');
  const fromElsewhere = await post('/setup/verify-code', { code: 'nope' }, { origin: 'https://evil.example' });
  assert.equal(fromElsewhere.status, 403, 'a foreign origin is still refused');
  assert.equal((await fromElsewhere.json()).error, 'ORIGIN_NOT_ALLOWED');

  const verify = await post('/setup/verify-code', { code: 'nope' });
  assert.equal(verify.status, 401);
  assert.equal((await verify.json()).ok, false);

  // netget's gateway seed is the seed this monad runs with, not a hostname-derived one.
  assert.equal(process.env.NETGET_GATEWAY_SEED, 'gateway-module-test-seed');
  const { resolveGatewaySeed } = await import('../src/kernel/netgetMonadProcess.ts');
  assert.equal(resolveGatewaySeed(), 'gateway-module-test-seed');

  // The routes reach THIS monad as their own origin, and never start another.
  assert.equal(process.env.NETGET_MONAD_ORIGIN, `http://127.0.0.1:${process.env.PORT || (server.address() as any).port}`.replace(/:undefined$/, ''), 'origin');
  const { getNetgetMonadOrigin } = await import('../src/kernel/netgetMonadProcess.ts');
  assert.equal(await getNetgetMonadOrigin(), process.env.NETGET_MONAD_ORIGIN);

  // Routes the gateway lists are there...
  const install = await fetch(`${origin}/openresty/install/availability`);
  assert.ok([200, 401, 403].includes(install.status), `install availability answered ${install.status}`);

  // ...the namespace the monad serves may call it from its own pages (cleaker.me signs
  // the claim for netget.site)...
  const own = await post('/setup/verify-code', { code: 'nope' }, { origin: 'https://gateway-test.me' });
  assert.equal(own.status, 401, 'the monad\'s own namespace is an allowed origin');

  // ...a browser call from another origin is refused before any route runs...
  const foreign = await post('/setup/verify-code', { code: 'nope' }, { origin: 'https://evil.example' });
  assert.equal(foreign.status, 403);
  assert.equal((await foreign.json()).error, 'ORIGIN_NOT_ALLOWED');

  // ...and the monad keeps answering what it always answered, its own way.
  const nrp = await fetch(`${origin}/`, { headers: { accept: 'application/json' } });
  assert.equal(nrp.status, 200);
  assert.ok((await nrp.json()).target?.nrp?.includes('gateway-test.me'));
  const explain = await post('/explain', { path: 'nothing.here' });
  assert.ok(explain.status < 500, `monad /explain answered ${explain.status}`);

  // /apps/netget/<path> reaches this monad WITH its query (2026-12-11: cleaker.me/apps/netget/?limit=1 answered all
  // 4968 blocks, ~3 MB, because the passthrough forwarded the path only). The origin is the listening port here; at
  // mount time the module only knew port 0.
  process.env.NETGET_MONAD_ORIGIN = origin;
  const json = async (p: string) => (await fetch(`${origin}${p}`, { headers: { accept: 'application/json' } })).json();
  const all = await json('/');
  assert.ok(all.count > 1, `the root read needs more than one block for this check (got ${all.count})`);
  const viaAll = await json('/apps/netget/');
  assert.equal(viaAll.count, all.count, 'no query: the same full read');
  const viaOne = await json('/apps/netget/?limit=1');
  assert.equal(viaOne.count, 1, '?limit=1 reaches the monad');
  const viaNobody = await json('/apps/netget/?identityHash=nobody');
  assert.equal(viaNobody.count, (await json('/?identityHash=nobody')).count, 'other parameters reach it too');
  assert.ok(viaNobody.count < all.count);
  const viaBlocks = await json('/apps/netget/blocks?limit=2');
  assert.equal(viaBlocks.count ?? viaBlocks.blocks?.length, Math.min(2, all.count), 'a sub-path keeps its query');
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('gateway-monad-module.test.ts: all assertions passed');
process.exit(0);
