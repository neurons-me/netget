import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// H7: the /apps/<name>/ door (handlers/monad_proxy.lua) must never start a process for an anonymous request.
//   * lib/monad_spawn.lua directly: shell quoting, the shell line (run for real with sh, in a temp dir, against a cwd
//     full of shell metacharacters), and the spawn decision table;
//   * the handler itself under a stubbed ngx (tests/lua/monad_proxy_harness.lua): io.popen is replaced, so nothing is
//     ever executed; what it WOULD run is recorded.
// Hermetic: everything lives under a mkdtemp directory; no nginx, no network, no real ~/.get.
const resty = ['/usr/local/openresty/bin/resty', '/opt/homebrew/bin/resty', '/usr/local/bin/resty'].find((p) => fs.existsSync(p));
if (!resty) {
  console.log('monad-spawn-lua: skipped (no resty on this machine)');
  process.exit(0);
}
const luaRoot = path.resolve('src/modules/NetGetX/OpenResty/lua');
const handler = path.join(luaRoot, 'handlers/monad_proxy.lua');
const harness = path.resolve('tests/lua/monad_proxy_harness.lua');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'monad-spawn-test-'));

try {
  // ---- the library ------------------------------------------------------------------------------------------------
  const nasty = path.join(tmp, `it's a ; $(touch PWNED) \`touch PWNED2\` & dir`);
  fs.mkdirSync(nasty, { recursive: true });
  const runtimeDir = path.join(tmp, `run'time`);
  fs.mkdirSync(runtimeDir);
  const libScript = path.join(tmp, 'lib.lua');
  fs.writeFileSync(libScript, `
package.path = ${JSON.stringify(luaRoot)} .. "/?.lua;" .. package.path
local cjson = require "cjson.safe"
local S = require "lib.monad_spawn"
local out = {}
local function put(k, v) out[k] = v end
local function cmd(entry, name, home, rt) local c, why = S.spawn_command(entry, name, home, rt); return { cmd = c or cjson.null, why = why or cjson.null } end
local function may(entry, remote, last, p) local ok, why = S.may_spawn(entry, remote, last, p); return { ok = ok, why = why or cjson.null } end
put("q_plain", S.shell_quote("abc"))
put("q_quote", S.shell_quote("a'b"))
put("q_empty", S.shell_quote(""))
put("real", cmd({ cmd = "pwd > here.txt; echo started", cwd = ${JSON.stringify(nasty)} }, "demo", "/home/x", ${JSON.stringify(runtimeDir)}))
put("tilde", cmd({ cmd = "x", cwd = "~/apps" }, "demo", "/Users/o'neil", "/rt"))
put("default_home", cmd({ cmd = "x" }, "demo", "/home/x", "/rt"))
put("nl", cmd({ cmd = "x", cwd = "/tmp/a\\ntouch /tmp/pwned" }, "demo", "/h", "/rt"))
put("cr", cmd({ cmd = "x", cwd = "/tmp/a\\rb" }, "demo", "/h", "/rt"))
put("nul", cmd({ cmd = "x", cwd = "/tmp/a\\0b" }, "demo", "/h", "/rt"))
put("no_cmd", cmd({ cwd = "/tmp" }, "demo", "/h", "/rt"))
put("no_entry", cmd(nil, "demo", "/h", "/rt"))
local E = { cmd = "x", cwd = "/tmp" }
put("m_loopback", may(E, "127.0.0.1", nil, "/"))
put("m_loopback6", may(E, "::1", nil, "/"))
put("m_unix", may(E, "unix:", nil, "/"))
put("m_lan", may(E, "192.168.1.20", nil, "/"))
put("m_wan", may(E, "8.8.8.8", nil, "/"))
put("m_empty", may(E, "", nil, "/"))
put("m_nil", may(E, nil, nil, "/"))
put("m_lookalike", may(E, "127.0.0.2", nil, "/"))
put("m_no_entry", may(nil, "127.0.0.1", nil, "/"))
put("m_autostart_off", may({ cmd = "x", autoStart = false }, "127.0.0.1", nil, "/"))
put("m_disabled", may(E, "127.0.0.1", { exposure = { enabled = false } }, "/"))
put("m_no_loopback", may(E, "127.0.0.1", { exposure = { network = { allowLoopback = false } } }, "/"))
put("m_wan_policy_wan_peer", may(E, "8.8.8.8", { exposure = { visibility = "wan", network = { allowWan = true } } }, "/"))
put("m_guest_root", may(E, "127.0.0.1", { trust = "guest" }, "/"))
put("m_guest_health", may(E, "127.0.0.1", { trust = "guest" }, "/health"))
put("m_policy_ok", may(E, "127.0.0.1", { trust = "peer", exposure = { enabled = true, visibility = "loopback", network = { allowLoopback = true } } }, "/x"))
print(cjson.encode(out))
`);
  const lib = spawnSync(resty, [libScript], { encoding: 'utf8' });
  assert.equal(lib.status, 0, lib.stderr);
  const L = JSON.parse(lib.stdout.trim().split('\n').pop() as string);
  assert.equal(L.q_plain, `'abc'`);
  assert.equal(L.q_quote, `'a'\\''b'`);
  assert.equal(L.q_empty, `''`);
  assert.equal(L.tilde.cmd, `cd '/Users/o'\\''neil/apps' && x >> '/rt/demo.spawn.log' 2>&1 &`);
  assert.equal(L.default_home.cmd, `cd '/home/x' && x >> '/rt/demo.spawn.log' 2>&1 &`);
  for (const key of ['nl', 'cr', 'nul']) assert.deepEqual(L[key], { cmd: null, why: 'invalid_cwd' }, `${key}: a cwd with ${key} is refused`);
  assert.deepEqual(L.no_cmd, { cmd: null, why: 'no_cmd' });
  assert.deepEqual(L.no_entry, { cmd: null, why: 'no_catalog_entry' });

  // the shell line, for real: the metacharacters in cwd are a directory name, not commands
  const sh = spawnSync('/bin/sh', ['-c', L.real.cmd], { cwd: tmp, encoding: 'utf8' });
  assert.equal(sh.status, 0, sh.stderr);
  const logFile = path.join(runtimeDir, 'demo.spawn.log');
  const here = path.join(nasty, 'here.txt');
  for (let i = 0; i < 50 && !(fs.existsSync(logFile) && fs.existsSync(here) && fs.readFileSync(logFile, 'utf8').includes('started')); i += 1) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(fs.realpathSync(fs.readFileSync(here, 'utf8').trim()), fs.realpathSync(nasty), 'the command ran inside the quoted cwd');
  assert.match(fs.readFileSync(logFile, 'utf8'), /started/, 'output went to the quoted log path');
  for (const dir of [tmp, nasty, runtimeDir, process.cwd()]) {
    assert.ok(!fs.existsSync(path.join(dir, 'PWNED')) && !fs.existsSync(path.join(dir, 'PWNED2')), `no injected command ran (${dir})`);
  }

  // the decision: loopback peers only, after the gates of the last known registration
  for (const key of ['m_loopback', 'm_loopback6', 'm_unix', 'm_guest_health', 'm_policy_ok']) assert.deepEqual(L[key], { ok: true, why: null }, key);
  for (const key of ['m_lan', 'm_wan', 'm_empty', 'm_nil', 'm_lookalike', 'm_wan_policy_wan_peer']) {
    assert.deepEqual(L[key], { ok: false, why: 'not_loopback' }, `${key}: a non-loopback peer never spawns, whatever the policy`);
  }
  assert.deepEqual(L.m_no_entry, { ok: false, why: 'no_catalog_entry' });
  assert.deepEqual(L.m_autostart_off, { ok: false, why: 'autostart_off' });
  assert.deepEqual(L.m_disabled, { ok: false, why: 'exposure_disabled' });
  assert.deepEqual(L.m_no_loopback, { ok: false, why: 'exposure_denies_loopback' });
  assert.deepEqual(L.m_guest_root, { ok: false, why: 'guest_trust' });

  // ---- the handler ------------------------------------------------------------------------------------------------
  type Out = { popen: string | null; status?: number; exit?: number; exec?: string; json: any; error?: string; slept?: number; log?: string };
  function door(opts: { name?: string; remote?: string; catalog?: unknown; apps?: unknown; tail?: string; accept?: string; doorEntry?: string; xff?: string }): Out {
    const dir = fs.mkdtempSync(path.join(tmp, 'case-'));
    fs.mkdirSync(path.join(dir, 'runtime'));
    if (opts.catalog !== undefined) fs.writeFileSync(path.join(dir, 'runtime', 'monad-catalog.json'), JSON.stringify(opts.catalog));
    fs.writeFileSync(path.join(dir, 'runtime', 'apps.json'), JSON.stringify({ apps: opts.apps ?? {} }));
    const env: Record<string, string> = { ...process.env as Record<string, string>, NETGET_DATA_DIR: dir, HOME: path.join(dir, 'home'),
      HARNESS_REMOTE: opts.remote ?? '127.0.0.1', HARNESS_TAIL: opts.tail ?? '/', HARNESS_ACCEPT: opts.accept ?? 'application/json',
      HARNESS_DOOR_ENTRY: opts.doorEntry ?? '' };
    if (opts.xff) env.HARNESS_XFF = opts.xff;
    const r = spawnSync(resty, [harness, handler, dir, opts.name ?? 'demo'], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim().split('\n').pop() as string) as Out;
    assert.equal(out.error, undefined, out.error);
    return out;
  }
  const catalog = { demo: { cmd: 'node server.js', cwd: `/srv/it's; rm -rf ~`, autoStart: true } };

  // anonymous (non-loopback) requests: never a spawn, the existing JSON answer
  for (const remote of ['8.8.8.8', '192.168.1.20', '10.0.0.7', '127.0.0.2']) {
    const r = door({ remote, catalog });
    assert.equal(r.popen, null, `${remote}: nothing is spawned`);
    assert.equal(r.slept, undefined, `${remote}: no 8 s wait either`);
    assert.equal(r.exit, 503);
    assert.equal(r.json.error, 'monad_starting', 'the same response shape as before');
    assert.equal(r.json.name, 'demo');
  }
  // a forged X-Forwarded-For: 127.0.0.1 changes nothing
  assert.equal(door({ remote: '8.8.8.8', catalog, xff: '127.0.0.1' }).popen, null, 'X-Forwarded-For is not the peer');
  // a policy that would admit the WAN once alive does not make a WAN request start it
  const staleWan = { a: { name: 'monad:demo', kind: 'monad', port: 4100, lastSeenMs: 1, ttlMs: 1, trust: 'peer',
    exposure: { enabled: true, visibility: 'wan', network: { allowWan: true } } } };
  assert.equal(door({ remote: '8.8.8.8', catalog, apps: staleWan }).popen, null, 'a wan policy does not let the internet spawn');

  // a browser navigation from outside still lands on the entry point, without a spawn
  const nav = door({ remote: '8.8.8.8', catalog, accept: 'text/html', doorEntry: '1' });
  assert.equal(nav.exec, '@door_entry');
  assert.equal(nav.popen, null);

  // no catalog entry: 404 monad_not_found, as before
  const missing = door({ remote: '127.0.0.1', catalog: {} });
  assert.equal(missing.exit, 404);
  assert.equal(missing.json.error, 'monad_not_found');
  assert.equal(missing.popen, null);

  // loopback: spawned, with cwd and the log path quoted
  const local = door({ remote: '127.0.0.1', catalog });
  assert.ok(local.popen, 'a loopback request starts the catalog entry');
  assert.ok(local.popen!.startsWith(`cd '/srv/it'\\''s; rm -rf ~' && node server.js >> '`), local.popen!);
  assert.ok(local.popen!.endsWith(`/runtime/demo.spawn.log' 2>&1 &`), local.popen!);
  assert.equal(local.slept, 16, 'it waits for the monad to report');
  assert.equal(local.exit, 503);
  assert.equal(local.json.error, 'monad_starting');
  assert.ok(door({ remote: '::1', catalog }).popen, '::1 is loopback');

  // loopback, but the app's last known policy refuses it: not spawned
  const stale = (patch: Record<string, unknown>) => ({ a: { name: 'monad:demo', kind: 'monad', port: 4100, lastSeenMs: 1, ttlMs: 1, ...patch } });
  assert.equal(door({ catalog, apps: stale({ exposure: { enabled: false } }) }).popen, null, 'disabled app');
  assert.equal(door({ catalog, apps: stale({ exposure: { network: { allowLoopback: false } } }) }).popen, null, 'allowLoopback false');
  assert.equal(door({ catalog, apps: stale({ trust: 'guest' }) }).popen, null, 'guest monad, not a health path');
  assert.ok(door({ catalog, apps: stale({ trust: 'guest' }), tail: '/health' }).popen, 'guest monad, /health');
  assert.ok(door({ catalog, apps: stale({ trust: 'peer', exposure: { enabled: true, network: { allowLoopback: true } } }) }).popen, 'an admitting policy');

  // a cwd that cannot be quoted safely: refused, not run
  const bad = door({ catalog: { demo: { cmd: 'x', cwd: '/tmp/a\nrm -rf ~' } } });
  assert.equal(bad.popen, null);
  assert.match(bad.log ?? '', /invalid_cwd/);
  // autoStart false: never
  assert.equal(door({ catalog: { demo: { cmd: 'x', cwd: '/tmp', autoStart: false } } }).popen, null);

  console.log('monad-spawn-lua ok');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
