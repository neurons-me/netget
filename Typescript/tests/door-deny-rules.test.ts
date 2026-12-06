import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The door's deny rules (doorDenyRules.ts): the monad's control / bridge / bulk-read routes and any `target` query
// parameter are answered 404 by the gateway, at SERVER level, right after server_name, in EVERY server block the
// generators emit (netget_app.conf and nginx.conf's default servers). Checked here:
//   * the rules are the rehearsed P0 containment snippet, verbatim;
//   * the two regexes compile and decide the rehearsed vectors (JS regex with `i` = nginx `~*` for these patterns);
//   * every `server {` block has them exactly once, immediately after its server_name line -- for a representative set of
//     domains (registered domain + wildcard, a static domain, the main-server domain, an app in dist mode), with and
//     without the local certificate;
//   * `openresty -t` accepts the generated nginx.conf + netget_app.conf (optional: skipped without openresty).
// Hermetic: HOME, NETGET_DATA_DIR and the Let's Encrypt live dir are temp dirs; the -t run uses its own prefix, its
// own pid/error_log, and listens rewritten to 127.0.0.1:18xxx. The real OpenResty is never touched.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-door-deny-'));
const home = path.join(tmp, 'home');
const dataDir = path.join(tmp, 'data');
const liveDir = path.join(tmp, 'live');
fs.mkdirSync(path.join(dataDir, 'runtime'), { recursive: true });
fs.mkdirSync(home, { recursive: true });
process.env.HOME = home;   // MKCERT_CERT_PATH is under os.homedir(), computed at import
process.env.NETGET_DATA_DIR = dataDir;
process.env.NETGET_LETSENCRYPT_LIVE_DIR = liveDir;
delete process.env.NETGET_GATEWAY_UPSTREAM;

