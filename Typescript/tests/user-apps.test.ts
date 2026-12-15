// appTree.ts readUserApps: what a user of the root sees (docs/AppsInTheTree.md, "Root apps, user apps, inheritance").
// The user's own apps + the root's apps declared `inherit: true`; on a name in both, the user's wins.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { readAppTree, readUserApps, appConfigHash, checkAppRecord, releaseFolder, ownerSitesDir } = await import('../src/runtime/appTree.ts');

const ROOT = 'localhost';
const SUI = 'sui.localhost';
const tree: Record<string, Record<string, unknown>> = {
  [ROOT]: {
    'netget/apps': {
      fulltrailer: { entry: 'static', release: 'r3', inherit: true },     // reaches the users
      polls: { entry: 'dist', release: 'v2', inherit: true },
      notes: { entry: 'static', release: 'n1', inherit: true },
      netget: { entry: 'server', monad: 'netget' },                       // admin: not inheritable (no flag)
      shy: { entry: 'static', release: 's1', inherit: false },
      wiki: { entry: 'static', release: 'w1', inherit: true },
    },
    'netget/appHosting': {
      blog: { owner: 'ana.localhost', configHash: appConfigHash({ entry: 'static' }) }, // a node app for a domain
      api: { owner: SUI, configHash: appConfigHash({ entry: 'server' }) },              // the root approved sui's process
      worker: { owner: SUI, configHash: appConfigHash({ entry: 'server' }) },           // approved as server, now vite
      game: { owner: 'ana.localhost', configHash: appConfigHash({ entry: 'server' }) }, // approved for someone else
    },
  },
  'ana.localhost': { 'netget/apps': { blog: { entry: 'static', release: 'b1' } } },
  [SUI]: {
    'netget/apps': {
      fulltrailer: { entry: 'static', release: 'mine-1', title: 'my fork' }, // covers the root's
      polls: { entry: 'static' },                                           // invalid: still covers the root's
      notes: null,                                                          // removed: covers nothing
      photos: { entry: 'dist', release: 'p1', inherit: true },              // a user passes nothing down
      api: { entry: 'server', monad: 'sui-api' },                           // approved by the root
      worker: { entry: 'vite' },
      game: { entry: 'server' },
      lone: { entry: 'server' },                                            // no approval at all
    },
  },
};
const read = async (ns: string, p: string) => {
  const branch = tree[ns] ?? {};
  if (p in branch) return branch[p];
  const [head, ...rest] = p.split('/');
  const parent = branch[`${head}/${rest[0]}`];
  return rest.length > 1 && parent && typeof parent === 'object' ? (parent as any)[rest.slice(1).join('/')] : undefined;
};

// the flag: only a boolean, and only `true` is recorded
assert.equal(checkAppRecord('x', { entry: 'static', release: 'r', inherit: 'yes' }).ok, false, 'inherit is a boolean');
assert.equal((checkAppRecord('x', { entry: 'static', release: 'r', inherit: false }) as any).inherit, undefined);
assert.equal((checkAppRecord('x', { entry: 'static', release: 'r', inherit: true }) as any).inherit, true);

const rootView = await readAppTree(ROOT, read);
assert.equal(rootView.served.find((a) => a.name === 'fulltrailer')!.inherit, true, "the root's view carries the flag");

const view = await readUserApps(ROOT, 'sui', read, rootView);
assert.equal(view.owner, SUI);
assert.deepEqual(view.served.map((a) => [a.name, a.source, a.owner, a.entry, a.release ?? null]), [
  ['api', 'user', SUI, 'server', null],
  ['fulltrailer', 'user', SUI, 'static', 'mine-1'],
  ['notes', 'inherited', ROOT, 'static', 'n1'],
  ['photos', 'user', SUI, 'dist', 'p1'],
  ['wiki', 'inherited', ROOT, 'static', 'w1'],
]);
const why = Object.fromEntries(view.notServed.map((n) => [`${n.owner}:${n.name}`, n.reason]));
assert.deepEqual(why, {
  [`${SUI}:polls`]: 'INVALID_RECORD',
  [`${SUI}:notes`]: 'REMOVED',
  [`${SUI}:worker`]: 'CONFIG_CHANGED',
  [`${SUI}:game`]: 'NEEDS_ROOT_APPROVAL',
  [`${SUI}:lone`]: 'NEEDS_ROOT_APPROVAL',
  [`${ROOT}:fulltrailer`]: 'COVERED_BY_USER',
  [`${ROOT}:polls`]: 'COVERED_BY_USER',
});

