/**
 * appTreeFixture.ts -- one fixture for every apps-by-path test (docs/AppsInTheTree.md):
 *
 *   FIXTURE_TREE / writeFixtureReleases   a root, its users, their apps, and the releases on disk
 *   startStandInMonad                     a stand-in monad that holds a tree (and the root's user directory)
 *   startGatewayApi                       the gateway's real router (localNetget.js) on a free port
 *   APP_PATH_CASES                        one table of requests and what each must get, held against every path that
 *                                         answers an app: the pure decision (decideAppRequest), a Node front
 *                                         (serveAppRequest, what dev-env runs) and nginx (lib/app_tree.lua)
 *
 * Every app's files carry a marker (APP:<who>-<name>) so a test can tell which app answered, and that none did.
 * Disposable only: temp dirs, loopback ports.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { appConfigHash } from '../../src/runtime/appTree.ts';

export const ROOT = 'localhost';

export const FIXTURE_TREE: Record<string, Record<string, unknown>> = {
  [ROOT]: {
    netget: {
      apps: {
        fulltrailer: { entry: 'static', release: 'r3', inherit: true, title: 'FullTrailer' },
        wiki: { entry: 'static', release: 'w1' },                    // the root's, not passed down
        polls: { entry: 'static', release: 'not-here', inherit: true }, // declared, release not on this machine
        escape: { entry: 'static', release: 'e1' },                  // a release with a symlink that leads out
        linked: { entry: 'static', release: 'l1' },                  // the release folder itself is a symlink out
      },
      // a process app approved for sui, for exactly this configuration
      appHosting: { api: { owner: 'sui.localhost', configHash: appConfigHash({ entry: 'server' }) } },
    },
  },
  'sui.localhost': {
    netget: {
      apps: {
        fulltrailer: { entry: 'static', release: 'mine-1', title: 'Sui fork' }, // covers the root's
        broken: { entry: 'static' },                                            // invalid: no release
        api: { entry: 'server' },                                               // approved process app
        game: { entry: 'server' },                                              // process app, not approved
        borrowed: { entry: 'static', release: 'b1' },                           // a symlink to claude's release
      },
    },
  },
  'ana.localhost': { netget: { apps: { fulltrailer: null } } },                         // removed: covers nothing
  'bob.localhost': { netget: { apps: { fulltrailer: { entry: 'static' } } } },          // invalid, still covers
  'claude.localhost': { netget: { apps: { notes: { entry: 'static', release: 'n1' } } } },
};

export const FIXTURE_USERS = ['sui', 'ana', 'bob', 'claude', 'grok'];

/** The releases on disk, relative to sitesDir. The root's at <name>/<release>, anyone else's under @<owner>. */
export const FIXTURE_FILES: Record<string, string> = {
  'fulltrailer/r3/index.html': '<h1>APP:root-fulltrailer</h1>',
  'fulltrailer/r3/app.js': 'console.log("APP:root-fulltrailer")',
  'fulltrailer/r3/a b.txt': 'APP:root-fulltrailer spaced',
  'wiki/w1/index.html': '<h1>APP:root-wiki</h1>',
  'escape/e1/index.html': '<h1>APP:root-escape</h1>',
  '@sui.localhost/fulltrailer/mine-1/index.html': '<h1>APP:sui-fulltrailer</h1>',
  '@claude.localhost/notes/n1/index.html': '<h1>APP:claude-notes</h1>',
};

/** Writes the releases under `sites`, plus a secret outside it and a symlink to it inside escape/e1. */
export function writeFixtureReleases(sites: string): { secret: string } {
  for (const [rel, body] of Object.entries(FIXTURE_FILES)) {
    const f = path.join(sites, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
  const secret = path.join(path.dirname(path.resolve(sites)), 'secret.txt');
  fs.writeFileSync(secret, 'SECRET-OUTSIDE-THE-RELEASE');
  fs.symlinkSync(secret, path.join(sites, 'escape/e1/leak.txt'));
  // a symlink that stays inside its own release: still refused (no symlink is ever followed below sites)
  fs.symlinkSync(path.join(sites, 'escape/e1/index.html'), path.join(sites, 'escape/e1/inner.html'));
  // a release folder that is a symlink to a folder outside sites
  const outside = path.join(path.dirname(path.resolve(sites)), 'outside-release');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'index.html'), 'SECRET-OUTSIDE-THE-RELEASE index');
  fs.mkdirSync(path.join(sites, 'linked'), { recursive: true });
  fs.symlinkSync(outside, path.join(sites, 'linked/l1'));
  // sui's release folder is a symlink to claude's: another owner's files
  fs.mkdirSync(path.join(sites, '@sui.localhost/borrowed'), { recursive: true });
  fs.symlinkSync(path.join(sites, '@claude.localhost/notes/n1'), path.join(sites, '@sui.localhost/borrowed/b1'));
  return { secret };
}

