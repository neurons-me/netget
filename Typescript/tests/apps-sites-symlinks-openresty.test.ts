/**
 * apps-sites-symlinks-openresty.test.ts -- nginx's own check when it opens a release file (docs/AppsInTheTree.md,
 * "Containment"): `disable_symlinks on from=<sites>` in the internal /__netget_sites/ location.
 *
 * The decision (appResolve.ts) already refuses symlinks; this test does not rely on it. A stand-in gateway API answers
 * `file` for whatever it is asked, as a decision taken before a folder was swapped would, and nginx must still not
 * follow a symlink anywhere below the sites folder. The sites folder itself sits under the temp dir, which on macOS is
 * itself under a symlink (/var -> /private/var): that part is the operator's and must keep working.
 *
 * Disposable only: a temp data dir, a stand-in API, an OpenResty under a temp dir. Skips without OpenResty.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const { findOpenResty, startDisposableOpenResty } = await import('./helpers/disposableOpenResty.ts');
if (!findOpenResty()) { console.log('apps-sites-symlinks-openresty: skipped (no openresty on this machine)'); process.exit(0); }

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-sites-symlinks-'));
process.env.NETGET_DATA_DIR = dataDir;
process.env.NETGET_MONAD_NAMESPACE = 'localhost';
process.env.MONAD_NETGET_DISABLED = '1';
delete process.env.NETGET_SITES_DIR;

const sites = path.join(dataDir, 'sites');
const outside = path.join(dataDir, 'outside');
const put = (f: string, body: string) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); };
put(path.join(sites, 'ok/r1/index.html'), 'REAL-INDEX');
put(path.join(outside, 'index.html'), 'OUTSIDE');
put(path.join(outside, 'secret.txt'), 'OUTSIDE-SECRET');
fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(sites, 'ok/r1/link.txt'));           // a file symlink
fs.symlinkSync(path.join(sites, 'ok/r1/index.html'), path.join(sites, 'ok/r1/inner.html'));     // stays inside, still a symlink
fs.mkdirSync(path.join(sites, 'swapped'), { recursive: true });
fs.symlinkSync(outside, path.join(sites, 'swapped/r1'));                                         // a release folder swapped for a symlink
fs.symlinkSync(outside, path.join(sites, '@sui.localhost'));                                     // an owner folder that is a symlink
assert.notEqual(fs.realpathSync(os.tmpdir()), path.resolve(os.tmpdir()), 'on this machine the temp dir is under a symlink') ;

// the stand-in API: `file` for every app path it is asked about, the path after /apps/ as the file
const api = http.createServer((req, res) => {
  const u = new URL(String(req.url), 'http://x').searchParams.get('u') || '';
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ kind: 'file', file: u.replace(/^\/apps\//, '').split('?')[0], index: false }));
});
await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
const ng = await startDisposableOpenResty({ backendPort: (api.address() as any).port, luaRoot: path.resolve('src/modules/NetGetX/OpenResty/lua') });

const call = (p: string) => new Promise<{ status: number; text: string }>((resolve, reject) => {
  const q = http.request({ host: '127.0.0.1', port: ng.httpPort, path: p, headers: { Host: 'localhost' } }, (r) => {
    let text = ''; r.on('data', (c) => (text += c)); r.on('end', () => resolve({ status: r.statusCode ?? 0, text }));
  });
  q.on('error', reject); q.end();
});

try {
  const conf = fs.readFileSync(path.join(ng.dir, 'conf.d', 'netget_app.conf'), 'utf8');
  assert.match(conf, new RegExp(`disable_symlinks on from=${fs.realpathSync(sites).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')};`), 'checked from the real sites folder');

  let r = await call('/apps/ok/r1/index.html');
  assert.equal(r.status, 200, 'a real file below a sites folder that is itself under a symlink'); assert.equal(r.text, 'REAL-INDEX');
  for (const p of ['/apps/ok/r1/link.txt', '/apps/ok/r1/inner.html', '/apps/swapped/r1/index.html', '/apps/swapped/r1/secret.txt', '/apps/@sui.localhost/index.html']) {
    r = await call(p);
    assert.notEqual(r.status, 200, `${p}: not followed (got ${r.status})`);
    assert.doesNotMatch(r.text, /OUTSIDE|REAL-INDEX/, p);
  }
  console.log('apps-sites-symlinks-openresty: ok (nginx follows no symlink below sites, even when the decision says file)');
} finally {
  await ng.stop().catch(() => {});
  api.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