// what never reaches a user
const names = view.served.map((a) => a.name);
assert.ok(!names.includes('netget'), 'a root app without the flag is not inherited (admin)');
assert.ok(!names.includes('shy'), 'inherit: false');
assert.ok(!names.includes('blog'), "a node app the root approved for a domain is not the root's to pass down");
assert.ok(!names.includes('polls'), "an invalid user record covers the root's app of that name; it is not silently replaced");
assert.equal(view.served.find((a) => a.name === 'photos')!.hasOwnProperty('inherit'), false, 'a user passes nothing down');

// inheriting is not owning
assert.equal(view.served.find((a) => a.name === 'wiki')!.owner, ROOT);

// a user with no branch sees exactly what the root passes down
const empty = await readUserApps(ROOT, 'nadie', read, rootView);
assert.deepEqual(empty.served.map((a) => a.name), ['fulltrailer', 'notes', 'polls', 'wiki']);
assert.ok(empty.served.every((a) => a.source === 'inherited' && a.owner === ROOT));
assert.deepEqual(empty.notServed, []);

// ── releases on disk, per owner ─────────────────────────────────────────────────────────────────────────────────────
//   the root's own (and inherited)  <sites>/<name>/<release>        anyone else's  <sites>/@<owner>/<name>/<release>
{
  const sites = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-user-sites-'));
  const put = (...p: string[]) => { fs.mkdirSync(path.join(sites, ...p), { recursive: true }); fs.writeFileSync(path.join(sites, ...p, 'index.html'), p.join('/')); };
  put('fulltrailer', 'r3');                       // the root's fulltrailer
  put('wiki', 'w1');                              // the root's wiki
  put('@sui.localhost', 'fulltrailer', 'mine-1'); // sui's own fulltrailer
  put('@sui.localhost', 'wiki', 'w1');            // sui has no wiki of its own: never read
  put('@ana.localhost', 'blog', 'b1');            // ana's node app

  const by = Object.fromEntries(view.served.map((a) => [a.name, a]));
  assert.equal(releaseFolder(by.fulltrailer, sites), path.join(sites, '@sui.localhost', 'fulltrailer', 'mine-1'), "the user's own: under @owner");
  assert.equal(releaseFolder(by.wiki, sites), path.join(sites, 'wiki', 'w1'), "inherited: the root's folder, never one the user left under the same name");
  assert.equal(releaseFolder(by.photos, sites), null, 'p1 is not on this machine: null');
  const rootFt = rootView.served.find((a) => a.name === 'fulltrailer')!;
  assert.equal(releaseFolder(rootFt, sites), path.join(sites, 'fulltrailer', 'r3'), "the root's layout is unchanged");

  // a node app has ONE folder whoever reads it: through the root's domains or as ana's own
  const blogAsNode = rootView.served.find((a) => a.name === 'blog')!;
  const blogAsUser = (await readUserApps(ROOT, 'ana', read, rootView)).served.find((a) => a.name === 'blog')!;
  assert.equal(blogAsNode.source, 'node');
  assert.equal(releaseFolder(blogAsNode, sites), path.join(sites, '@ana.localhost', 'blog', 'b1'));
  assert.equal(releaseFolder(blogAsUser, sites), releaseFolder(blogAsNode, sites));

  // nothing outside the owner's folder
  assert.equal(ownerSitesDir('../x', sites), null);
  assert.equal(ownerSitesDir('sui', sites), null, 'an owner is a namespace (<handle>.<root>), not a bare label');
  assert.equal(ownerSitesDir('a..b.localhost', sites), null);
  assert.equal(ownerSitesDir(null, sites), path.resolve(sites));
  assert.equal(releaseFolder({ ...by.fulltrailer, owner: '../../etc' }, sites), null);
  assert.equal(releaseFolder({ ...by.fulltrailer, release: '..' }, sites), null);
  assert.equal(releaseFolder({ ...by.fulltrailer, name: '../wiki' } as any, sites), null);
  assert.equal(releaseFolder(by.api, sites), null, 'a process app has no release folder');
  fs.rmSync(sites, { recursive: true, force: true });
}

console.log('user-apps: ok');
