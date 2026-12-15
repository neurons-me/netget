import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// GRO-50, manifest option A: the door's web app manifest is named after its namespace, built by the gateway API per
// request, and nginx falls back to the build's generic manifest when that API does not answer. Pins:
//   * the generator emits location = /manifest.webmanifest (proxied, errors intercepted, fallback named location) and
//     location = /sw.js, in the localhost/127.0.0.1 block -- rendered as a string from a temp data dir, nothing written
//     anywhere but the temp dir (no layout, no nginx.conf, no conf.d);
//   * which namespace a Host stands for, and the manifest's shape;
//   * the route is public in the admin gate, and the front's build opts in to this.gui's kit with the fallback moved.
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-pwa-manifest-'));
fs.mkdirSync(path.join(tmpDataDir, 'runtime'), { recursive: true });
fs.writeFileSync(path.join(tmpDataDir, 'xConfig.json'), JSON.stringify({ mainServerFrontendMode: 'package-dist', gatewayUpstream: 'http://127.0.0.1:3999' }), 'utf8');
process.env.NETGET_DATA_DIR = tmpDataDir;
process.env.NETGET_LETSENCRYPT_LIVE_DIR = path.join(tmpDataDir, 'no-le');

const { getNetgetAppConfContent } = await import('../src/modules/NetGetX/OpenResty/setNginxConfigRoutes.ts');
const wm = await import('../src/gateway/webManifest.mjs');
const { classifyRoute } = await import('../src/gateway/adminGate.mjs');

const conf = getNetgetAppConfContent();
const start = conf.lastIndexOf('server_name localhost 127.0.0.1');
assert.ok(start > 0, 'the localhost/127.0.0.1 block is generated');
const block = conf.slice(start);

const loc = (re: RegExp) => { const m = block.match(re); assert.ok(m, 'missing: ' + re); return m![0]; };
const manifestLoc = loc(/location = \/manifest\.webmanifest \{[\s\S]*?\n    \}/);
assert.match(manifestLoc, /proxy_pass http:\/\/127\.0\.0\.1:3999\/manifest\.webmanifest;/, 'proxied to the gateway API (the configured upstream)');
assert.match(manifestLoc, /proxy_set_header Host \$host;/, 'with the Host that was asked for: it names the namespace');
assert.match(manifestLoc, /proxy_intercept_errors on;/);
assert.match(manifestLoc, /error_page 404 500 502 503 504 = @pwa_manifest_fallback;/, 'a dead or failing API falls back, with a 200');
const fallbackLoc = loc(/location @pwa_manifest_fallback \{[\s\S]*?\n    \}/);
assert.match(fallbackLoc, /default_type application\/manifest\+json;/);
assert.ok(fallbackLoc.includes('try_files ' + wm.PWA_MANIFEST_FALLBACK_PATH + ' =404;'), 'the generic manifest the build ships, at the path the build writes it');
assert.match(fallbackLoc, /types \{ \}/, 'served as a manifest whatever mime.types says');
const swLoc = loc(/location = \/sw\.js \{[\s\S]*?\n    \}/);
assert.match(swLoc, /Cache-Control "no-cache" always/, 'the worker is revalidated (a new build replaces it)');
assert.match(swLoc, /try_files \$uri =404;/);
// location / (try_files ... /index.html) used to answer the manifest with index.html: the exact match comes first in nginx's choice.
assert.ok(block.includes('try_files $uri $uri/ /index.html;'));
assert.ok(!/cleaker\.me/.test(manifestLoc + fallbackLoc + swLoc), 'nothing fixed to cleaker.me');

