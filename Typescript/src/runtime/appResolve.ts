// appResolve.ts -- what the gateway does with a request for an app path (docs/AppsInTheTree.md, implementation step 5).
//
// nginx asks (lib/app_tree.lua -> GET /__netget/app-resolve, with the request's Host and its original URI) before it
// serves anything under `/apps/<name>` or `/sites/<name>`, and does what the answer says:
//
//   file      serve this file of a release, relative to sitesDir (nginx: an `internal` location over sitesDir)
//   redirect  `/apps/<name>` -> `/apps/<name>/`, so the app's relative assets resolve under its own path
//   refused   the owner declared that name but it is not served: a 404 that says why (never another app in its place)
//   fallback  not an app of the tree: what answered that path before (the root's monad, the registry of processes)
//
// The tree decides; the disk only says whether the release is here. Reading the tree is the caller's (`read`).
import fs from 'node:fs';
import path from 'node:path';
import { resolveAppAddress } from './appAddress.js';
import { readAppTree, readUserApps, releaseFolder, type AppTreeView } from './appTree.js';
import type { TreeReader } from './domainTree.js';

export type AppDecision =
  | { kind: 'file'; file: string; index: boolean }
  | { kind: 'redirect'; location: string }
  | { kind: 'refused'; name: string; owner: string; reason: string }
  | { kind: 'fallback'; why: string };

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
  // a symlink in a release must not lead out of it
  const real = fs.realpathSync(file);
  const realBase = fs.realpathSync(base);
  if (real !== realBase && !real.startsWith(realBase + path.sep)) return null;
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

  const rootView = options.rootView ?? await readAppTree(options.root, options.read);
  const view = handle === null
    ? { served: rootView.served.filter((a) => a.source === 'root'), notServed: rootView.notServed.filter((n) => n.owner === options.root) }
    : await readUserApps(options.root, handle, options.read, rootView);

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
  const folder = releaseFolder(app, options.sites);
  if (!folder) return { kind: 'refused', name, owner, reason: 'RELEASE_NOT_ON_THIS_MACHINE' };
  const hit = fileInRelease(folder, rest);
  if (!hit) return { kind: 'refused', name, owner, reason: 'UNSAFE_PATH' };
  return { kind: 'file', file: path.relative(path.resolve(options.sites), hit.file), index: hit.index };
}
