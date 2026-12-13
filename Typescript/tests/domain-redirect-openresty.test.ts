import { confinedArgs } from './helpers/confinedOpenResty.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

// A domain-map route of type `redirect`, in a real OpenResty running the main nginx.conf the generator emits (its two
// default servers, :80 and :443, moved to free ports and confined to a temp prefix):
//   * http and https both answer 302 to https://<target> with the request's own path and query;
//   * the ACME challenge of that domain is still answered from the webroot (a redirect never breaks its certificate);
//   * a static route next to it is still the folder's index.html;
//   * a hand-edited map whose redirect target is not https://<host> is a 404, never a redirect to it.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-redirect-'));
const dataDir = path.join(tmp, 'data');
process.env.NETGET_DATA_DIR = dataDir;
process.env.NETGET_LETSENCRYPT_LIVE_DIR = path.join(tmp, 'live');
for (const d of ['runtime', 'html/.well-known/acme-challenge']) fs.mkdirSync(path.join(dataDir, d), { recursive: true });
fs.writeFileSync(path.join(dataDir, 'html', '.well-known', 'acme-challenge', 'tok123'), 'acme-proof');

const site = path.join(tmp, 'site');
fs.mkdirSync(site);
fs.writeFileSync(path.join(site, 'index.html'), '<!doctype html><title>abellae.com</title><div id=root></div>');

const { buildNginxConfigContent } = await import('../src/modules/NetGetX/OpenResty/setNginxConfigFile.ts');
const { checkRouteTarget } = await import('../src/runtime/routeTargets.ts');

// the validator: what a redirect may point at
const okR = (t: string) => { const r = checkRouteTarget('redirect', t); assert.ok(r.ok, `${t}: ${(r as any).reason}`); return (r as any).target; };
const noR = (t: string, code: string) => { const r = checkRouteTarget('redirect', t); assert.equal(r.ok, false, t); assert.equal((r as any).code, code, t); };
assert.equal(okR('https://elbuentono.com.mx'), 'https://elbuentono.com.mx');
assert.equal(okR('https://ElBuenTono.com.mx/'), 'https://elbuentono.com.mx', 'host lowercased, trailing slash dropped');
noR('http://elbuentono.com.mx', 'REDIRECT_SHAPE');
noR('https://elbuentono.com.mx/x', 'REDIRECT_SHAPE');
noR('https://elbuentono.com.mx:8443', 'REDIRECT_SHAPE');
noR('https://u:p@elbuentono.com.mx', 'REDIRECT_SHAPE');
noR('https://localhost', 'HOST');
noR('https://127.0.0.1', 'REDIRECT_LOCAL');
noR('', 'TARGET_REQUIRED');

const openrestyBin = ['/opt/homebrew/bin/openresty', '/usr/local/bin/openresty', '/usr/bin/openresty'].find((p) => fs.existsSync(p));
if (!openrestyBin) {
  console.log('domain-redirect-openresty: validator checked; the OpenResty part is skipped (no openresty on this machine)');
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
}

// a self-signed certificate for the redirecting domain (the :443 default server picks it by SNI from the map)
const certDir = path.join(tmp, 'cert');
fs.mkdirSync(certDir);
const cert = path.join(certDir, 'fullchain.pem');
const key = path.join(certDir, 'privkey.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=elbuentono.com'], { stdio: 'ignore' });

fs.writeFileSync(path.join(dataDir, 'runtime', 'domain-map.json'), JSON.stringify({
  version: 1,
  domains: {
    'elbuentono.com': { type: 'redirect', target: 'https://elbuentono.com.mx', ssl: { enabled: true, cert, key } },
    'www.elbuentono.com': { type: 'redirect', target: 'https://elbuentono.com.mx', ssl: { enabled: false } },
    'abellae.com': { type: 'static', root: site, ssl: { enabled: true, cert, key } },  // a site without a certificate has no https at all (clear_certs)
    'forged.test': { type: 'redirect', target: 'https://evil.example/phish?x=', ssl: { enabled: true, cert, key } },
  },
}));

const freePort = () => new Promise<number>((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => resolve(p)); }); });
const [p80, p443] = [await freePort(), await freePort()];

const prefix = path.join(tmp, 'or');
for (const d of ['conf', 'logs']) fs.mkdirSync(path.join(prefix, d), { recursive: true });
const mime = ['/opt/homebrew/etc/openresty/mime.types', '/usr/local/etc/openresty/mime.types', '/usr/local/openresty/nginx/conf/mime.types', '/etc/openresty/mime.types']
  .find((p) => fs.existsSync(p));
if (mime) fs.copyFileSync(mime, path.join(prefix, 'conf', 'mime.types'));
else fs.writeFileSync(path.join(prefix, 'conf', 'mime.types'), 'types { text/html html; }\n');

