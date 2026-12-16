// GET /apps-users (localNetget.js, docs/AppsInTheTree.md step 6): the root's users, as its monad lists them to the
// root's address, and each user's own apps, what it inherits and what is not served. Plus the panel's helpers.
// The fixture tree (helpers/appTreeFixture.ts) in a stand-in monad; the router is the real one. Disposable only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-apps-users-'));
process.env.NETGET_DATA_DIR = dataDir;
process.env.NETGET_MONAD_NAMESPACE = 'localhost';
process.env.MONAD_NETGET_DISABLED = '1';
delete process.env.NETGET_SITES_DIR;
delete process.env.MONAD_INTERNAL_TOKEN;

const { ROOT, FIXTURE_TREE, FIXTURE_USERS, writeFixtureReleases, startStandInMonad, startGatewayApi } = await import('./helpers/appTreeFixture.ts');
// a name in the directory that is not a DNS label: not a user here
const monad = await startStandInMonad(FIXTURE_TREE, [...FIXTURE_USERS, 'Bad_Name']);
process.env.NETGET_MONAD_ORIGIN = monad.origin;
writeFixtureReleases(path.join(dataDir, 'sites'));
const api = await startGatewayApi();

try {
  const body: any = await (await fetch(`${api.origin}/apps-users`)).json();
  assert.equal(body.success, true);
  assert.equal(body.root, ROOT);
  assert.deepEqual(monad.state.asked, [ROOT], "the directory is asked of the root's address only");
  assert.deepEqual(body.inheritable, ['fulltrailer', 'polls']);
  assert.deepEqual(body.users.map((u: any) => u.handle), ['ana', 'bob', 'claude', 'sui'], 'sorted; a user with nothing is counted, not listed');
  assert.equal(body.withoutApps, 1, 'grok');
  assert.ok(!body.users.some((u: any) => u.handle === 'bad_name'), 'a name that is not a DNS label is not a user here');

  const by = (h: string) => body.users.find((u: any) => u.handle === h);
  const sui = by('sui');
  assert.deepEqual(sui.own.map((a: any) => [a.name, a.entry, a.releaseOnThisMachine, a.path]), [
    ['api', 'server', null, '/apps/api/'],
    ['borrowed', 'static', false, '/apps/borrowed/'],   // its release folder is a symlink: not served from here
    ['fulltrailer', 'static', true, '/apps/fulltrailer/'],
  ]);
  assert.equal(sui.own[2].title, 'Sui fork');
  assert.deepEqual(sui.inherited, ['polls'], "its own fulltrailer covers the root's");
  assert.deepEqual(sui.notServed.map((n: any) => [n.owner, n.name, n.reason]).sort(), [
    ['localhost', 'fulltrailer', 'COVERED_BY_USER'],
    ['sui.localhost', 'broken', 'INVALID_RECORD'],
    ['sui.localhost', 'game', 'NEEDS_ROOT_APPROVAL'],
  ]);
  assert.deepEqual(by('ana').own, []);
  assert.deepEqual(by('ana').inherited, ['fulltrailer', 'polls'], 'a removed record covers nothing');
  assert.deepEqual(by('ana').notServed.map((n: any) => n.reason), ['REMOVED']);
  assert.deepEqual(by('bob').inherited, ['polls'], 'an invalid record still covers');
  assert.equal(by('claude').own[0].releaseOnThisMachine, true, "from claude's own folder");

  // the directory cannot be read: an error, never an empty list
  monad.state.directory = { ok: false, error: 'boom' };
  const failed = await fetch(`${api.origin}/apps-users`);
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
  // the panel has words for exactly the reasons the tree can give (no reason without words, no words for a dead reason)
  const { USER_NOT_SERVED_REASONS } = await import('../src/runtime/appTree.ts');
  assert.deepEqual(Object.keys(NOT_SERVED_REASONS).sort(), [...USER_NOT_SERVED_REASONS].sort());

  console.log('apps-users-route: ok');
} finally {
  await api.close(); await monad.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