try {
  const { doorDenyRules, DOOR_DENY_URI_REGEX, DOOR_DENY_ARGS_REGEX, DOOR_DENY_MARKER } = await import('../src/modules/NetGetX/OpenResty/doorDenyRules.ts');
  const { getNetgetAppConfContent, doorDenyRules: reexported } = await import('../src/modules/NetGetX/OpenResty/setNginxConfigRoutes.ts');
  const { buildNginxConfigContent } = await import('../src/modules/NetGetX/OpenResty/setNginxConfigFile.ts');
  assert.equal(reexported, doorDenyRules, 'one definition, re-exported by the generator');

  // ── the rules: the rehearsed snippet, verbatim ────────────────────────────────────────────────────────────────
  const rehearsed = [
    'if ($uri ~* "^(/(apps|monads)/[^/]+)?/(resolve|__fetch|__monads|inspect|claims/open|api/v1/sync)([^a-z0-9_-].*)?$") {',
    '    return 404;',
    '}',
    'if ($args ~* "(^|&)(t|%[57]4)(a|%[46]1)(r|%[57]2)(g|%[46]7)(e|%[46]5)(t|%[57]4)(=|&|\\[|%5b|$)") {',
    '    return 404;',
    '}',
  ];
  const rules = doorDenyRules('');
  assert.deepEqual(rules.split('\n').slice(1), rehearsed, 'the two if blocks are the rehearsed snippet');
  assert.ok(rules.startsWith(DOOR_DENY_MARKER));
  assert.deepEqual(doorDenyRules('        ').split('\n'), rules.split('\n').map((l) => `        ${l}`), 'indent only');

  // ── the regexes compile and decide ──────────────────────────────────────────────────────────────────────────
  const uriRe = new RegExp(DOOR_DENY_URI_REGEX, 'i');
  const argsRe = new RegExp(DOOR_DENY_ARGS_REGEX, 'i');
  const blockedUris = ['/resolve', '/resolve/', '/RESOLVE', '/resolve.json', '/resolve;x', '/__fetch', '/__monads', '/__MONADS/list',
    '/inspect', '/inspect/', '/claims/open', '/claims/open/abc', '/api/v1/sync', '/api/v1/sync/all', '/apps/netget/resolve',
    '/APPS/netget/inspect', '/monads/x/__fetch', '/monads/x/api/v1/sync', '/apps/fulltrailer/claims/open'];
  const allowedUris = ['/', '/resolver', '/inspector', '/claims/opener', '/claims/signIn', '/api/v1/keychain/keys', '/api/v1/syncs',
    '/apps/netget/', '/apps/netget/ui/resolve', '/x/resolve', '/apps/a/b/resolve', '/health', '/status'];
  for (const u of blockedUris) assert.ok(uriRe.test(u), `blocked: ${u}`);
  for (const u of allowedUris) assert.ok(!uriRe.test(u), `allowed: ${u}`);
  const blockedArgs = ['target=me://x', 'target=', 'target', 'a=1&target=x', 'a=1&target', 'TARGET=x', '%74arget=x', 'T%61RGET=x',
    'targe%74=x', '%54%41%52%47%45%54=x', 'target[]=x', 'target[x]=y', 'target%5B%5D=x', 'target%5b%5d=x', 'target&a=1'];
  const allowedArgs = ['', 'targets=x', 'retarget=x', 'a=target', 'xtarget=1', 'a=1&targetx=2', 'tar=1'];
  for (const a of blockedArgs) assert.ok(argsRe.test(a), `blocked args: ${a}`);
  for (const a of allowedArgs) assert.ok(!argsRe.test(a), `allowed args: ${JSON.stringify(a)}`);

  // ── a representative installation ───────────────────────────────────────────────────────────────────────────
  fs.writeFileSync(path.join(dataDir, 'xConfig.json'), JSON.stringify({ mainServerName: 'main.example', publicIP: '203.0.113.7', localIP: '192.168.1.20' }));
  fs.writeFileSync(path.join(dataDir, 'runtime', 'domain-map.json'), JSON.stringify({ version: 1, domains: {
    'netget.site': { type: 'server', target: 'app:netget', ssl: { enabled: true } },
    'cleaker.me': { type: 'server', target: 'app:cleaker', ssl: { enabled: true } },
    '*.cleaker.me': { type: 'server', target: 'app:cleaker', ssl: { enabled: true } },
    'main.example': { type: 'server', target: 'app:netget', ssl: { enabled: true } },
    'static.example': { type: 'static', root: path.join(tmp, 'site'), ssl: { enabled: true } },
  } }));
  const distDir = path.join(tmp, 'ft-dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html>');
  fs.writeFileSync(path.join(dataDir, 'runtime', 'apps.json'), JSON.stringify({ apps: { a: {
    name: 'monad:fulltrailer', kind: 'monad', host: '127.0.0.1', port: 4100, ttlMs: 600000, lastSeenMs: Date.now(), frontendMode: 'dist',
    metadata: { monadName: 'fulltrailer', frontendDistDir: distDir },
  } } }));
  const opensslBin = ['/usr/bin/openssl', '/opt/homebrew/bin/openssl'].find((p) => fs.existsSync(p));
  const writeCert = (dir: string, cert: string, key: string) => {
    fs.mkdirSync(dir, { recursive: true });
    if (opensslBin) {
      execFileSync(opensslBin, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=door-deny-test',
        '-keyout', path.join(dir, key), '-out', path.join(dir, cert)], { stdio: 'pipe' });
    } else {
      fs.writeFileSync(path.join(dir, cert), 'x'); fs.writeFileSync(path.join(dir, key), 'x');
    }
  };
  for (const d of ['netget.site', 'cleaker.me', 'main.example']) writeCert(path.join(liveDir, d), 'fullchain.pem', 'privkey.pem');

  const prefix = path.join(tmp, 'or');
  const luaRoot = path.resolve('src/modules/NetGetX/OpenResty/lua');
  const layout = {
    layoutKey: 'homebrew-arm' as const, configDir: path.join(prefix, 'conf'), confDDir: path.join(prefix, 'conf', 'conf.d'),
    logDir: path.join(prefix, 'logs'), configFilePath: path.join(prefix, 'conf', 'nginx.conf'), luaDir: luaRoot,
    luaPackagePath: `${luaRoot}/?.lua;;`, userDirective: '', isSupported: true,
  };

  // every `server {` has the rules exactly once, as the lines right after its server_name
  function checkEveryServer(conf: string, indent: string, label: string): number {
    const lines = conf.split('\n');
    const expected = doorDenyRules(indent).split('\n');
    const serverStarts = lines.flatMap((l, i) => (/^\s*server\s*\{\s*$/.test(l) ? [i] : []));
    assert.ok(serverStarts.length > 0, `${label}: has server blocks`);
    serverStarts.forEach((start, n) => {
      const end = serverStarts[n + 1] ?? lines.length;
      const nameAt = lines.findIndex((l, i) => i > start && i < end && /^\s*server_name\s/.test(l));
      assert.ok(nameAt > start, `${label}: server block at line ${start + 1} has a server_name`);
      assert.deepEqual(lines.slice(nameAt + 1, nameAt + 1 + expected.length), expected,
        `${label}: the rules right after "${lines[nameAt].trim()}"`);
      const inBlock = lines.slice(start, end).join('\n');
      assert.equal(inBlock.split(DOOR_DENY_MARKER).length - 1, 1, `${label}: exactly once in "${lines[nameAt].trim()}"`);
    });
    assert.equal(conf.split(DOOR_DENY_MARKER).length - 1, serverStarts.length, `${label}: one per server block, none elsewhere`);
    return serverStarts.length;
  }

  // without the local certificate (port 80 only), then with it (443 + the https redirect)
  const without = getNetgetAppConfContent(layout);
  const nWithout = checkEveryServer(without, '    ', 'netget_app.conf (no local cert)');
  writeCert(path.join(home, '.netget', 'certs'), 'local.netget.pem', 'local.netget-key.pem');
  const appConf = getNetgetAppConfContent(layout);
  const nApp = checkEveryServer(appConf, '    ', 'netget_app.conf');
  assert.equal(nApp, nWithout);
  // the blocks this is about are all there: monad root, NRP handles, *.localhost, the admin block, public domains
  for (const name of [/server_name ~\^\(\?<nrp_handle>/, /server_name \*\.localhost;/, /server_name localhost 127\.0\.0\.1 192\.168\.1\.20 203\.0\.113\.7;/,
    /server_name netget\.site;/, /server_name cleaker\.me \*\.cleaker\.me;/, /server_name main\.example;/]) {
    assert.match(appConf, name);
  }
  assert.doesNotMatch(appConf, /server_name static\.example/, 'a static domain has no block here (served by the default server)');
  assert.equal(nApp, 7, 'monad root + handles + *.localhost + 3 public domains + admin');
  assert.match(appConf, /location \^~ \/apps\/fulltrailer\/ \{/, 'the dist-mode app location is generated (it is under a server that has the rules)');

  const mainConf = buildNginxConfigContent(layout);
  assert.equal(checkEveryServer(mainConf, '        ', 'nginx.conf'), 2, 'both default servers');

  // ── openresty -t on the pair (optional) ─────────────────────────────────────────────────────────────────────
  const openrestyBin = ['/opt/homebrew/bin/openresty', '/usr/local/bin/openresty', '/usr/local/openresty/bin/openresty'].find((p) => fs.existsSync(p));
  if (!openrestyBin || !opensslBin) {
    console.log(`door-deny-rules: generated conf checked; openresty -t skipped (${!openrestyBin ? 'no openresty' : 'no openssl'} on this machine)`);
  } else {
    fs.mkdirSync(layout.confDDir, { recursive: true });
    fs.mkdirSync(layout.logDir, { recursive: true });
    // listens onto loopback test ports (the generated ones are *:80 / *:443, which the real OpenResty holds; -t binds),
    // keeping default_server; v4+v6 collapse onto one address, so keep the first per server block
    const relisten = (conf: string) => {
      const out: string[] = [];
      let seen = new Set<string>();
      for (const raw of conf.split('\n')) {
        if (/^\s*server\s*\{/.test(raw)) seen = new Set();
        const line = raw
          .replace(/listen (\[::\]:)?80( default_server)?;/, 'listen 127.0.0.1:18180$2;')
          .replace(/listen (\[::\]:)?443 ssl( default_server)?;/, 'listen 127.0.0.1:18543 ssl$2;');
        const m = line.match(/^\s*listen\s+(.*);/);
        if (m) { if (seen.has(m[1])) continue; seen.add(m[1]); }
        out.push(line);
      }
      return out.join('\n');
    };
    const pidFile = path.join(prefix, 'logs', 'nginx.pid');
    const errorLog = path.join(prefix, 'logs', 'error.log');
    fs.writeFileSync(path.join(prefix, 'conf', 'mime.types'), 'types {\n    text/html html;\n    application/javascript js;\n}\n');
    fs.writeFileSync(layout.configFilePath, `pid ${pidFile};\nerror_log ${errorLog};\n${relisten(mainConf)}`);
    fs.writeFileSync(path.join(layout.confDDir, 'netget_app.conf'), relisten(appConf));
    // nothing may point outside the temp prefix for what -t opens (logs, pid, certificates)
    for (const conf of [fs.readFileSync(layout.configFilePath, 'utf8'), relisten(appConf)]) {
      for (const m of conf.matchAll(/^\s*(?:access_log|error_log|pid|ssl_certificate|ssl_certificate_key)\s+(\S+)/gm)) {
        if (m[1].replace(/;$/, '') === 'off') continue;
        assert.ok(m[1].startsWith(tmp), `-t only opens temp files: ${m[0].trim()}`);
      }
    }
    const t = spawnSync(openrestyBin, ['-p', `${prefix}/`, '-c', layout.configFilePath, '-e', errorLog, '-t'], { encoding: 'utf8' });
    assert.equal(t.status, 0, `openresty -t failed:\n${t.stderr}`);
    assert.match(t.stderr, /test is successful/);
    // -t leaves an EMPTY pid file in its own prefix (nginx creates it while testing); a running master would write its pid
    assert.ok(!fs.existsSync(pidFile) || fs.readFileSync(pidFile, 'utf8').trim() === '', '-t started nothing');
    console.log('door-deny-rules: openresty -t ok');
  }
  console.log('door-deny-rules ok');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