// the generated main conf, as is, except where it lives: ports, logs, the machine's own conf.d and certificate
const conf = buildNginxConfigContent()
  .replace(/^user .*;$/m, '')
  .replace(/^\s*include\s+\/[^;]*conf\.d[^;]*;$/m, '')
  .replace(/^\s*error_log\s+\/[^;]+;$/gm, '')
  .replace(/^\s*access_log\s+\/[^;]+;$/gm, '')
  .replace(/listen 80 default_server;/, `listen 127.0.0.1:${p80} default_server;`)
  .replace(/listen 443 ssl default_server;/, `listen 127.0.0.1:${p443} ssl default_server;`)
  .replace(/^\s*listen \[::\]:(80|443)[^;]*;$/gm, '')
  .replace(/ssl_certificate\s+\/[^;]+;/, `ssl_certificate     ${cert};`)
  .replace(/ssl_certificate_key\s+\/[^;]+;/, `ssl_certificate_key ${key};`);
assert.match(conf, /rroute\.type == "redirect"/, ':80 answers redirect routes');
assert.match(conf, /route\.type == "redirect"/, ':443 answers redirect routes');
const confPath = path.join(prefix, 'conf', 'nginx.conf');
fs.writeFileSync(confPath, `pid ${path.join(prefix, 'logs', 'nginx.pid')};\nerror_log ${path.join(prefix, 'logs', 'error.log')} info;\n${conf}`);

execFileSync(openrestyBin, ['-t', ...confinedArgs(prefix, confPath)], { stdio: 'pipe' });
const nginx = spawn(openrestyBin, [...confinedArgs(prefix, confPath), '-g', 'daemon off;'], { stdio: 'ignore', env: { ...process.env, NETGET_DATA_DIR: dataDir } });
const listening = (port: number) => new Promise<boolean>((r) => { const c = net.connect(port, '127.0.0.1', () => { c.destroy(); r(true); }); c.on('error', () => r(false)); });
for (let i = 0; i < 60 && !((await listening(p80)) && (await listening(p443))); i += 1) await new Promise((r) => setTimeout(r, 100));

type Res = { status: number; location: string; text: string };
function get(scheme: 'http' | 'https', host: string, p: string): Promise<Res> {
  return new Promise((resolve, reject) => {
    const lib = scheme === 'http' ? http : https;
    const req = lib.request({
      host: '127.0.0.1', port: scheme === 'http' ? p80 : p443, path: p, method: 'GET', headers: { Host: host },
      ...(scheme === 'https' ? { servername: host, rejectUnauthorized: false } : {}),
    } as any, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, location: String(res.headers.location ?? ''), text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

try {
  assert.ok(await listening(p80) && await listening(p443), 'the disposable OpenResty is up on both ports');
  // the map is loaded by a worker timer: wait until a known route answers
  for (let i = 0; i < 50 && (await get('http', 'elbuentono.com', '/')).status !== 302; i += 1) await new Promise((r) => setTimeout(r, 100));

  for (const scheme of ['http', 'https'] as const) {
    const r = await get(scheme, 'elbuentono.com', '/menu/hoy?x=1&y=%2F');
    assert.equal(r.status, 302, `${scheme}: redirect`);
    assert.equal(r.location, 'https://elbuentono.com.mx/menu/hoy?x=1&y=%2F', `${scheme}: same path and query on the target`);
    const root = await get(scheme, 'elbuentono.com', '/');
    assert.equal(root.location, 'https://elbuentono.com.mx/', `${scheme}: /`);
  }
  assert.equal((await get('http', 'www.elbuentono.com', '/a')).location, 'https://elbuentono.com.mx/a', 'www: its own route, same target');

  const acme = await get('http', 'elbuentono.com', '/.well-known/acme-challenge/tok123');
  assert.equal(acme.status, 200, 'ACME challenge still answered on :80');
  assert.equal(acme.text, 'acme-proof');

  const up = await get('http', 'abellae.com', '/any/path?q=1');
  assert.equal(up.status, 301, 'a declared site with its certificate: http goes to https');
  assert.equal(up.location, 'https://abellae.com/any/path?q=1');

  const st = await get('https', 'abellae.com', '/any/path');
  assert.equal(st.status, 200, 'static route next to it');
  assert.match(st.text, /<title>abellae\.com<\/title>/, 'the folder index.html (SPA fallback)');

  for (const scheme of ['http', 'https'] as const) {
    const f = await get(scheme, 'forged.test', '/');
    assert.notEqual(f.status, 302, `${scheme}: a forged target is never followed`);
    assert.ok(!f.location.includes('evil.example'), `${scheme}: no Location to it`);
  }

  console.log('domain-redirect-openresty ok');
} finally {
  nginx.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 200));
  if (process.env.KEEP_TMP) console.log('kept', tmp); else fs.rmSync(tmp, { recursive: true, force: true });
}
