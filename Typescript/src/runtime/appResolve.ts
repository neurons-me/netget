// appResolve.ts -- what the gateway does with a request for an app path (docs/AppsInTheTree.md, implementation step 5).
//
// nginx asks (lib/app_tree.lua -> GET /__netget/app-resolve, with the request's Host and its original URI) before it
// serves anything under `/apps/<name>` or `/sites/<name>`, and does what the answer says:
//
//   file      serve this file of a release, relative to sitesDir (nginx: an `internal` location over sitesDir)
//   redirect  `/apps/<name>` -> `/apps/<name>/`, so the app's relative assets resolve under its own path
//   refused   the owner declared that name but it is not served: a 404 that says why (never another app in its place)
//   fallback     not an app of the tree, said by the tree itself (or a path the tree does not govern): what answered that
//                path before (the root's monad, the registry of processes)
//   unavailable  an app path of this root, but the tree could not be read: no answer is made up and nothing else is
//                asked in its place (503). "I could not decide" is never "not mine".
//
// The tree decides; the disk only says whether the release is here. Reading the tree is the caller's (`read`).
import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import { resolveAppAddress } from './appAddress.js';
import { readAppTree, releaseState, viewAt, type AppTreeView } from './appTree.js';
import type { TreeReader } from './treeKeys.js';

export type AppDecision =
  | { kind: 'file'; file: string; index: boolean }
  | { kind: 'redirect'; location: string }
  | { kind: 'refused'; name: string; owner: string; reason: string }
  | { kind: 'fallback'; why: string }
  | { kind: 'unavailable'; why: string };

/** A file inside `folder` for `rel` (already decoded and checked): the file, a directory's index.html, else the app's
 *  index.html (single-page apps). Never outside the folder. */
export function fileInRelease(folder: string, rel: string): { file: string; index: boolean } | null {
  const base = path.resolve(folder);
  let file = path.resolve(base, `.${rel}`);
  if (file !== base && !file.startsWith(base + path.sep)) return null;
  try {
    if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  } catch { file = path.join(base, 'index.html'); }
  if (!fs.existsSync(file)) file = path.join(base, 'index.html');
  // no symlink anywhere in the release, inside or out: what is served is the file at its own path (nginx enforces the
  // same rule when it opens the file, disable_symlinks, so the two fronts agree)
  try {
    if (fs.realpathSync(file) !== path.join(fs.realpathSync(base), path.relative(base, file))) return null;
  } catch { return null; }
  return { file, index: path.basename(file) === 'index.html' };
}

