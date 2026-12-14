// appTree.ts + domainMap.ts: apps declared in the tree (docs/AppsInTheTree.md). The root's own apps, a node's app the
// root approved (bound to its entry kind), and a domain pointing at `app:<name>` of a file app served from that app's
// live release on this machine -- or not at all when this machine lacks it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-app-tree-'));
process.env.NETGET_DATA_DIR = dataDir;
process.env.MONAD_NETGET_DISABLED = '1';

const { readAppTree, appConfigHash, checkAppRecord, releaseFolder, sitesDir, describeApps } = await import('../src/runtime/appTree.ts');
const { generateDomainMap, getDomainMapPath } = await import('../src/runtime/domainMap.ts');

const ROOT = 'gw.test';
const tree: Record<string, Record<string, unknown>> = {
  [ROOT]: {
    'netget/apps': {
      neurons__DOT__me: { entry: 'static', title: 'neurons.me', release: 'r2' },
      fulltrailer: { entry: 'server', monad: 'fulltrailer' },
      broken: { entry: 'static' },                 // a file app with no release
      gone: null,                                  // removed by the root
    },
    'netget/appHosting': {
      polls: { owner: 'ana.gw.test', configHash: appConfigHash({ entry: 'dist' }) },
      turned: { owner: 'bob.gw.test', configHash: appConfigHash({ entry: 'static' }) }, // bob changed the entry since
      fulltrailer: { owner: 'ana.gw.test', configHash: appConfigHash({ entry: 'server' }) }, // the root has its own
    },
  },
  'ana.gw.test': { 'netget/apps/polls': { entry: 'dist', release: 'v7' }, 'netget/apps/fulltrailer': { entry: 'server' } },
  'bob.gw.test': { 'netget/apps/turned': { entry: 'server' } },
};
const read = async (ns: string, p: string) => tree[ns]?.[p];

// ── the tree view ────────────────────────────────────────────────────────────────────────────────────────────────────
const view = await readAppTree(ROOT, read);
assert.deepEqual(view.served.map((a) => [a.name, a.source, a.owner, a.entry, a.release ?? null]), [
  ['fulltrailer', 'root', ROOT, 'server', null],
  ['neurons.me', 'root', ROOT, 'static', 'r2'],
  ['polls', 'node', 'ana.gw.test', 'dist', 'v7'],
], 'root apps, plus the node app the root approved; keys unescape (__DOT__)');
const why = Object.fromEntries(view.notServed.map((n) => [n.name, n.reason]));
assert.equal(why.broken, 'INVALID_RECORD', 'a static app must name its live release');
assert.equal(why.gone, 'REMOVED');
assert.equal(why.turned, 'CONFIG_CHANGED', 'an approval binds the entry kind: a changed entry needs a new approval');
assert.equal(why.fulltrailer, 'ROOT_DECLARES_IT', "the root's own app of a name wins over an approval for it");

// ── what an owner may declare ────────────────────────────────────────────────────────────────────────────────────────
assert.equal(checkAppRecord('Neurons.me', { entry: 'static', release: 'r1' }).ok, false, 'names are lowercase');
assert.equal(checkAppRecord('x', { entry: 'php' }).ok, false, 'unknown entry');
assert.equal(checkAppRecord('x', { entry: 'static', release: '../etc' }).ok, false, 'a release is a name, never a path');
assert.equal(checkAppRecord('x', { entry: 'static', release: 'a/b' }).ok, false);
assert.equal(checkAppRecord('x', { entry: 'server' }).ok, true, 'a process app needs no release');
assert.equal(appConfigHash({ entry: 'static', release: 'r1' } as any), appConfigHash({ entry: 'static', release: 'r9' } as any),
  'publishing a new release does not need a new approval');

// ── releases on this machine ─────────────────────────────────────────────────────────────────────────────────────────
const sites = sitesDir(dataDir);
assert.equal(sites, path.join(dataDir, 'sites'));
fs.mkdirSync(path.join(sites, 'neurons.me', 'r2'), { recursive: true });
fs.writeFileSync(path.join(sites, 'neurons.me', 'r2', 'index.html'), '<h1>neurons.me r2</h1>');
fs.mkdirSync(path.join(sites, 'neurons.me', 'r1'), { recursive: true });
fs.writeFileSync(path.join(sites, 'neurons.me', 'r1', 'index.html'), '<h1>r1</h1>');
const neurons = view.served.find((a) => a.name === 'neurons.me')!;
assert.equal(releaseFolder(neurons, sites), path.join(sites, 'neurons.me', 'r2'), 'the release the tree names');
assert.equal(releaseFolder(view.served.find((a) => a.name === 'polls')!, sites), null, 'v7 is not on this machine: null, never another release');

