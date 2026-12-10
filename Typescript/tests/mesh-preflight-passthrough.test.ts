import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A CORS preflight to a namespace door must reach the monad, whose own cors() answers it. The generator used to put
// `if ($request_method = OPTIONS) { return 204; }` in every surface_proxy `location /`: a 204 with no Access-Control-*
// headers, so the browser refused every cross-origin call before it was sent. Seen 2026-12-10: a claim of
// <handle>.cleaker.me from https://neurons-me.github.io ended as CLAIM NETWORK_ERROR (preflight of /claims/signIn and
// /me/kernel:claim/<ns> without Access-Control-Allow-Origin). Reproduced and the fix verified on a disposable OpenResty
// with the VM's r20261206-1 config in front of a disposable monad.

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-data-'));
const tmpLeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-le-'));
const runtimeDir = path.join(tmpDataDir, 'runtime');
fs.mkdirSync(runtimeDir, { recursive: true });
fs.writeFileSync(path.join(runtimeDir, 'domain-map.json'), JSON.stringify({
  version: 1,
  generatedAt: new Date().toISOString(),
  node: { hostname: 'test-host' },
  domains: { 'cleaker.example': { type: 'proxy', target: 'http://127.0.0.1:8161', protocol: 'http', ssl: { enabled: true } } },
}), 'utf8');
const certDir = path.join(tmpLeDir, 'cleaker.example');
fs.mkdirSync(certDir, { recursive: true });
fs.writeFileSync(path.join(certDir, 'fullchain.pem'), 'fake-fullchain', 'utf8');
fs.writeFileSync(path.join(certDir, 'privkey.pem'), 'fake-privkey', 'utf8');

process.env.NETGET_DATA_DIR = tmpDataDir;
process.env.NETGET_LETSENCRYPT_LIVE_DIR = tmpLeDir;

const { getNetgetAppConfContent } = await import('../src/modules/NetGetX/OpenResty/setNginxConfigRoutes.ts');
const conf = getNetgetAppConfContent();

// Every `location / { ... }` that hands the request to surface_proxy.lua (public domain, monad root, NRP handles,
// *.localhost named spaces).
const blocks = [...conf.matchAll(/\n {4}location \/ \{\n([\s\S]*?)\n {4}\}\n/g)]
  .map((m) => m[1])
  .filter((body) => body.includes('rewrite_by_lua_file lua/handlers/surface_proxy.lua;'));

assert.ok(blocks.length >= 4, `expected the surface_proxy location / blocks, found ${blocks.length}`);
for (const body of blocks) {
  assert.doesNotMatch(body, /request_method\s*=\s*OPTIONS/, 'a surface_proxy location / must not answer OPTIONS itself');
}

// The public domain block is among them.
const publicBlock = conf.slice(conf.indexOf('server_name cleaker.example'));
assert.ok(conf.includes('server_name cleaker.example'), 'public domain block rendered');
const publicLocation = publicBlock.match(/\n {4}location \/ \{\n([\s\S]*?)\n {4}\}\n/)?.[1] ?? '';
assert.match(publicLocation, /surface_proxy\.lua/);
assert.doesNotMatch(publicLocation, /request_method\s*=\s*OPTIONS/);

// The door deny rules still apply to every method, OPTIONS included (server level, before any location).
assert.match(publicBlock, /# netget door deny rules/);

console.log(`mesh-preflight-passthrough: ${blocks.length} surface_proxy location / blocks pass OPTIONS to the monad`);
