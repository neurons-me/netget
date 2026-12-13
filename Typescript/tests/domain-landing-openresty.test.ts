import { confinedArgs } from './helpers/confinedOpenResty.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

// The landing for a host that reached this gateway with no route, in a real OpenResty running the generated main conf:
//   * the page on :80 (404: nothing served here yet), with its GUI assets; on :443 such a host gets no certificate, so
//     the handshake fails before any page (the reason a browser that goes to https first shows a TLS error);
//   * this gateway's own names and an unconfigured gateway are not given the landing on :80;
//   * /.well-known/netget/domain says what the gateway received and what the status file (the generator's, from the
//     tree) knows about THIS host only;
//   * /.well-known/netget/domain/request records "this host, declared by <owner>" for the host the request reached
//     (never one named in the body), checks its shape, and grants nothing.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-landing-'));
const dataDir = path.join(tmp, 'data');
process.env.NETGET_DATA_DIR = dataDir;
for (const d of ['runtime', 'html']) fs.mkdirSync(path.join(dataDir, d), { recursive: true });
fs.writeFileSync(path.join(dataDir, 'html', 'index.html'), '<!doctype html><title>panel</title>');
fs.writeFileSync(path.join(dataDir, 'xConfig.json'), JSON.stringify({ mainServerName: 'gateway.test' }));
fs.writeFileSync(path.join(dataDir, 'runtime', 'domain-map.json'), JSON.stringify({ version: 1, domains: {} }));
fs.writeFileSync(path.join(dataDir, 'runtime', 'domain-status.json'), JSON.stringify({
  root: 'cleaker.test', transport: null, updatedAt: 1,
  domains: { 'declared.example': { state: 'declared', owner: 'ana.cleaker.test', record: { type: 'redirect', target: 'https://x.example' }, configHash: 'abc' } },
}));

const { buildNginxConfigContent } = await import('../src/modules/NetGetX/OpenResty/setNginxConfigFile.ts');
const openrestyBin = ['/opt/homebrew/bin/openresty', '/usr/local/bin/openresty', '/usr/bin/openresty'].find((p) => fs.existsSync(p));
if (!openrestyBin) {
  console.log('domain-landing-openresty: skipped (no openresty on this machine)');
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
}
const certDir = path.join(tmp, 'cert');
fs.mkdirSync(certDir);
const cert = path.join(certDir, 'fullchain.pem');
const key = path.join(certDir, 'privkey.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=gateway.test'], { stdio: 'ignore' });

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
const confPath = path.join(prefix, 'conf', 'nginx.conf');
fs.writeFileSync(confPath, `pid ${path.join(prefix, 'logs', 'nginx.pid')};\nerror_log ${path.join(prefix, 'logs', 'error.log')} info;\n${conf}`);

execFileSync(openrestyBin, ['-t', ...confinedArgs(prefix, confPath)], { stdio: 'pipe' });
const nginx = spawn(openrestyBin, [...confinedArgs(prefix, confPath), '-g', 'daemon off;'], { stdio: 'ignore', env: { ...process.env, NETGET_DATA_DIR: dataDir } });
const listening = (port: number) => new Promise<boolean>((r) => { const c = net.connect(port, '127.0.0.1', () => { c.destroy(); r(true); }); c.on('error', () => r(false)); });
for (let i = 0; i < 60 && !((await listening(p80)) && (await listening(p443))); i += 1) await new Promise((r) => setTimeout(r, 100));

type Res = { status: number; location: string; text: string };
function get(scheme: 'http' | 'https', host: string, p: string, body?: string): Promise<Res> {
  return new Promise((resolve, reject) => {
    const lib = scheme === 'http' ? http : https;
    const req = lib.request({
      host: '127.0.0.1', port: scheme === 'http' ? p80 : p443, path: p, method: body === undefined ? 'GET' : 'POST', headers: { Host: host, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(scheme === 'https' ? { servername: host, rejectUnauthorized: false } : {}),
    } as any, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, location: String(res.headers.location ?? ''), text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

try {
  assert.ok(await listening(p80) && await listening(p443), 'the disposable OpenResty is up on both ports');
  for (let i = 0; i < 50 && (await get('http', 'free.example', '/')).status !== 404; i += 1) await new Promise((r) => setTimeout(r, 100));

  await assert.rejects(get('https', 'free.example', '/'), 'https: no certificate for a host with no route');
  for (const scheme of ['http'] as const) {
    const page = await get(scheme, 'free.example', '/menu');
    assert.equal(page.status, 404, `${scheme}: nothing served here yet`);
    assert.match(page.text, /reaches this gateway/, `${scheme}: the landing`);
    assert.match(page.text, /GUI\.CleakerMark/, `${scheme}: the .GUI landing, not the old status page`);
    const asset = await get(scheme, 'free.example', '/ns-assets/this.gui.umd.js');
    assert.equal(asset.status, 200, `${scheme}: its GUI is served on this port too`);
  }
  assert.match((await get('http', 'gateway.test', '/')).text, /<title>panel<\/title>/, ':80: the gateway\'s own name keeps the panel');
  assert.match((await get('http', 'localhost', '/')).text, /<title>panel<\/title>/, ':80: localhost keeps the panel');

  const none = JSON.parse((await get('http', 'free.example', '/.well-known/netget/domain')).text);
  assert.equal(none.host, 'free.example');
  assert.equal(none.root, 'cleaker.test');
  assert.equal(none.domain, null, 'nothing known about it');
  assert.equal(none.routed, false);
  assert.equal(none.received.host, 'free.example');
  assert.equal(none.received.scheme, 'http');
  assert.equal(none.received.from, '127.0.0.1');
  const declared = JSON.parse((await get('http', 'declared.example', '/.well-known/netget/domain')).text);
  assert.equal(declared.domain.state, 'declared');
  assert.equal(declared.domain.owner, 'ana.cleaker.test');
  assert.equal(JSON.parse((await get('http', 'other.example', '/.well-known/netget/domain?host=declared.example')).text).domain, null, 'about the host asked for, never one named in the query');

  const requests = path.join(dataDir, 'runtime', 'domain-requests.json');
  const ok = await get('http', 'free.example', '/.well-known/netget/domain/request', JSON.stringify({ owner: 'Ana.Cleaker.Test', host: 'victim.example' }));
  assert.equal(ok.status, 200, ok.text);
  let recorded = JSON.parse(fs.readFileSync(requests, 'utf8'));
  assert.deepEqual(Object.keys(recorded), ['free.example'], 'the host the request reached, not the one in the body');
  assert.equal(recorded['free.example'].owner, 'ana.cleaker.test');
  for (const bad of [{}, { owner: 'ana' }, { owner: '../../etc' }, { owner: 'a'.repeat(300) + '.x' }]) {
    assert.equal((await get('http', 'free.example', '/.well-known/netget/domain/request', JSON.stringify(bad))).status, 400, JSON.stringify(bad).slice(0, 40));
  }
  assert.equal((await get('http', 'free.example', '/.well-known/netget/domain/request', 'not json')).status, 400);
  assert.equal((await get('http', 'free.example', '/.well-known/netget/domain/request')).status, 405, 'GET is not a request');
  recorded = JSON.parse(fs.readFileSync(requests, 'utf8'));
  assert.deepEqual(Object.keys(recorded), ['free.example'], 'refused requests wrote nothing');

  console.log('domain-landing-openresty ok');
} finally {
  nginx.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 200));
  if (process.env.KEEP_TMP) console.log('kept', tmp); else fs.rmSync(tmp, { recursive: true, force: true });
}