// ── the panel's view (GET /apps-tree) ───────────────────────────────────────────────────────────────────────────────
{
  const domains = [
    { domain: 'neurons.me', target: 'app:neurons.me' },
    { domain: 'www.neurons.me', target: 'APP:Neurons.me' },
    { domain: 'ft.example', target: 'app:fulltrailer' },
    { domain: 'other.example', target: '127.0.0.1:4000' },
    { target: 'app:polls' },                             // no domain: not a row
  ];
  const pub = describeApps(view, sites, domains);
  const by = Object.fromEntries(pub.apps.map((a) => [a.name, a]));
  assert.deepEqual(by['neurons.me'].domains, ['neurons.me', 'www.neurons.me'], 'domains pointing at app:<name>, any case');
  assert.equal(by['neurons.me'].releaseOnThisMachine, true);
  assert.equal(by.polls.releaseOnThisMachine, false, 'v7 is not here: the panel says so');
  assert.equal(by.fulltrailer.releaseOnThisMachine, null, 'a process app has no release on disk');
  assert.equal(by['neurons.me'].folder, undefined, 'no folder for the public view');
  assert.equal(pub.notServed.length, view.notServed.length, 'what is not served, with its reason');
  const admin = describeApps(view, sites, domains, { withFolders: true });
  assert.equal(admin.apps.find((a) => a.name === 'neurons.me')!.folder, path.join(sites, 'neurons.me', 'r2'), 'an admin sees the folder');
  assert.equal(admin.apps.find((a) => a.name === 'polls')!.folder, undefined, 'never a folder that is not there');
}
{
  const { classifyRoute } = await import('../src/gateway/adminGate.mjs');
  assert.equal(classifyRoute('GET', '/apps-tree'), 'public', 'the tree is public: anyone may read what it declares');
}
{
  const { appState } = await import('../src/htmls/Netget-REACT/frontend_local/src/components/treeAppsState.js');
  assert.equal(appState({ releaseOnThisMachine: true }).label, 'live');
  assert.equal(appState({ releaseOnThisMachine: false }).label, 'release missing here');
  assert.equal(appState({ releaseOnThisMachine: null }).label, 'process');
}

// ── the routing table ────────────────────────────────────────────────────────────────────────────────────────────────
await generateDomainMap({
  readTree: async () => ({
    served: [
      { domain: 'neurons.me', type: 'server', target: 'app:neurons.me', source: 'root', owner: ROOT },
      { domain: 'polls.example', type: 'server', target: 'app:polls', source: 'root', owner: ROOT },
      { domain: 'fulltrailer.example', type: 'server', target: 'app:fulltrailer', source: 'root', owner: ROOT },
    ],
    notServed: [],
  }),
  readLegacy: async () => [],
  readDeclared: async () => [],
  readApps: async () => view,
  sitesDir: sites,
  root: ROOT,
});
const map = JSON.parse(fs.readFileSync(getDomainMapPath(), 'utf8'));
assert.deepEqual(map.domains['neurons.me'], { type: 'static', root: path.join(sites, 'neurons.me', 'r2'), ssl: { enabled: false } },
  "a domain pointing at a file app is served from that app's live release");
assert.equal(map.domains['polls.example'], undefined, 'a release this machine does not have is not served (no stale folder)');
assert.equal(map.domains['fulltrailer.example']?.target, 'app:fulltrailer', 'a process app still resolves live through the registry');

// Publishing is one write: the tree names r1 again (a rollback), the next map serves r1.
await generateDomainMap({
  readTree: async () => ({ served: [{ domain: 'neurons.me', type: 'server', target: 'app:neurons.me', source: 'root', owner: ROOT }], notServed: [] }),
  readLegacy: async () => [], readDeclared: async () => [], sitesDir: sites, root: ROOT,
  readApps: async () => ({ served: [{ ...neurons, release: 'r1' }], notServed: [] }),
});
assert.equal(JSON.parse(fs.readFileSync(getDomainMapPath(), 'utf8')).domains['neurons.me'].root, path.join(sites, 'neurons.me', 'r1'));

// A failed app read never drops the map: the domains still project (a file-app domain then resolves as a plain app:).
await generateDomainMap({
  readTree: async () => ({ served: [{ domain: 'fulltrailer.example', type: 'server', target: 'app:fulltrailer', source: 'root', owner: ROOT }], notServed: [] }),
  readLegacy: async () => [], readDeclared: async () => [], sitesDir: sites, root: ROOT,
  readApps: async () => { throw new Error('monad unreachable'); },
});
assert.equal(JSON.parse(fs.readFileSync(getDomainMapPath(), 'utf8')).domains['fulltrailer.example']?.target, 'app:fulltrailer');

fs.rmSync(dataDir, { recursive: true, force: true });
console.log('app-tree: ok');
