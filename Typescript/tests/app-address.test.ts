// appAddress.ts: which app an address names (docs/AppsInTheTree.md, "Root apps, user apps, inheritance").
// A user is one label under the root, an app is a path, the port is transport, an IP literal is the machine.
import assert from 'node:assert/strict';

const { resolveAppAddress, hostWithoutPort } = await import('../src/runtime/appAddress.ts');

const ROOT = 'localhost';
const ok = (host: string, path: string) => {
  const r = resolveAppAddress(host, path, ROOT);
  assert.equal(r.ok, true, `${host}${path} should resolve, got ${JSON.stringify(r)}`);
  return (r as { ok: true; address: any }).address;
};
const refused = (host: string, path: string, reason: string) => {
  const r = resolveAppAddress(host, path, ROOT);
  assert.deepEqual(r, { ok: false, reason }, `${host}${path}`);
};

// ── the root's apps and sites ────────────────────────────────────────────────────────────────────────────────────────
assert.deepEqual(ok('localhost', '/apps/fulltrailer'),
  { root: 'localhost', handle: null, owner: 'localhost', kind: 'apps', name: 'fulltrailer', rest: '/' });
assert.deepEqual(ok('localhost', '/sites/neurons.me/about/'),
  { root: 'localhost', handle: null, owner: 'localhost', kind: 'sites', name: 'neurons.me', rest: '/about/' });

// ── a user's apps: a branch of the root ─────────────────────────────────────────────────────────────────────────────
assert.deepEqual(ok('sui.localhost', '/apps/fulltrailer/api/fuel?x=1'),
  { root: 'localhost', handle: 'sui', owner: 'sui.localhost', kind: 'apps', name: 'fulltrailer', rest: '/api/fuel' });
// the listing of what the user sees
assert.deepEqual(ok('sui.localhost', '/apps'), { root: 'localhost', handle: 'sui', owner: 'sui.localhost', kind: 'apps', name: null, rest: null });
assert.deepEqual(ok('sui.localhost', '/apps/'), ok('sui.localhost', '/apps'));
// `fulltrailer.localhost` is the USER fulltrailer, not the app
assert.equal(ok('fulltrailer.localhost', '/apps/x').handle, 'fulltrailer');
refused('fulltrailer.localhost', '/', 'NOT_AN_APP_PATH');

// ── the port is transport: it never changes which app ──────────────────────────────────────────────────────────────
assert.deepEqual(ok('sui.localhost:8099', '/apps/fulltrailer'), ok('sui.localhost', '/apps/fulltrailer'));
assert.deepEqual(ok('LOCALHOST:7400', '/apps/fulltrailer'), ok('localhost', '/apps/fulltrailer'));
assert.deepEqual(ok('sui.localhost.', '/apps/x'), ok('sui.localhost', '/apps/x'));
assert.equal(hostWithoutPort('[::1]:80'), '::1');
assert.equal(hostWithoutPort('sui.localhost:'), 'sui.localhost');

// ── the machine is not a space ──────────────────────────────────────────────────────────────────────────────────────
refused('127.0.0.1', '/apps/fulltrailer', 'MACHINE_ADDRESS');
refused('127.0.0.1:80', '/apps/fulltrailer', 'MACHINE_ADDRESS');
refused('[::1]:80', '/apps/fulltrailer', 'MACHINE_ADDRESS');

// ── what is not a user of this root ─────────────────────────────────────────────────────────────────────────────────
refused('a.b.localhost', '/apps/x', 'NESTED_NAME');
refused('evillocalhost', '/apps/x', 'NOT_UNDER_ROOT');      // a suffix, not on a label boundary
refused('cleaker.me', '/apps/x', 'NOT_UNDER_ROOT');
refused('-sui.localhost', '/apps/x', 'INVALID_HANDLE');
refused('su_i.localhost', '/apps/x', 'INVALID_HANDLE');

// ── what is not an app path ─────────────────────────────────────────────────────────────────────────────────────────
refused('localhost', '/', 'NOT_AN_APP_PATH');
refused('localhost', '/netget', 'NOT_AN_APP_PATH');
refused('localhost', '/appsx/y', 'NOT_AN_APP_PATH');
refused('localhost', '/apps/Full Trailer', 'INVALID_APP_NAME');
refused('localhost', '/apps/-x', 'INVALID_APP_NAME');

// ── nothing whose meaning changes on the way to a file or a server ─────────────────────────────────────────────────
refused('localhost', '/apps/x/../../etc/passwd', 'UNSAFE_PATH');
refused('localhost', '/apps/x/%2e%2e/y', 'UNSAFE_PATH');
refused('localhost', '/apps/x%2fy', 'UNSAFE_PATH');
refused('localhost', '/apps/x/a%5cb', 'UNSAFE_PATH');
refused('localhost', '/apps//x', 'UNSAFE_PATH');
refused('localhost', '/apps/x\\y', 'UNSAFE_PATH');
refused('localhost', 'apps/x', 'UNSAFE_PATH');
refused('localhost', '/apps/x/%E0%A4%A', 'UNSAFE_PATH');   // malformed escape

// ── another root: the grammar does not assume localhost ─────────────────────────────────────────────────────────────
assert.deepEqual(resolveAppAddress('jabellae.cleaker.me', '/apps/polls', 'cleaker.me'),
  { ok: true, address: { root: 'cleaker.me', handle: 'jabellae', owner: 'jabellae.cleaker.me', kind: 'apps', name: 'polls', rest: '/' } });

console.log('app-address: ok');