export async function decideAppRequest(options: {
  host: string;
  uri: string;
  method: string;
  root: string;
  read: TreeReader;
  sites: string;
  /** The root's view, when the caller already has it (a short cache). */
  rootView?: AppTreeView;
}): Promise<AppDecision> {
  const method = String(options.method || '').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return { kind: 'fallback', why: 'method' };
  const address = resolveAppAddress(options.host, options.uri, options.root);
  if (!address.ok) return { kind: 'fallback', why: address.reason };
  const { handle, owner, name, rest } = address.address;
  if (name === null || rest === null) return { kind: 'fallback', why: 'listing' };

  // From here the path is an app path of this root: the tree governs it. A tree that cannot be read is `unavailable`.
  let view: Awaited<ReturnType<typeof viewAt>>;
  try {
    const rootView = options.rootView ?? await readAppTree(options.root, options.read);
    view = await viewAt(options.root, handle, options.read, rootView);
  } catch (error) {
    return { kind: 'unavailable', why: error instanceof Error ? error.message : String(error) };
  }

  const app = view.served.find((a) => a.name === name);
  if (!app) {
    const no = view.notServed.find((n) => n.name === name && n.owner === owner);
    return no ? { kind: 'refused', name, owner, reason: no.reason } : { kind: 'fallback', why: 'not in the tree' };
  }
  if (app.entry !== 'static' && app.entry !== 'dist') return { kind: 'fallback', why: 'process app' };

  const plain = String(options.uri).split(/[?#]/)[0];
  if (rest === '/' && !plain.endsWith('/')) {
    const query = String(options.uri).includes('?') ? String(options.uri).slice(String(options.uri).indexOf('?')) : '';
    return { kind: 'redirect', location: `${plain}/${query}` };
  }
  const release = releaseState(app, options.sites);
  if (release.kind === 'missing') return { kind: 'refused', name, owner, reason: 'RELEASE_NOT_ON_THIS_MACHINE' };
  if (release.kind === 'not-contained') return { kind: 'refused', name, owner, reason: 'RELEASE_NOT_CONTAINED' };
  const hit = fileInRelease(release.folder, rest);
  if (!hit) return { kind: 'refused', name, owner, reason: 'UNSAFE_PATH' };
  return { kind: 'file', file: path.relative(path.resolve(options.sites), hit.file), index: hit.index };
}

// ── the answer on the wire ─────────────────────────────────────────────────────────────────────────────────────────
// nginx answers in lib/app_tree.lua (file: the internal location over sitesDir, with its mime.types); a Node front (the
// dev-env, the tests) answers with appAnswer/serveAppDecision. Both give the same status, the same X-NetGet-App header
// and the same refusal text, so a test can hold one table of cases against either.

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.map': 'application/json', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.wasm': 'application/wasm', '.mp4': 'video/mp4',
  '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.pdf': 'application/pdf',
};
export function contentTypeFor(file: string): string {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/** The text of a 503 when the tree cannot be read, the same words lib/app_tree.lua says. */
export const UNAVAILABLE_TEXT = 'the apps of this namespace are unavailable: the tree could not be read';

/** The refusal text, the same words lib/app_tree.lua says. */
export function refusalText(d: { name: string; owner: string; reason: string }): string {
  return `app ${d.name} of ${d.owner} is not served: ${d.reason}`;
}

export type AppAnswer =
  | { status: 200; headers: Record<string, string>; file: string }
  | { status: 308 | 404 | 503; headers: Record<string, string>; body: string }
  | null;

/** Pure: what to answer for a decision. `null` is "not mine": the caller goes on as it did before. */
export function appAnswer(decision: AppDecision, sites: string): AppAnswer {
  switch (decision.kind) {
    case 'file': {
      const file = path.resolve(sites, decision.file);
      const base = path.resolve(sites);
      if (!file.startsWith(base + path.sep)) return null; // the same check lua does on the answer, kept here too
      return { status: 200, file, headers: { 'content-type': contentTypeFor(file), 'cache-control': 'no-cache', 'x-netget-app': 'file' } };
    }
    case 'redirect':
      if (!decision.location.startsWith('/') || decision.location.startsWith('//')) return null;
      return { status: 308, body: '', headers: { location: decision.location } };
    case 'refused':
      return { status: 404, body: `${refusalText(decision)}\n`, headers: { 'content-type': 'text/plain; charset=utf-8', 'x-netget-app': `refused; ${decision.reason}` } };
    case 'unavailable':
      return { status: 503, body: `${UNAVAILABLE_TEXT}\n`, headers: { 'content-type': 'text/plain; charset=utf-8', 'x-netget-app': 'unavailable', 'retry-after': '2' } };
    default:
      return null;
  }
}

/**
 * A Node front's whole app step: decide, then answer. Returns false when the request is not an app of the tree (the
 * caller proxies it where it went before). A tree that cannot be read is answered here (503), never passed on.
 */
export async function serveAppRequest(req: http.IncomingMessage, res: http.ServerResponse,
  options: { root: string; read: TreeReader; sites: string; rootView?: AppTreeView }): Promise<boolean> {
  const decision = await decideAppRequest({
    host: String(req.headers.host || ''), uri: String(req.url || '/'), method: String(req.method || 'GET'),
    root: options.root, read: options.read, sites: options.sites, rootView: options.rootView,
  });
  const answer = appAnswer(decision, options.sites);
  if (!answer) return false;
  res.writeHead(answer.status, answer.headers);
  if ('file' in answer) {
    if (req.method === 'HEAD') { res.end(); return true; }
    fs.createReadStream(answer.file).on('error', () => res.destroy()).pipe(res);
    return true;
  }
  res.end(req.method === 'HEAD' ? undefined : answer.body);
  return true;
}
