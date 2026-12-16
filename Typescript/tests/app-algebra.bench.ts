/**
 * app-algebra.bench.ts -- measurements of the apps-by-path model (docs/AppsInTheTree.md, "The algebra"). Not part of
 * `npm test` (timings depend on the machine): `npm run test:apps:bench`.
 *
 *   1. the laws over several seeds (how many checks, how long)
 *   2. δ = decideAppRequest in memory: per call, with the root's view shared (as the gateway caches it) and without
 *   3. how the view scales with the number of apps a user and the root declare
 *   4. end to end: the shared table of cases through a Node front (dev-env) and through a disposable OpenResty
 *
 * Disposable only: temp dirs, loopback ports, a stand-in monad.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

process.env.MONAD_NETGET_DISABLED = '1';
const pct = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const fmt = (us: number) => (us >= 1000 ? `${(us / 1000).toFixed(2)} ms` : `${us.toFixed(1)} µs`);
const line = (label: string, xs: number[]) =>
  console.log(`  ${label.padEnd(44)} n=${String(xs.length).padStart(6)}  p50 ${fmt(pct(xs, 50)).padStart(9)}  p95 ${fmt(pct(xs, 95)).padStart(9)}  p99 ${fmt(pct(xs, 99)).padStart(9)}  ${Math.round(1e6 / (xs.reduce((a, b) => a + b, 0) / xs.length)).toLocaleString()}/s`);
const time = async (fn: () => Promise<unknown>, n: number) => { const xs: number[] = []; for (let i = 0; i < n; i++) { const t = performance.now(); await fn(); xs.push((performance.now() - t) * 1000); } return xs; };

console.log(`apps-by-path bench  ${os.cpus()[0]?.model ?? ''}  node ${process.version}  ${new Date().toISOString()}\n`);

// ── 1. the laws over several seeds ───────────────────────────────────────────────────────────────────────────────
console.log('1. laws (app-algebra.test.ts), 2000 worlds x 40 requests per seed');
for (const seed of [1, 2, 3, 20261215, 987654321]) {
  const t = performance.now();
  const p = spawnSync('npx', ['tsx', 'tests/app-algebra.test.ts'], { encoding: 'utf8', env: { ...process.env, APP_ALGEBRA_SEED: String(seed), APP_ALGEBRA_WORLDS: '2000' } });
  const head = p.stdout.split('\n')[0];
  console.log(`  seed ${String(seed).padEnd(10)} ${p.status === 0 ? 'ok    ' : 'FAILED'} ${((performance.now() - t) / 1000).toFixed(2)} s wall  ${head.replace(/^app-algebra: ok\s+seed \d+, /, '')}`);
  if (p.status !== 0) { console.log(p.stdout.slice(-2000), p.stderr.slice(-2000)); process.exit(1); }
}

// ── 2. δ in memory ───────────────────────────────────────────────────────────────────────────────────────────────
const { FIXTURE_TREE, APP_PATH_CASES, ROOT, writeFixtureReleases, treeReader, startStandInMonad, startGatewayApi } = await import('./helpers/appTreeFixture.ts');
const { decideAppRequest, serveAppRequest } = await import('../src/runtime/appResolve.ts');
const { readAppTree, readUserApps } = await import('../src/runtime/appTree.ts');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-apps-bench-'));
const sites = path.join(dir, 'sites');
writeFixtureReleases(sites);
const read = treeReader(FIXTURE_TREE);
const rv = await readAppTree(ROOT, read);
console.log('\n2. δ = decideAppRequest, in memory (tree reads are function calls; file checks are real fs calls)');
const req = (host: string, uri: string) => () => decideAppRequest({ host, uri, method: 'GET', root: ROOT, read, sites, rootView: rv });
for (let i = 0; i < 2000; i++) await req('sui.localhost', '/apps/fulltrailer/')(); // warm up
line('root host, file (root view shared)', await time(req('localhost', '/apps/fulltrailer/app.js'), 20000));
line('user host, own file (root view shared)', await time(req('sui.localhost', '/apps/fulltrailer/'), 20000));
line('user host, inherited file (root view shared)', await time(req('grok.localhost', '/apps/fulltrailer/'), 20000));
line('user host, refused', await time(req('sui.localhost', '/apps/game/'), 20000));
line('fallback before any read (bad address)', await time(req('a.b.localhost', '/apps/fulltrailer/'), 20000));
line('user host, own file (root view read each time)', await time(() => decideAppRequest({ host: 'sui.localhost', uri: '/apps/fulltrailer/', method: 'GET', root: ROOT, read, sites }), 20000));

// ── 3. scaling of the view ───────────────────────────────────────────────────────────────────────────────────────
console.log('\n3. V_h = readUserApps: K apps in the root (half inheritable) and K in the user (half covering the root\'s)');
for (const K of [10, 100, 1000, 10000]) {
  const tr: Record<string, unknown> = {}; const th: Record<string, unknown> = {};
  for (let i = 0; i < K; i++) tr[`app${i}`] = { entry: 'static', release: 'r1', ...(i % 2 ? { inherit: true } : {}) };
  for (let i = 0; i < K; i++) th[`app${i * 2}`] = { entry: 'static', release: 'u1' };
  const big = treeReader({ [ROOT]: { netget: { apps: tr } }, 'sui.localhost': { netget: { apps: th } } });
  const bigRoot = await readAppTree(ROOT, big);
  const n = K >= 10000 ? 30 : K >= 1000 ? 200 : 2000;
  line(`K = ${K}  readUserApps`, await time(() => readUserApps(ROOT, 'sui', big, bigRoot), n));
  line(`K = ${K}  readAppTree (the root's view)`, await time(() => readAppTree(ROOT, big), n));
}

// ── 4. end to end ────────────────────────────────────────────────────────────────────────────────────────────────
console.log(`\n4. end to end, the shared table (${APP_PATH_CASES.length} cases) x 30 rounds, keep-alive off`);
const get = (port: number, host: string, p: string, method = 'GET') => new Promise<void>((resolve, reject) => {
  const q = http.request({ host: '127.0.0.1', port, path: p, method, headers: { Host: host }, agent: false }, (r) => { r.resume(); r.on('end', () => resolve()); });
  q.on('error', reject); q.end();
});
const front = http.createServer(async (rq, rs) => {
  try { if (await serveAppRequest(rq, rs, { root: ROOT, read, sites, rootView: rv })) return; rs.writeHead(418); rs.end(); } catch { rs.writeHead(502); rs.end(); }
});
await new Promise<void>((r) => front.listen(0, '127.0.0.1', () => r()));
const fport = (front.address() as any).port;
const round = async (port: number, filter: (k: string) => boolean) => {
  const xs: number[] = [];
  for (let i = 0; i < 30; i++) for (const c of APP_PATH_CASES) {
    if (!filter(c.kind)) continue;
    const t = performance.now(); await get(port, c.host, c.path, c.method ?? 'GET'); xs.push((performance.now() - t) * 1000);
  }
  return xs;
};
line('node front (dev-env), file|redirect|refused', await round(fport, (k) => k !== 'fallback'));
front.close();

const { findOpenResty, startDisposableOpenResty } = await import('./helpers/disposableOpenResty.ts');
if (!findOpenResty()) console.log('  nginx: skipped (no openresty on this machine)');
else {
  const dataDir = path.join(dir, 'gw');
  fs.mkdirSync(dataDir);
  Object.assign(process.env, { NETGET_DATA_DIR: dataDir, NETGET_MONAD_NAMESPACE: ROOT });
  delete process.env.NETGET_SITES_DIR; delete process.env.MONAD_INTERNAL_TOKEN;
  writeFixtureReleases(path.join(dataDir, 'sites'));
  const monad = await startStandInMonad(FIXTURE_TREE);
  process.env.NETGET_MONAD_ORIGIN = monad.origin;
  const api = await startGatewayApi();
  const ng = await startDisposableOpenResty({ backendPort: api.port, luaRoot: path.resolve('src/modules/NetGetX/OpenResty/lua') });
  try {
    for (const c of APP_PATH_CASES) await get(ng.httpPort, c.host, c.path); // warm up (and fill the 2 s root view cache)
    line('nginx -> lua -> gateway API -> monad, file|redirect|refused', await round(ng.httpPort, (k) => k !== 'fallback'));
    const xs: number[] = [];
    for (let i = 0; i < 300; i++) { const t = performance.now(); await get(ng.httpPort, '127.0.0.1', '/__netget_none'); xs.push((performance.now() - t) * 1000); }
    line('nginx, a path that never asks (baseline)', xs);
  } finally { await ng.stop().catch(() => {}); await api.close(); await monad.close(); }
}
fs.rmSync(dir, { recursive: true, force: true });
console.log('\nbench: done');
