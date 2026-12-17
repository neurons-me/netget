// cors-origin-allowlist.test.ts
//
// Which browser origins may READ the gateway's answers (docs/MachineAndNamespace.md §3, corsOriginMapBlock in
// setNginxConfigRoutes.ts). Until 2026-12-17 every admin location echoed any Origin with credentials, so a page from
// anywhere could make your browser call this machine AND read the answer (registry, networks, status). Now only the
// names this installation serves to its owner (any port, http or https) and the exact origins listed in
// xConfig.corsOrigins get the header; any other page gets none, so the browser keeps the answer from it.
//
// Two parts: the generated map (pure), then a disposable OpenResty with the generated config, asked with several
// Origins on a content_by_lua location (/healthcheck, add_header), a Lua handler that sets the header itself
// (/networks) and a preflight. Nothing here reaches the machine's real nginx, monad or data dir.
import { confinedArgs } from './helpers/confinedOpenResty.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown) {
  console.log(`  ${ok ? '✓' : '✗'} ${label}${ok || detail === undefined ? '' : ` ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`);
  if (!ok) failures += 1;
}

const netgetTsRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const routesModule = path.join(netgetTsRoot, 'src/modules/NetGetX/OpenResty/setNginxConfigRoutes.ts');

console.log('\n[1] the generated map');
{
  const { corsOriginMapBlock } = await import(routesModule);
  const map: string = corsOriginMapBlock({
    hostNames: ['My-Mac.local', '192.168.1.5', '', 'bad name;'],
    extraOrigins: ['chrome-extension://abcdefghijklmnop', 'https://panel.example', 'https://x.example/path', 'javascript:alert(1)', 'https://a"b.example', 42],
  });
  const regexLine = map.split('\n').find((l) => l.includes('~^https?://')) ?? '';
  const pattern = new RegExp(regexLine.match(/"~(.+)"/)?.[1] ?? '$^');
  const allows = (o: string) => pattern.test(o) || map.includes(`"${o}" $http_origin;`);
  check('default is empty (no header)', /default "";/.test(map), map);
  for (const o of ['https://localhost', 'http://localhost:5173', 'http://127.0.0.1:8080', 'https://[::1]', 'https://my-mac.local', 'http://192.168.1.5:3000'])
    check(`allows ${o}`, allows(o), map);
  for (const o of ['https://evil.example', 'http://sui.localhost', 'https://localhost.evil.example', 'http://127x0x0x1', 'https://evil.example/https://localhost', 'null'])
    check(`refuses ${o}`, !allows(o), map);
  check('keeps an exact extension origin', map.includes('"chrome-extension://abcdefghijklmnop" $http_origin;'), map);
  check('keeps an exact https origin', map.includes('"https://panel.example" $http_origin;'), map);
  check('drops a value with a path, another scheme, a quote, a non-string', !/x\.example|javascript|a"b|"42"/.test(map), map);
  check('drops a host name that is not a DNS name', !map.includes('bad'), map);
}

const openrestyBin = ['/opt/homebrew/bin/openresty', '/usr/local/bin/openresty', '/usr/bin/openresty'].find((p) => fs.existsSync(p));
if (!openrestyBin) {
  console.log('\n[2] skipped: no openresty on this machine');
} else {
  console.log('\n[2] a disposable OpenResty with the generated config');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-cors-'));
  const home = path.join(tmp, 'home'); const dataDir = path.join(tmp, 'data'); const prefix = path.join(tmp, 'or');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'runtime'), { recursive: true }); fs.mkdirSync(path.join(dataDir, 'html'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'html', 'index.html'), '<!doctype html><title>panel</title>');
  fs.writeFileSync(path.join(dataDir, 'xConfig.json'), JSON.stringify({ corsOrigins: ['chrome-extension://abcdefghijklmnop'] }));
  for (const d of ['conf', 'conf.d', 'logs', 'lua']) fs.mkdirSync(path.join(prefix, d), { recursive: true });
  process.env.HOME = home; process.env.NETGET_DATA_DIR = dataDir;
  process.env.NETGET_MAIN_SERVER_RECONCILE_MS = '0';
  delete process.env.NETGET_MONAD_ORIGIN;

  const certDir = path.join(tmp, 'cert'); fs.mkdirSync(certDir);
  const keyFile = path.join(certDir, 'k.pem'); const crtFile = path.join(certDir, 'c.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyFile, '-out', crtFile, '-days', '2', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  fs.mkdirSync(path.join(home, '.netget', 'certs'), { recursive: true });
  fs.copyFileSync(crtFile, path.join(home, '.netget', 'certs', 'local.netget.pem'));
  fs.copyFileSync(keyFile, path.join(home, '.netget', 'certs', 'local.netget-key.pem'));

  const freePort = () => new Promise<number>((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => resolve(p)); }); });
  const HTTP_PORT = await freePort(); const HTTPS_PORT = await freePort();
  const { buildNginxConfigContent } = await import(path.join(netgetTsRoot, 'src/modules/NetGetX/OpenResty/setNginxConfigFile.ts'));
  const { getNetgetAppConfContent } = await import(routesModule);
  const layout: any = {
    layoutKey: 'linux-source', configDir: path.join(prefix, 'conf'), confDDir: path.join(prefix, 'conf.d'), logDir: path.join(prefix, 'logs'),
    configFilePath: path.join(prefix, 'conf', 'nginx.conf'), luaDir: path.join(prefix, 'lua'),
    luaPackagePath: `${path.join(prefix, 'lua')}/?.lua;${path.join(prefix, 'lua')}/?/init.lua;/opt/homebrew/opt/openresty/site/lualib/?.lua;/opt/homebrew/opt/openresty/site/lualib/?/init.lua;;`, userDirective: '', isSupported: true,
  };
  const highPorts = (conf: string) => conf
    .replace(/^\s*listen \[::\]:\d+.*;\n/gm, '')
    .replace(/listen 80( default_server)?;/g, `listen ${HTTP_PORT}$1;`)
    .replace(/listen 443 ssl( default_server)?;/g, `listen ${HTTPS_PORT} ssl$1;`);
  const appConf: string = getNetgetAppConfContent(layout);
  check('the generated config has no Origin echo left', !/Allow-Origin'? \$http_origin/.test(appConf));
  check('the generated config lists the configured extension origin', appConf.includes('"chrome-extension://abcdefghijklmnop" $http_origin;'));
  fs.writeFileSync(path.join(prefix, 'conf', 'nginx.conf'), highPorts(buildNginxConfigContent(layout)).replace(/^events \{/m, `pid ${path.join(prefix, 'logs', 'nginx.pid')};\nevents {`));
  fs.writeFileSync(path.join(prefix, 'conf.d', 'netget_app.conf'), highPorts(appConf));
  fs.copyFileSync('/opt/homebrew/etc/openresty/mime.types', path.join(prefix, 'conf', 'mime.types'));
  fs.cpSync(path.join(netgetTsRoot, 'src/modules/NetGetX/OpenResty/lua'), path.join(prefix, 'lua'), { recursive: true });

  const confPath = path.join(prefix, 'conf', 'nginx.conf');
  const env = { ...process.env, NETGET_DATA_DIR: dataDir };
  const t = spawn(openrestyBin, ['-t', ...confinedArgs(prefix, confPath)], { env });
  let out = ''; t.stderr.on('data', (d) => { out += d; }); t.stdout.on('data', (d) => { out += d; });
  assert.equal(await new Promise((r) => t.on('close', r)), 0, `openresty -t failed:\n${out}`);
  const nginx = spawn(openrestyBin, confinedArgs(prefix, confPath), { env, stdio: 'ignore' });
  const stop = () => { try { execFileSync(openrestyBin, [...confinedArgs(prefix, confPath), '-s', 'stop'], { stdio: 'ignore' }); } catch { /* gone */ } nginx.kill(); };
  try {
    const listening = () => new Promise<boolean>((r) => { const c = net.connect(HTTP_PORT, '127.0.0.1', () => { c.destroy(); r(true); }); c.on('error', () => r(false)); });
    for (let i = 0; i < 50 && !(await listening()); i += 1) await new Promise((r) => setTimeout(r, 100));

    const ask = (method: string, p: string, origin: string) => new Promise<http.IncomingHttpHeaders & { status?: number }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: HTTP_PORT, method, path: p, headers: { Host: 'localhost', Origin: origin, 'Access-Control-Request-Method': 'GET' } }, (res) => {
        res.resume(); res.on('end', () => resolve({ ...res.headers, status: res.statusCode }));
      });
      req.on('error', reject); req.end();
    });
    const allowed = ['https://localhost', 'http://127.0.0.1:8080', 'chrome-extension://abcdefghijklmnop'];
    const refused = ['https://evil.example', 'http://sui.localhost', 'https://localhost.evil.example'];
    for (const p of ['/healthcheck', '/networks']) {
      for (const o of allowed) {
        const h = await ask('GET', p, o);
        check(`GET ${p} from ${o}: the header names that origin`, h['access-control-allow-origin'] === o, h);
      }
      for (const o of refused) {
        const h = await ask('GET', p, o);
        check(`GET ${p} from ${o}: no Access-Control-Allow-Origin`, h['access-control-allow-origin'] === undefined, h);
      }
    }
    const pre = await ask('OPTIONS', '/apps', 'https://evil.example');
    check('a preflight from a foreign origin carries no Access-Control-Allow-Origin', pre['access-control-allow-origin'] === undefined, pre);
  } finally {
    stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log(failures ? `\n${failures} FAILED` : '\nall passed');
process.exit(failures ? 1 : 0);
