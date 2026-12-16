/**
 * app-resolve.test.ts -- the decision for an app path and its answer (src/runtime/appResolve.ts, docs/AppsInTheTree.md).
 *
 *   1. the shared table (helpers/appTreeFixture.ts) against decideAppRequest: the kind, the reason, the location, the file
 *   2. the same table through a Node front that runs serveAppRequest -- what dev-env runs -- over HTTP
 *   3. the pieces: viewAt, fileInRelease, appAnswer, contentTypeFor, the root view read once and shared
 *
 * apps-by-path-openresty.test.ts holds the same table against nginx; together they say the dev-env and the gateway
 * answer an app path the same way. Disposable only.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  ROOT, FIXTURE_TREE, APP_PATH_CASES, ANY_APP_MARKER, writeFixtureReleases, treeReader,
} from './helpers/appTreeFixture.ts';
import { decideAppRequest, fileInRelease, appAnswer, contentTypeFor, refusalText, serveAppRequest } from '../src/runtime/appResolve.ts';
import { readAppTree, viewAt, isDnsLabel } from '../src/runtime/appTree.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-app-resolve-'));
const sites = path.join(dir, 'sites');
writeFixtureReleases(sites);
const read = treeReader(FIXTURE_TREE);

try {
  // ── 1. the table, against the decision ────────────────────────────────────────────────────────────────────────────
  for (const c of APP_PATH_CASES) {
    const d = await decideAppRequest({ host: c.host, uri: c.path, method: c.method ?? 'GET', root: ROOT, read, sites });
    assert.equal(d.kind, c.kind, `${c.name}: kind (got ${JSON.stringify(d)})`);
    if (d.kind === 'refused') assert.equal(d.reason, c.reason, `${c.name}: reason`);
    if (d.kind === 'redirect') assert.equal(d.location, c.location, `${c.name}: location`);
    if (d.kind === 'file') {
      assert.ok(!path.isAbsolute(d.file) && !d.file.split(/[\\/]/).includes('..'), `${c.name}: a relative file inside sites`);
      if (c.marker) assert.ok(fs.readFileSync(path.join(sites, d.file), 'utf8').includes(c.marker), `${c.name}: the right app`);
    }
  }

  // ── 2. the table, through a Node front (dev-env's) ────────────────────────────────────────────────────────────────
  const front = http.createServer(async (req, res) => {
    try {
      if (await serveAppRequest(req, res, { root: ROOT, read, sites })) return;
      res.writeHead(418, { 'content-type': 'text/plain' }); res.end('FALLBACK');
    } catch (e) { res.writeHead(502); res.end(String(e)); }
  });
  await new Promise<void>((r) => front.listen(0, '127.0.0.1', () => r()));
  const port = (front.address() as any).port;
  const call = (host: string, p: string, method = 'GET') => new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { Host: host } }, (res) => {
      let text = ''; res.on('data', (b) => (text += b)); res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on('error', reject); req.end();
  });
  try {
    for (const c of APP_PATH_CASES) {
      const r = await call(c.host, c.path, c.method ?? 'GET');
      const tag = `node front, ${c.name}`;
      if (c.kind === 'file') {
        assert.equal(r.status, 200, tag); assert.equal(r.headers['x-netget-app'], 'file', tag);
        assert.equal(r.headers['cache-control'], 'no-cache', tag);
        if (c.method === 'HEAD') assert.equal(r.text, '', tag); else if (c.marker) assert.ok(r.text.includes(c.marker), tag);
        if (c.contentType) assert.match(String(r.headers['content-type']), c.contentType, tag);
      } else if (c.kind === 'redirect') {
        assert.equal(r.status, 308, tag); assert.equal(r.headers.location, c.location, tag);
      } else if (c.kind === 'refused') {
        assert.equal(r.status, 404, tag); assert.ok(r.text.includes(String(c.reason)), tag);
        assert.equal(r.headers['x-netget-app'], `refused; ${c.reason}`, tag);
        assert.doesNotMatch(r.text, ANY_APP_MARKER, tag);
      } else {
        assert.equal(r.status, 418, `${tag}: not answered here`); assert.equal(r.headers['x-netget-app'], undefined, tag);
      }
    }
    // the tree cannot be read: 503 for an app path of this root, never passed on as "not mine"
    const failing = http.createServer(async (req, res) => {
      try { if (!(await serveAppRequest(req, res, { root: ROOT, read: async () => { throw new Error('monad down'); }, sites }))) { res.writeHead(418); res.end('FALLBACK'); } }
      catch { res.writeHead(500); res.end('threw'); }
    });
    await new Promise<void>((r) => failing.listen(0, '127.0.0.1', () => r()));
    const status = await new Promise<number>((resolve, reject) => {
      // http.request, not fetch: fetch does not send the Host it is given
      const q = http.request({ host: '127.0.0.1', port: (failing.address() as any).port, path: '/apps/fulltrailer/', headers: { Host: 'localhost' } },
        (r) => { r.resume(); resolve(r.statusCode ?? 0); });
      q.on('error', reject); q.end();
    });
    assert.equal(status, 503, 'the tree cannot be read: unavailable, not fallback');
    failing.close();
  } finally { front.close(); }

  // ── 3. the pieces ─────────────────────────────────────────────────────────────────────────────────────────────────
  const rootView = await readAppTree(ROOT, read);
  // viewAt: the root's host sees only the root's own apps; a user sees readUserApps
  const atRoot = await viewAt(ROOT, null, read, rootView);
  assert.deepEqual(atRoot.served.map((a) => a.name).sort(), ['escape', 'fulltrailer', 'linked', 'polls', 'wiki']);
  const atSui = await viewAt(ROOT, 'sui', read, rootView);
  assert.deepEqual(atSui.served.map((a) => `${a.name}:${a.source}`).sort(), ['api:user', 'borrowed:user', 'fulltrailer:user', 'polls:inherited']);
  assert.deepEqual(atSui.notServed.map((n) => `${n.name}:${n.reason}`).sort(),
    ['broken:INVALID_RECORD', 'fulltrailer:COVERED_BY_USER', 'game:NEEDS_ROOT_APPROVAL']);

  // the root view read once and shared: a request with rootView does not read the root's apps again
  const count = { reads: 0 };
  const counted = treeReader(FIXTURE_TREE, count);
  await decideAppRequest({ host: 'grok.localhost', uri: '/apps/fulltrailer/', method: 'GET', root: ROOT, read: counted, sites, rootView });
  const withView = count.reads; count.reads = 0;
  await decideAppRequest({ host: 'grok.localhost', uri: '/apps/fulltrailer/', method: 'GET', root: ROOT, read: counted, sites });
  assert.ok(count.reads > withView, `the root view is reused (${withView} reads with it, ${count.reads} without)`);

  // fileInRelease
  const rel = path.join(sites, 'fulltrailer', 'r3');
  assert.equal(path.basename(fileInRelease(rel, '/')!.file), 'index.html');
  assert.equal(fileInRelease(rel, '/app.js')!.index, false);
  assert.equal(fileInRelease(rel, '/missing/x')!.index, true, 'single-page fallback');
  assert.equal(fileInRelease(rel, '/../../secret.txt'), null, 'never outside the folder');
  assert.equal(fileInRelease(path.join(sites, 'escape', 'e1'), '/leak.txt'), null, 'a symlink that leads out');
  assert.equal(fileInRelease(path.join(sites, 'escape', 'e1'), '/inner.html'), null, 'a symlink that stays inside: not followed either');

  // physical containment of the release folder: the owner's own, real folder (releaseState)
  const { releaseState, physicallyBelow } = await import('../src/runtime/appTree.ts');
  assert.equal(releaseState({ name: 'linked', entry: 'static', release: 'l1', source: 'root', owner: ROOT }, sites).kind, 'not-contained');
  assert.equal(releaseState({ name: 'borrowed', entry: 'static', release: 'b1', source: 'user', owner: 'sui.localhost' }, sites).kind, 'not-contained');
  assert.equal(releaseState({ name: 'wiki', entry: 'static', release: 'w1', source: 'root', owner: ROOT }, sites).kind, 'here');
  assert.equal(releaseState({ name: 'wiki', entry: 'static', release: 'nope', source: 'root', owner: ROOT }, sites).kind, 'missing');
  assert.equal(physicallyBelow(sites, path.join(sites, '..', 'secret.txt')), false, 'outside sites');
  // the sites folder itself may sit under a symlink (macOS /var -> /private/var): it is the operator's, trusted as is
  const viaLink = path.join(dir, 'sites-link');
  fs.symlinkSync(sites, viaLink);
  assert.equal(releaseState({ name: 'wiki', entry: 'static', release: 'w1', source: 'root', owner: ROOT }, viaLink).kind, 'here');

  // unavailable: a reader that fails makes every app path of this root unavailable; what is not an app path of this
  // root is still decided by the grammar alone (no read), so it stays a fallback
  const down = async () => { throw new Error('monad down'); };
  for (const c of APP_PATH_CASES) {
    const d = await decideAppRequest({ host: c.host, uri: c.path, method: c.method ?? 'GET', root: ROOT, read: down, sites });
    const governed = !['127.0.0.1', 'a.b.localhost', 'other.test'].includes(c.host) && c.method !== 'POST' && c.path !== '/apps' && !c.path.includes('%2f');
    assert.equal(d.kind, governed ? 'unavailable' : 'fallback', `tree down, ${c.name}`);
  }
  assert.deepEqual(appAnswer({ kind: 'unavailable', why: 'x' }, sites)?.status, 503);

  // appAnswer: the same checks lua does on an answer
  assert.equal(appAnswer({ kind: 'file', file: '../secret.txt', index: false }, sites), null);
  assert.equal(appAnswer({ kind: 'redirect', location: '//evil.example/' }, sites), null);
  assert.equal(appAnswer({ kind: 'redirect', location: 'https://evil.example/' }, sites), null);
  assert.equal(appAnswer({ kind: 'fallback', why: 'x' }, sites), null);
  assert.equal(refusalText({ name: 'polls', owner: 'localhost', reason: 'R' }), 'app polls of localhost is not served: R');

  // contentTypeFor
  assert.match(contentTypeFor('a/b/index.HTML'), /text\/html/);
  assert.equal(contentTypeFor('x.wasm'), 'application/wasm');
  assert.equal(contentTypeFor('x.unknown'), 'application/octet-stream');

  // one DNS label rule
  for (const ok of ['sui', 'a', 'a-b', '0x1', 'a'.repeat(63)]) assert.ok(isDnsLabel(ok), ok);
  for (const no of ['', '-a', 'a-', 'A', 'a.b', 'a_b', 'a'.repeat(64)]) assert.ok(!isDnsLabel(no), no);

  console.log(`app-resolve: ok (${APP_PATH_CASES.length} cases x decision + node front)`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
