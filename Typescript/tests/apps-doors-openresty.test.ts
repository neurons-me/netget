/**
 * apps-doors-openresty.test.ts -- on the admin block, who owns /apps/<name>: a door of this installation or the tree
 * (docs/AppsInTheTree.md, "Doors and the tree on the admin block"; src/runtime/appDoors.ts, lib/app_tree.lua).
 *
 * The contract, each row checked with the gateway's API UP and DOWN, and again after nginx is restarted:
 *
 *   a name reserved by a door (the gateway's own monad, the signed catalog)  -> that door, whatever the API's state
 *   a name with no reservation                                               -> the tree decides
 *   the tree must decide and cannot                                          -> 503 unavailable
 *   the reservations cannot be read                                          -> 503, never "the name is free"
 *   a tree app whose name a door reserves                                    -> shown as a conflict (GET /apps-tree)
 *   a live announcement alone (apps.json)                                    -> reserves nothing: the tree's app wins
 *   <handle>.localhost/apps/<name>                                           -> always the tree's, never a door's
 *
 * Disposable only: its own data dir, a stand-in monad holding the tree, a stand-in "door" process, an OpenResty under a
 * temp dir. Catalog entries have autoStart false: nothing is ever spawned. Skips without OpenResty.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const { findOpenResty, startDisposableOpenResty } = await import('./helpers/disposableOpenResty.ts');
if (!findOpenResty()) { console.log('apps-doors-openresty: skipped (no openresty on this machine)'); process.exit(0); }

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-apps-doors-'));
process.env.NETGET_DATA_DIR = dataDir;
process.env.NETGET_MONAD_NAMESPACE = 'localhost';
process.env.MONAD_NETGET_DISABLED = '1';
delete process.env.NETGET_MONAD_NAME;           // the gateway's own monad: `netget`
delete process.env.NETGET_SITES_DIR;
delete process.env.MONAD_INTERNAL_TOKEN;

const { startStandInMonad, startGatewayApi } = await import('./helpers/appTreeFixture.ts');
const { readDoorReservations } = await import('../src/runtime/appDoors.ts');

// the tree: four root apps, each a file app, inherited by users
const app = (release: string) => ({ entry: 'static', release, inherit: true });
const TREE = {
  localhost: { netget: { apps: {
    netget: app('n1'),        // same name as the gateway's own monad
    wiki: app('w1'),          // same name as a catalog entry, its monad live
    stopped: app('s1'),       // same name as a catalog entry, its monad not running
    polls: app('p1'),         // a monad of this name is live, but only announced (not in the catalog)
    fulltrailer: app('f1'),   // no door of this name
  } } },
};
const sites = path.join(dataDir, 'sites');
for (const n of ['netget', 'wiki', 'stopped', 'polls', 'fulltrailer']) {
  const rel = { netget: 'n1', wiki: 'w1', stopped: 's1', polls: 'p1', fulltrailer: 'f1' }[n];
  fs.mkdirSync(path.join(sites, n, rel!), { recursive: true });
  fs.writeFileSync(path.join(sites, n, rel!, 'index.html'), `<h1>TREE:${n}</h1>`);
}

// one stand-in process behind every live door: answers DOOR:<the monad nginx asked for>
const door = http.createServer((req, res) => { res.setHeader('content-type', 'text/plain'); res.end(`DOOR:${String(req.headers['x-netget-monad']).toLowerCase()}`); });
await new Promise<void>((r) => door.listen(0, '127.0.0.1', () => r()));
const doorPort = (door.address() as any).port as number;
const runtime = path.join(dataDir, 'runtime');
fs.mkdirSync(runtime, { recursive: true });
const live = (name: string) => ({ id: `monad-${name}`, name: `monad:${name}`, kind: 'monad', host: '127.0.0.1', port: doorPort, protocol: 'http',
  lastSeenMs: Date.now(), ttlMs: 3_600_000, trust: 'owner', exposure: { visibility: 'loopback' } });
fs.writeFileSync(path.join(runtime, 'apps.json'), JSON.stringify({ apps: Object.fromEntries(['netget', 'wiki', 'polls', 'ghost'].map((n) => [`monad-${n}`, live(n)])) }));
const catalogFile = path.join(runtime, 'monad-catalog.json');
const CATALOG = JSON.stringify({ wiki: { cmd: 'false', cwd: '~', autoStart: false }, stopped: { cmd: 'false', cwd: '~', autoStart: false } });
fs.writeFileSync(catalogFile, CATALOG);

const monad = await startStandInMonad(TREE);
process.env.NETGET_MONAD_ORIGIN = monad.origin;
const luaRoot = path.resolve('src/modules/NetGetX/OpenResty/lua');

type Res = { status: number; headers: http.IncomingHttpHeaders; text: string };
let ng: Awaited<ReturnType<typeof startDisposableOpenResty>>;
const call = (host: string, p: string) => new Promise<Res>((resolve, reject) => {
  const req = http.request({ host: '127.0.0.1', port: ng.httpPort, path: p, headers: { Host: host, Accept: 'application/json' } }, (res) => {
    let text = ''; res.on('data', (c) => (text += c)); res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
  });
  req.on('error', reject); req.end();
});

// what each path must get; `down` is the API down (and with it, the tree unreadable)
type Want = { door: string } | { tree: string } | { status: number; app?: string };
const ROWS: Array<{ host: string; path: string; up: Want; down: Want; why: string }> = [
  { host: 'localhost', path: '/apps/netget/', up: { door: 'netget' }, down: { door: 'netget' }, why: "the gateway's own monad" },
  { host: 'localhost', path: '/apps/NetGet/x', up: { door: 'netget' }, down: { door: 'netget' }, why: 'a door name, any case' },
  { host: 'localhost', path: '/apps/wiki/', up: { door: 'wiki' }, down: { door: 'wiki' }, why: 'a catalog entry, its monad live' },
  { host: 'localhost', path: '/apps/stopped/', up: { status: 503 }, down: { status: 503 }, why: 'a catalog entry not running: the door says so, the tree app does not answer' },
  { host: 'localhost', path: '/apps/polls/', up: { tree: 'polls' }, down: { status: 503, app: 'unavailable' }, why: 'only announced: reserves nothing' },
  { host: 'localhost', path: '/apps/fulltrailer/', up: { tree: 'fulltrailer' }, down: { status: 503, app: 'unavailable' }, why: 'no door: the tree' },
  { host: 'localhost', path: '/apps/ghost/', up: { door: 'ghost' }, down: { status: 503, app: 'unavailable' }, why: 'no reservation, not in the tree: the registry after the tree said no' },
  { host: 'localhost', path: '/sites/wiki/', up: { tree: 'wiki' }, down: { status: 503, app: 'unavailable' }, why: '/sites has no doors' },
  { host: 'sui.localhost', path: '/apps/wiki/', up: { tree: 'wiki' }, down: { status: 503, app: 'unavailable' }, why: "a user's host: never a door" },
  { host: 'sui.localhost', path: '/apps/netget/', up: { tree: 'netget' }, down: { status: 503, app: 'unavailable' }, why: "a user's host: never a door, not even the gateway's own" },
];

async function checkRows(state: 'up' | 'down', round: string) {
  for (const row of ROWS) {
    const want = row[state];
    const r = await call(row.host, row.path);
    const tag = `${round}, API ${state}: ${row.host}${row.path} (${row.why}) -> ${r.status} ${r.headers['x-netget-app'] ?? ''} ${r.text.slice(0, 60)}`;
    if ('door' in want) {
      assert.equal(r.status, 200, tag); assert.equal(r.text, `DOOR:${want.door}`, tag);
    } else if ('tree' in want) {
      assert.equal(r.status, 200, tag); assert.equal(r.headers['x-netget-app'], 'file', tag);
      assert.ok(r.text.includes(`TREE:${want.tree}`), tag);
    } else {
      assert.equal(r.status, want.status, tag);
      if (want.app) assert.equal(r.headers['x-netget-app'], want.app, tag);
      assert.doesNotMatch(r.text, /TREE:|DOOR:/, `${tag}: no app answered`);
    }
  }
}

let api = await startGatewayApi();
ng = await startDisposableOpenResty({ backendPort: api.port, luaRoot });
try {
  assert.match(ng.appConf, /set \$netget_app_doors "netget";/, "the generated admin block names the gateway's own door");

  // ── the pure reader ─────────────────────────────────────────────────────────────────────────────────────────────
  assert.deepEqual(readDoorReservations(dataDir, 'netget'), { known: true, names: ['netget', 'stopped', 'wiki'] });
  assert.deepEqual(readDoorReservations(path.join(dataDir, 'nowhere'), 'NetGet'), { known: true, names: ['netget'] }, 'no catalog: only the own door');

  // ── the conflict is shown, not presented as published ───────────────────────────────────────────────────────────
  const tree = await new Promise<any>((resolve, reject) => http.get(`${api.origin}/apps-tree`, (res) => {
    let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => resolve(JSON.parse(t)));
  }).on('error', reject));
  const conflicts = tree.apps.filter((a: any) => a.adminDoorConflict).map((a: any) => a.name).sort();
  assert.deepEqual(conflicts, ['netget', 'stopped', 'wiki'], 'tree apps whose name a door reserves');
  assert.deepEqual(tree.doors, { known: true, names: ['netget', 'stopped', 'wiki'] });
  const { appState } = await import('../src/htmls/Netget-REACT/frontend_local/src/components/treeAppsState.js');
  assert.equal(appState({ adminDoorConflict: true, releaseOnThisMachine: true }).color, 'error', 'the panel does not call it live');

  // ── API up, then down: a door answers the same; a tree path becomes unavailable, never another app ──────────────
  await checkRows('up', 'first start');
  await api.close();
  await checkRows('down', 'first start');

  // ── nginx restarted (API still down), then the API back ─────────────────────────────────────────────────────────
  await ng.stop();
  ng = await startDisposableOpenResty({ backendPort: api.port, luaRoot });
  await checkRows('down', 'after an nginx restart');
  await ng.stop();
  api = await startGatewayApi();
  ng = await startDisposableOpenResty({ backendPort: api.port, luaRoot });
  await checkRows('up', 'after both restart');

  // ── reservations that cannot be read: 503, never "free"; the own door still answers ───────────────────────────
  fs.writeFileSync(catalogFile, '{ not json');
  let r = await call('localhost', '/apps/fulltrailer/');
  assert.equal(r.status, 503, 'catalog unreadable'); assert.equal(r.headers['x-netget-app'], 'reservations-unknown');
  assert.doesNotMatch(r.text, /TREE:|DOOR:/);
  r = await call('localhost', '/apps/wiki/');
  assert.equal(r.status, 503, 'a catalog door cannot be known either'); assert.doesNotMatch(r.text, /TREE:|DOOR:/);
  r = await call('localhost', '/apps/netget/');
  assert.equal(r.text, 'DOOR:netget', 'the own door does not depend on the catalog');
  r = await call('sui.localhost', '/apps/fulltrailer/');
  assert.ok(r.text.includes('TREE:fulltrailer'), "a user's host does not read the doors");
  assert.equal(readDoorReservations(dataDir, 'netget').known, false);
  const panel = await new Promise<any>((resolve, reject) => http.get(`${api.origin}/apps-tree`, (res) => {
    let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => resolve(JSON.parse(t)));
  }).on('error', reject));
  assert.equal(panel.doors.known, false, 'the panel is told the doors are unknown');
  fs.writeFileSync(catalogFile, CATALOG);

  // ── a door added later takes the name; removed, the tree has it again ──────────────────────────────────────────
  fs.writeFileSync(catalogFile, JSON.stringify({ ...JSON.parse(CATALOG), fulltrailer: { cmd: 'false', cwd: '~', autoStart: false } }));
  r = await call('localhost', '/apps/fulltrailer/');
  assert.doesNotMatch(r.text, /TREE:/, 'a reserved name is the door\'s, even with no monad running');
  fs.writeFileSync(catalogFile, CATALOG);
  r = await call('localhost', '/apps/fulltrailer/');
  assert.ok(r.text.includes('TREE:fulltrailer'), 'the reservation removed: the tree again');

  console.log(`apps-doors-openresty: ok (${ROWS.length} paths x API up/down x 2 nginx starts, unknown reservations, conflicts)`);
} finally {
  await ng.stop().catch(() => {});
  await api.close().catch(() => {});
  await monad.close().catch(() => {});
  door.close(); door.closeAllConnections();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
