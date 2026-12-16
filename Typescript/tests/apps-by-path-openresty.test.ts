/**
 * apps-by-path-openresty.test.ts -- apps of the tree served by path through a disposable OpenResty (docs/AppsInTheTree.md
 * step 5): the generated configuration, lua/lib/app_tree.lua in front of surface_proxy.lua and monad_proxy.lua, and the
 * gateway's real route GET /__netget/app-resolve (localNetget.js) reading a stand-in monad that holds the tree.
 *
 * The same table of cases as app-resolve.test.ts (helpers/appTreeFixture.ts), here through nginx: the gateway and the
 * dev-env's Node front answer an app path the same way. Then what only nginx has: its internal locations, the admin
 * block's /sites, and what happens when the gateway's API is down.
 *
 * Disposable only: its own data dir, a stand-in monad, an OpenResty under a temp dir. Skips without OpenResty.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const { findOpenResty, startDisposableOpenResty } = await import('./helpers/disposableOpenResty.ts');
if (!findOpenResty()) { console.log('apps-by-path-openresty: skipped (no openresty on this machine)'); process.exit(0); }

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-apps-by-path-'));
process.env.NETGET_DATA_DIR = dataDir;
process.env.NETGET_MONAD_NAMESPACE = 'localhost';
process.env.MONAD_NETGET_DISABLED = '1';
delete process.env.NETGET_SITES_DIR;
delete process.env.MONAD_INTERNAL_TOKEN;

const { FIXTURE_TREE, APP_PATH_CASES, ANY_APP_MARKER, writeFixtureReleases, startStandInMonad, startGatewayApi } = await import('./helpers/appTreeFixture.ts');

const monad = await startStandInMonad(FIXTURE_TREE);
process.env.NETGET_MONAD_ORIGIN = monad.origin;
writeFixtureReleases(path.join(dataDir, 'sites'));
const api = await startGatewayApi();
const ng = await startDisposableOpenResty({ backendPort: api.port, luaRoot: path.resolve('src/modules/NetGetX/OpenResty/lua') });

type Res = { status: number; headers: http.IncomingHttpHeaders; text: string };
const call = (host: string, p: string, method = 'GET') => new Promise<Res>((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: ng.httpPort, path: p, method, headers: { Host: host, Accept: 'text/html' } }, (res) => {
    let text = ''; res.on('data', (c) => (text += c)); res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
  });
  req.on('error', reject); req.end();
});

try {
  // ── the shared table, through nginx ───────────────────────────────────────────────────────────────────────────────
  for (const c of APP_PATH_CASES) {
    const r = await call(c.host, c.path, c.method ?? 'GET');
    const tag = `nginx, ${c.name}`;
    if (c.kind === 'file') {
      assert.equal(r.status, 200, tag); assert.equal(r.headers['x-netget-app'], 'file', tag);
      assert.equal(r.headers['cache-control'], 'no-cache', tag);
      if (c.method === 'HEAD') assert.equal(r.text, '', tag); else if (c.marker) assert.ok(r.text.includes(c.marker), tag);
      if (c.contentType) assert.match(String(r.headers['content-type']), c.contentType, tag);
    } else if (c.kind === 'redirect') {
      assert.equal(r.status, 308, tag);
      assert.equal(r.headers.location?.replace(/^https?:\/\/[^/]+/, ''), c.location, tag);
    } else if (c.kind === 'refused') {
      assert.equal(r.status, 404, tag); assert.ok(r.text.includes(String(c.reason)), tag);
      assert.equal(r.headers['x-netget-app'], `refused; ${c.reason}`, tag);
      assert.doesNotMatch(r.text, ANY_APP_MARKER, tag);
    } else {
      // not an app of the tree: what answered before (the root's monad, the registry), never an app, never refused here
      assert.equal(r.headers['x-netget-app'], undefined, tag);
      assert.doesNotMatch(r.text, ANY_APP_MARKER, tag);
    }
  }

  // ── what only nginx has ───────────────────────────────────────────────────────────────────────────────────────────
  let r = await call('localhost', '/sites/nothing/');
  assert.equal(r.status, 404, 'a site the tree does not serve, on the admin block');
  r = await call('localhost', '/__netget_sites/fulltrailer/r3/index.html');
  assert.equal(r.status, 404, 'the internal sites location is not reachable from outside'); assert.doesNotMatch(r.text, ANY_APP_MARKER);
  r = await call('sui.localhost', '/__netget_app_resolve?u=/apps/fulltrailer/');
  assert.doesNotMatch(r.text, /"kind"/, 'the internal resolve location is not reachable from outside');

  // the monad down, the gateway's API up: an app path of this root is unavailable (503), not passed on
  await monad.close();
  r = await call('sui.localhost', '/apps/fulltrailer/');
  assert.equal(r.status, 503, 'tree unreadable'); assert.equal(r.headers['x-netget-app'], 'unavailable');
  assert.doesNotMatch(r.text, ANY_APP_MARKER);
  r = await call('a.b.localhost', '/apps/fulltrailer/');
  assert.notEqual(r.headers['x-netget-app'], 'unavailable', 'not an app path of this root: decided by the grammar, still a fallback');

  // the gateway's API down: 503 for an app path, never another authority in its place
  await api.close();
  r = await call('sui.localhost', '/apps/fulltrailer/');
  assert.equal(r.status, 503); assert.equal(r.headers['x-netget-app'], 'unavailable');
  r = await call('localhost', '/apps/fulltrailer/');
  assert.equal(r.status, 503, 'the root host too (the one changed case: a registered process there is not reached by name while the API is down)');
  r = await call('127.0.0.1', '/apps/fulltrailer/');
  assert.notEqual(r.headers['x-netget-app'], 'unavailable', 'the machine address is never the tree: decided without asking');
  r = await call('sui.localhost', '/other/path');
  assert.notEqual(r.headers['x-netget-app'], 'unavailable', 'what is not an app path is untouched (whatever the handler answers)');

  console.log(`apps-by-path-openresty: ok (${APP_PATH_CASES.length} cases through nginx)`);
} finally {
  await ng.stop().catch(() => {});
  await api.close().catch(() => {}); await monad.close().catch(() => {});
  fs.rmSync(dataDir, { recursive: true, force: true });
}
