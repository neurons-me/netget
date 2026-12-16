/**
 * apps-by-path-openresty.test.ts -- apps of the tree served by path through a disposable OpenResty (docs/AppsInTheTree.md
 * step 5): the generated configuration, lua/lib/app_tree.lua in front of surface_proxy.lua and monad_proxy.lua, and the
 * gateway's real route GET /__netget/app-resolve (localNetget.js) reading a stand-in monad that holds the tree.
 *
 *   localhost/apps/<name>/           the root's own app
 *   <handle>.localhost/apps/<name>/  the user's own app, else the root's app marked inherit
 *   anything that is not an app of the tree goes where it went before (not asserted here beyond "not the app")
 *
 * Disposable only: its own data dir, a stand-in monad, an OpenResty under a temp dir. Skips without OpenResty.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const { findOpenResty, startDisposableOpenResty } = await import('./helpers/disposableOpenResty.ts');
if (!findOpenResty()) { console.log('apps-by-path-openresty: skipped (no openresty on this machine)'); process.exit(0); }

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-apps-by-path-'));
process.env.NETGET_DATA_DIR = dataDir;
process.env.NETGET_MONAD_NAMESPACE = 'localhost';
process.env.MONAD_NETGET_DISABLED = '1';
delete process.env.NETGET_SITES_DIR;
delete process.env.MONAD_INTERNAL_TOKEN;

const { appConfigHash } = await import('../src/runtime/appTree.ts');

// ── the tree, held by a stand-in monad (GET /<path> with x-forwarded-host = the namespace) ────────────────────────────
const ROOT = 'localhost';
const tree: Record<string, Record<string, unknown>> = {
  [ROOT]: {
    netget: {
      apps: {
        fulltrailer: { entry: 'static', release: 'r3', inherit: true },
        wiki: { entry: 'static', release: 'w1' },                 // not inherited
        polls: { entry: 'static', release: 'not-here', inherit: true },
        escape: { entry: 'static', release: 'e1' },
      },
      appHosting: { api: { owner: 'sui.localhost', configHash: appConfigHash({ entry: 'server' }) } },
    },
  },
  'sui.localhost': { netget: { apps: { fulltrailer: { entry: 'static', release: 'mine-1' }, broken: { entry: 'static' } } } },
};
const monad = http.createServer((req, res) => {
  const ns = String(req.headers['x-forwarded-host'] || '');
  let node: any = tree[ns];
  for (const seg of decodeURIComponent(String(req.url).split('?')[0]).split('/').filter(Boolean)) node = node?.[seg];
  res.setHeader('content-type', 'application/json');
  if (node === undefined) { res.statusCode = 404; res.end('{}'); return; }
  res.end(JSON.stringify({ ok: true, value: node }));
});
await new Promise<void>((r) => monad.listen(0, '127.0.0.1', () => r()));
process.env.NETGET_MONAD_ORIGIN = `http://127.0.0.1:${(monad.address() as any).port}`;

// ── releases on disk ─────────────────────────────────────────────────────────────────────────────────────────────────
const sites = path.join(dataDir, 'sites');
const put = (rel: string, body: string) => { const f = path.join(sites, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); };
put('fulltrailer/r3/index.html', '<h1>root fulltrailer</h1>');
put('fulltrailer/r3/app.js', 'console.log("root")');
put('fulltrailer/r3/a b.txt', 'spaced');
put('wiki/w1/index.html', '<h1>root wiki</h1>');
put('@sui.localhost/fulltrailer/mine-1/index.html', '<h1>sui fork</h1>');
put('escape/e1/index.html', '<h1>escape</h1>');
const outside = path.join(dataDir, 'secret.txt');
fs.writeFileSync(outside, 'SECRET');
fs.symlinkSync(outside, path.join(sites, 'escape/e1/leak.txt'));

// ── the gateway's API (the real router) and OpenResty in front of it ─────────────────────────────────────────────────
const routerPath = path.resolve('src/htmls/Netget-REACT/backend/routes/localNetget.js');
const express: any = createRequire(routerPath)('express');
const router: any = (await import(routerPath)).default;
const api = express(); api.use('/', router);
const apiServer: http.Server = await new Promise((r) => { const s = api.listen(0, '127.0.0.1', () => r(s)); });
const ng = await startDisposableOpenResty({ backendPort: (apiServer.address() as any).port, luaRoot: path.resolve('src/modules/NetGetX/OpenResty/lua') });

type Res = { status: number; headers: http.IncomingHttpHeaders; text: string };
const call = (host: string, p: string, method = 'GET') => new Promise<Res>((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: ng.httpPort, path: p, method, headers: { Host: host, Accept: 'text/html' } }, (res) => {
    let text = ''; res.on('data', (c) => (text += c)); res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
  });
  req.on('error', reject); req.end();
});

try {
  // the root's own app
  let r = await call('localhost', '/apps/fulltrailer');
  assert.equal(r.status, 308); assert.equal(r.headers.location?.replace(/^https?:\/\/[^/]+/, ''), '/apps/fulltrailer/', 'to the trailing slash');
  r = await call('localhost', '/apps/fulltrailer/');
  assert.equal(r.status, 200); assert.match(r.text, /root fulltrailer/); assert.equal(r.headers['x-netget-app'], 'file');
  assert.equal(r.headers['cache-control'], 'no-cache');
  r = await call('localhost', '/apps/fulltrailer/app.js');
  assert.equal(r.status, 200); assert.match(r.text, /console\.log/); assert.match(String(r.headers['content-type']), /javascript/);
  r = await call('localhost', '/apps/fulltrailer/a%20b.txt');
  assert.equal(r.text, 'spaced', 'an escaped name reaches its file');
  r = await call('localhost', '/apps/fulltrailer/deep/route');
  assert.match(r.text, /root fulltrailer/, "a path with no file is the app's index.html");
  r = await call('localhost', '/apps/fulltrailer/', 'HEAD');
  assert.equal(r.status, 200); assert.equal(r.text, '');

  // a user: its own app, the root's app it inherits, never one the root did not pass down
  r = await call('sui.localhost', '/apps/fulltrailer/');
  assert.equal(r.status, 200); assert.match(r.text, /sui fork/);
  r = await call('grok.localhost', '/apps/fulltrailer/');
  assert.equal(r.status, 200); assert.match(r.text, /root fulltrailer/, 'inherited');
  r = await call('sui.localhost:8099', '/apps/fulltrailer/');
  assert.match(r.text, /sui fork/, 'the port is transport');
  r = await call('grok.localhost', '/apps/wiki/');
  assert.doesNotMatch(r.text, /root wiki/, 'not inherited: not served under the user'); assert.equal(r.headers['x-netget-app'], undefined);

  // declared and not served: a 404 that says why, never another app in its place
  r = await call('localhost', '/apps/polls/');
  assert.equal(r.status, 404); assert.match(r.text, /RELEASE_NOT_ON_THIS_MACHINE/);
  r = await call('sui.localhost', '/apps/broken/');
  assert.equal(r.status, 404); assert.match(r.text, /INVALID_RECORD/);
  r = await call('localhost', '/apps/escape/leak.txt');
  assert.equal(r.status, 404); assert.doesNotMatch(r.text, /SECRET/, 'a symlink never leads out of the release');

  // what is not an app of the tree goes where it went before (and is never the app)
  r = await call('127.0.0.1', '/apps/fulltrailer/');
  assert.doesNotMatch(r.text, /root fulltrailer/, 'the machine address keeps the registry of processes');
  r = await call('localhost', '/apps/fulltrailer/', 'POST');
  assert.doesNotMatch(r.text, /root fulltrailer/, 'only GET and HEAD are files');
  r = await call('localhost', '/apps/fulltrailer/..%2f..%2fsecret.txt');
  assert.doesNotMatch(r.text, /SECRET|root fulltrailer/);
  r = await call('a.b.localhost', '/apps/fulltrailer/');
  assert.doesNotMatch(r.text, /fulltrailer|fork/, 'a nested name is not a user');
  r = await call('localhost', '/sites/nothing/');
  assert.equal(r.status, 404, 'a site the tree does not serve, on the admin block');

  // the internal locations are not reachable from outside
  r = await call('localhost', '/__netget_sites/fulltrailer/r3/index.html');
  assert.equal(r.status, 404); assert.doesNotMatch(r.text, /root fulltrailer/);
  r = await call('sui.localhost', '/__netget_app_resolve?u=/apps/fulltrailer/');
  assert.doesNotMatch(r.text, /"kind"/);

  // the gateway's API down: what answered before, never an error page made up here
  apiServer.close();
  await new Promise((r) => setTimeout(r, 100));
  r = await call('sui.localhost', '/apps/fulltrailer/');
  assert.doesNotMatch(r.text, /sui fork/); assert.equal(r.headers['x-netget-app'], undefined);

  console.log('apps-by-path-openresty: ok');
} finally {
  await ng.stop().catch(() => {});
  apiServer.close(); monad.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
