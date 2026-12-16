// GET /apps-users (localNetget.js, docs/AppsInTheTree.md step 6): the root's users, as its monad lists them to the
// root's address, and each user's own apps, what it inherits and what is not served. Plus the panel's helpers.
// A stand-in monad holds the directory and the tree; the router is the real one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-apps-users-'));
process.env.NETGET_DATA_DIR = dataDir;
process.env.NETGET_MONAD_NAMESPACE = 'localhost';
process.env.MONAD_NETGET_DISABLED = '1';
delete process.env.NETGET_SITES_DIR;
delete process.env.MONAD_INTERNAL_TOKEN;

const ROOT = 'localhost';
const tree: Record<string, any> = {
  [ROOT]: { netget: { apps: { fulltrailer: { entry: 'static', release: 'r3', inherit: true }, wiki: { entry: 'static', release: 'w1' } } } },
  'sui.localhost': { netget: { apps: { fulltrailer: { entry: 'static', release: 'mine-1', title: 'Sui fork' }, game: { entry: 'server' } } } },
  'ana.localhost': { netget: { apps: { notes: { entry: 'static', release: 'not-here' } } } },
  'bob.localhost': {},
};
let directory: any = { ok: true, users: [{ username: 'sui' }, { username: 'ana' }, { username: 'bob' }, { username: 'Bad_Name' }] };
const asked: string[] = [];
const monad = http.createServer((req, res) => {
  const ns = String(req.headers['x-forwarded-host'] || '');
  res.setHeader('content-type', 'application/json');
  const url = String(req.url).split('?')[0];
  if (url === '/') { asked.push(ns); res.end(JSON.stringify(ns === ROOT ? directory : { ok: true, users: [] })); return; }
  let node: any = tree[ns];
  for (const seg of decodeURIComponent(url).split('/').filter(Boolean)) node = node?.[seg];
  if (node === undefined) { res.statusCode = 404; res.end('{}'); return; }
  res.end(JSON.stringify({ ok: true, value: node }));
});
await new Promise<void>((r) => monad.listen(0, '127.0.0.1', () => r()));
process.env.NETGET_MONAD_ORIGIN = `http://127.0.0.1:${(monad.address() as any).port}`;

const sites = path.join(dataDir, 'sites');
fs.mkdirSync(path.join(sites, '@sui.localhost', 'fulltrailer', 'mine-1'), { recursive: true });
fs.writeFileSync(path.join(sites, '@sui.localhost', 'fulltrailer', 'mine-1', 'index.html'), 'sui');

const routerPath = path.resolve('src/htmls/Netget-REACT/backend/routes/localNetget.js');
const express: any = createRequire(routerPath)('express');
const router: any = (await import(routerPath)).default;
const app = express(); app.use('/', router);
const server: http.Server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${(server.address() as any).port}`;

try {
  const body: any = await (await fetch(`${base}/apps-users`)).json();
  assert.equal(body.success, true);
  assert.equal(body.root, ROOT);
  assert.deepEqual(asked, [ROOT], "the directory is asked of the root's address only");
  assert.deepEqual(body.inheritable, ['fulltrailer']);
  assert.deepEqual(body.users.map((u: any) => u.owner), ['ana.localhost', 'sui.localhost'], 'sorted; users without apps are counted, not listed');
  assert.equal(body.withoutApps, 1, 'bob');

  const sui = body.users.find((u: any) => u.handle === 'sui');
  assert.deepEqual(sui.own, [{ name: 'fulltrailer', entry: 'static', title: 'Sui fork', release: 'mine-1', releaseOnThisMachine: true, path: '/apps/fulltrailer/' }]);
  assert.deepEqual(sui.inherited, [], "its own fulltrailer covers the root's");
  assert.deepEqual(sui.notServed.map((n: any) => [n.owner, n.name, n.reason]).sort(), [
    ['localhost', 'fulltrailer', 'COVERED_BY_USER'],
    ['sui.localhost', 'game', 'NEEDS_ROOT_APPROVAL'],
  ]);
  const ana = body.users.find((u: any) => u.handle === 'ana');
  assert.equal(ana.own[0].releaseOnThisMachine, false, 'the release is not on this machine');
  assert.deepEqual(ana.inherited, ['fulltrailer']);
  assert.ok(!body.users.some((u: any) => u.handle === 'bad_name'), 'a name that is not a DNS label is not a user here');

  // the directory cannot be read: an error, never an empty list
  directory = { ok: false, error: 'boom' };
  const failed = await fetch(`${base}/apps-users`);
  assert.equal(failed.status, 502);
  assert.equal((await failed.json() as any).code, 'TREE_UNREADABLE');

  // public, as /apps-tree is
  const { classifyRoute } = await import('../src/gateway/adminGate.mjs');
  assert.equal(classifyRoute('GET', '/apps-users'), 'public');
  assert.equal(classifyRoute('GET', '/__netget/app-resolve'), 'public');

  // the panel's helpers
  const { userAppUrl, appState, NOT_SERVED_REASONS } = await import('../src/htmls/Netget-REACT/frontend_local/src/components/treeAppsState.js');
  assert.equal(userAppUrl('sui.localhost', '/apps/x/', { protocol: 'http:', port: '' }), 'http://sui.localhost/apps/x/');
  assert.equal(userAppUrl('sui.localhost', '/apps/x/', { protocol: 'http:', port: '7400' }), 'http://sui.localhost:7400/apps/x/');
  assert.equal(appState({ releaseOnThisMachine: false }).label, 'release missing here');
  for (const reason of ['NEEDS_ROOT_APPROVAL', 'COVERED_BY_USER', 'INVALID_RECORD']) assert.ok(NOT_SERVED_REASONS[reason], reason);

  console.log('apps-users-route: ok');
} finally {
  server.close(); monad.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