/** A reader over a tree object, the TreeReader shape (namespace, slash path) -> value | undefined. */
export function treeReader(tree: Record<string, any>, count?: { reads: number }) {
  return async (namespace: string, p: string) => {
    if (count) count.reads += 1;
    let node: any = tree[namespace];
    for (const seg of String(p).split('/').filter(Boolean)) node = node?.[seg];
    return node;
  };
}

/**
 * A stand-in monad: GET /<path> with x-forwarded-host = the namespace answers the tree's value (404 when absent);
 * GET / to the root answers its user directory. `asked` records which namespace each directory read was for.
 */
export async function startStandInMonad(tree: Record<string, any>, users: string[] = []) {
  const state = { directory: { ok: true, users: users.map((username) => ({ username })) } as any, asked: [] as string[] };
  const server = http.createServer((req, res) => {
    const ns = String(req.headers['x-forwarded-host'] || '');
    const url = String(req.url).split('?')[0];
    res.setHeader('content-type', 'application/json');
    if (url === '/') {
      state.asked.push(ns);
      res.end(JSON.stringify(ns === ROOT ? state.directory : { ok: true, users: [] }));
      return;
    }
    let node: any = tree[ns];
    for (const seg of decodeURIComponent(url).split('/').filter(Boolean)) node = node?.[seg];
    if (node === undefined) { res.statusCode = 404; res.end('{}'); return; }
    res.end(JSON.stringify({ ok: true, value: node }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    origin: `http://127.0.0.1:${(server.address() as any).port}`,
    state,
    close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}

/** The gateway's real router. Set NETGET_DATA_DIR / NETGET_MONAD_ORIGIN / NETGET_MONAD_NAMESPACE before calling. */
export async function startGatewayApi() {
  const routerPath = path.resolve('src/htmls/Netget-REACT/backend/routes/localNetget.js');
  const express: any = createRequire(routerPath)('express');
  const router: any = (await import(routerPath)).default;
  const app = express();
  app.use('/', router);
  const server: http.Server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  return {
    port: (server.address() as any).port as number,
    origin: `http://127.0.0.1:${(server.address() as any).port}`,
    close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}

// ── the table ──────────────────────────────────────────────────────────────────────────────────────────────────────
export type AppPathCase = {
  name: string;
  host: string;
  path: string;
  method?: 'GET' | 'HEAD' | 'POST';
  /** what the decision is (decideAppRequest's kind) */
  kind: 'file' | 'redirect' | 'refused' | 'fallback';
  /** file: the marker the body must carry (empty for HEAD); refused: the reason; redirect: the location */
  marker?: string;
  reason?: string;
  location?: string;
  contentType?: RegExp;
};

export const APP_PATH_CASES: AppPathCase[] = [
  // the root's own apps
  { name: 'root app without the slash goes to the slash', host: 'localhost', path: '/apps/fulltrailer', kind: 'redirect', location: '/apps/fulltrailer/' },
  { name: 'the redirect keeps the query', host: 'localhost', path: '/apps/fulltrailer?x=1', kind: 'redirect', location: '/apps/fulltrailer/?x=1' },
  { name: "root app's index", host: 'localhost', path: '/apps/fulltrailer/', kind: 'file', marker: 'APP:root-fulltrailer', contentType: /text\/html/ },
  { name: 'an asset of the release', host: 'localhost', path: '/apps/fulltrailer/app.js', kind: 'file', marker: 'console.log', contentType: /javascript/ },
  { name: 'an escaped file name', host: 'localhost', path: '/apps/fulltrailer/a%20b.txt', kind: 'file', marker: 'spaced' },
  { name: "a path with no file is the app's index (single-page app)", host: 'localhost', path: '/apps/fulltrailer/deep/route', kind: 'file', marker: 'APP:root-fulltrailer' },
  { name: 'HEAD answers like GET, without a body', host: 'localhost', path: '/apps/fulltrailer/', method: 'HEAD', kind: 'file' },
  { name: 'a root app that is not passed down, on the root', host: 'localhost', path: '/apps/wiki/', kind: 'file', marker: 'APP:root-wiki' },
  // users
  { name: "a user's own app covers the root's", host: 'sui.localhost', path: '/apps/fulltrailer/', kind: 'file', marker: 'APP:sui-fulltrailer' },
  { name: 'a user without an app of that name inherits it', host: 'grok.localhost', path: '/apps/fulltrailer/', kind: 'file', marker: 'APP:root-fulltrailer' },
  { name: 'the port is transport', host: 'sui.localhost:8099', path: '/apps/fulltrailer/', kind: 'file', marker: 'APP:sui-fulltrailer' },
  { name: 'a removed record (null) covers nothing', host: 'ana.localhost', path: '/apps/fulltrailer/', kind: 'file', marker: 'APP:root-fulltrailer' },
  { name: "a user's own app, from its own folder", host: 'claude.localhost', path: '/apps/notes/', kind: 'file', marker: 'APP:claude-notes' },
  { name: 'a root app not marked inherit is not under a user', host: 'grok.localhost', path: '/apps/wiki/', kind: 'fallback' },
  { name: "the root's host does not serve a user's app", host: 'localhost', path: '/apps/notes/', kind: 'fallback' },
  { name: "another user does not see a user's app", host: 'grok.localhost', path: '/apps/notes/', kind: 'fallback' },
  // declared and not served: says why, never another app in its place
  { name: 'release not on this machine', host: 'localhost', path: '/apps/polls/', kind: 'refused', reason: 'RELEASE_NOT_ON_THIS_MACHINE' },
  { name: 'inherited, release not on this machine', host: 'grok.localhost', path: '/apps/polls/', kind: 'refused', reason: 'RELEASE_NOT_ON_THIS_MACHINE' },
  { name: 'an invalid record of the user', host: 'sui.localhost', path: '/apps/broken/', kind: 'refused', reason: 'INVALID_RECORD' },
  { name: "an invalid user record still covers the root's app", host: 'bob.localhost', path: '/apps/fulltrailer/', kind: 'refused', reason: 'INVALID_RECORD' },
  { name: 'a process app the root has not approved', host: 'sui.localhost', path: '/apps/game/', kind: 'refused', reason: 'NEEDS_ROOT_APPROVAL' },
  { name: 'a symlink never leads out of the release', host: 'localhost', path: '/apps/escape/leak.txt', kind: 'refused', reason: 'UNSAFE_PATH' },
  { name: 'a symlink inside the release is not followed either', host: 'localhost', path: '/apps/escape/inner.html', kind: 'refused', reason: 'UNSAFE_PATH' },
  { name: 'a release folder that is a symlink out of sites', host: 'localhost', path: '/apps/linked/', kind: 'refused', reason: 'RELEASE_NOT_CONTAINED' },
  { name: "a release folder that is a symlink to another owner's release", host: 'sui.localhost', path: '/apps/borrowed/', kind: 'refused', reason: 'RELEASE_NOT_CONTAINED' },
  // not an app of the tree: goes where it went before
  { name: 'an approved process app is not files', host: 'sui.localhost', path: '/apps/api/', kind: 'fallback' },
  { name: 'only GET and HEAD are files', host: 'localhost', path: '/apps/fulltrailer/', method: 'POST', kind: 'fallback' },
  { name: 'the machine address keeps the registry of processes', host: '127.0.0.1', path: '/apps/fulltrailer/', kind: 'fallback' },
  { name: 'an encoded separator', host: 'localhost', path: '/apps/fulltrailer/..%2f..%2fsecret.txt', kind: 'fallback' },
  { name: 'a nested name is not a user', host: 'a.b.localhost', path: '/apps/fulltrailer/', kind: 'fallback' },
  { name: 'another root', host: 'other.test', path: '/apps/fulltrailer/', kind: 'fallback' },
  { name: 'a name the tree does not know', host: 'localhost', path: '/apps/nothing/', kind: 'fallback' },
  { name: '/apps alone is the listing', host: 'localhost', path: '/apps', kind: 'fallback' },
];

/** Every marker of the fixture: a fallback answer must carry none of them. */
export const ANY_APP_MARKER = /APP:|SECRET-OUTSIDE/;