// Which namespace a Host stands for
const declared = { declaredNamespace: 'cleaker.me', mainServerName: 'netget.site' };
const ns = (host: string, d: any = declared) => wm.manifestNamespaceFor({ host, ...d });
assert.deepEqual(ns('localhost'), { name: 'localhost', source: 'address' }, 'a name is the namespace itself');
assert.deepEqual(ns('localhost:18080'), { name: 'localhost', source: 'address' }, 'the port is transport');
assert.deepEqual(ns('ana.localhost'), { name: 'ana.localhost', source: 'address' }, 'a named space is its own namespace');
assert.deepEqual(ns('cleaker.me'), { name: 'cleaker.me', source: 'address' });
// The machine (its address or its main server name) opens the panel: it carries the MACHINE's name, never the namespace's.
assert.deepEqual(ns('127.0.0.1'), { name: 'netget.site', source: 'machine' }, 'the machine is named by its main server name');
assert.deepEqual(ns('[::1]:80'), { name: 'netget.site', source: 'machine' });
assert.deepEqual(ns('34.28.109.244'), { name: 'netget.site', source: 'machine' }, 'any IP literal is the machine');
assert.deepEqual(ns('netget.site'), { name: 'netget.site', source: 'machine' }, 'the main server name is the machine');
assert.deepEqual(ns('Foo.Example'), { name: 'foo.example', source: 'address' });
assert.deepEqual(ns('127.0.0.1', { declaredNamespace: 'localhost', mainServerName: null }), { name: 'netget', source: 'machine' }, 'this Mac: no main server name, so "netget" -- never a second "localhost"');
assert.notEqual(ns('127.0.0.1', { declaredNamespace: 'localhost', mainServerName: null }).name, ns('localhost', { declaredNamespace: 'localhost', mainServerName: null }).name, '127.0.0.1 and localhost install as two differently named apps');
assert.deepEqual(ns('127.0.0.1', { declaredNamespace: '', mainServerName: 'bad name/x' }), { name: 'netget', source: 'machine' }, 'a malformed main server name is not used');
assert.deepEqual(ns('evil host"}'), { name: 'cleaker.me', source: 'declared' }, 'a malformed Host never becomes a name');
assert.deepEqual(ns('evil host"}', { declaredNamespace: '', mainServerName: null }), { name: wm.PWA_FALLBACK_NAME, source: 'fallback' });

const m = wm.buildDoorManifest({ name: 'localhost', source: 'address' });
// Colours follow the dark QR.me icon (#121214 background): a dark splash, not white under a dark icon.
assert.equal(m.background_color, '#121214');
assert.equal(m.theme_color, '#121214');
assert.equal(m.name, 'localhost');
assert.equal(m.short_name, 'localhost');
assert.equal(m.start_url, '/');
assert.equal(m.scope, '/');
assert.equal(m.display, 'standalone');
assert.deepEqual(m.icons.map((i: any) => i.src), ['/pwa/icon.svg', '/pwa/icon-192.png', '/pwa/icon-512.png', '/pwa/icon-maskable-512.png']);
assert.equal(m.icons.find((i: any) => i.purpose === 'maskable').src, '/pwa/icon-maskable-512.png');

// The handler (Express or node:http)
const call = async (readDeclared: () => Promise<any>, host: string) => {
  const res: any = { headers: {} as Record<string, string>, statusCode: 0, body: '', setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; }, end(b: string) { this.body = b; } };
  await wm.doorManifestHandler({ readDeclared })({ headers: { host } }, res);
  return res;
};
const ok = await call(async () => ({ namespace: 'localhost', mainServerName: null }), 'localhost');
const machine = await call(async () => ({ namespace: 'localhost', mainServerName: null }), '127.0.0.1');
assert.equal(JSON.parse(machine.body).name, 'netget', 'the handler names the machine door after the machine');
assert.equal(machine.headers['x-netget-manifest-namespace-source'], 'machine');
assert.equal(ok.statusCode, 200);
assert.match(ok.headers['content-type'], /^application\/manifest\+json/);
assert.equal(JSON.parse(ok.body).name, 'localhost');
const down = await call(async () => { throw new Error('x'); }, 'localhost');
assert.equal(down.statusCode, 503, 'an unreadable declaration is an error, so nginx serves the generic manifest');

// The admin gate lets anyone read it (a browser installing the app has no session)
assert.equal(classifyRoute('GET', '/manifest.webmanifest'), 'public');

// The front opts in to this.gui's kit, and its manifest is moved to the fallback path
const vite = fs.readFileSync(path.resolve('src/htmls/Netget-REACT/frontend_local/vite.config.js'), 'utf8');
assert.match(vite, /thisGuiPwa\(PWA_OPTIONS\)/);
assert.match(vite, /pwaManifestAsFallback\(\)/);
assert.match(vite, /PWA_MANIFEST_FALLBACK_PATH/);
const main = fs.readFileSync(path.resolve('src/htmls/Netget-REACT/frontend_local/src/main.jsx'), 'utf8');
assert.match(main, /followThemeFavicon\(\)/, 'the tab icon follows the theme');

fs.rmSync(tmpDataDir, { recursive: true, force: true });
console.log('pwa-door-manifest: ok');
