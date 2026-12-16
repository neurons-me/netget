// appTree.ts -- the apps this gateway serves, read from the namespace tree (docs/AppsInTheTree.md).
//
//   <root>/netget.apps["x"]          the root's own apps (signed by the root's owner)
//   <root>/netget.appHosting["x"]    the root's approval of an app declared under a node:
//                                      { owner: "<node namespace>", configHash: "<sha256 of { entry }>" }
//   <node>/netget.apps["x"]          the node's declaration (signed by the node's owner, or an executor under its grant)
//
// The same shape as domains (domainTree.ts), one level up: a domain says WHERE (a host name), an app says WHAT (a site
// or a service). A domain points at an app with `app:<name>`. What the tree holds is what the owner declares: the
// entry kind and, for files, which release is live. Where a release's files are on disk is this machine's fact
// (sitesDir/<name>/<release>), as certificates are.
//
// An approval binds the entry kind, not the release: the root agrees to serve this node's app; publishing a new release
// is the node's own business. A different entry kind (a static site turned into a server) needs a new approval.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { escapeTreeKey, unescapeTreeKey, type TreeReader } from './treeKeys.js';

export const APP_ENTRIES = ['static', 'dist', 'vite', 'server'] as const;
export type AppEntry = (typeof APP_ENTRIES)[number];
/** Entries served from files of a release; the others are processes that register themselves (netget attach). */
export const FILE_ENTRIES: ReadonlyArray<AppEntry> = ['static', 'dist'];

export const APP_NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const RELEASE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface TreeApp {
  name: string;
  entry: AppEntry;
  title?: string;
  release?: string;
  monad?: string;
  /** A root app that reaches the root's users (docs/AppsInTheTree.md, inheritance). Only `true` is recorded. */
  inherit?: true;
  source: 'root' | 'node';
  owner: string;
}
/** Every reason a name the tree declares is not served. The panel has words for each (treeAppsState.js); a test holds them equal. */
export const TREE_NOT_SERVED_REASONS = ['NOT_DECLARED', 'CONFIG_CHANGED', 'INVALID_RECORD', 'ROOT_DECLARES_IT', 'REMOVED'] as const;
export const USER_NOT_SERVED_REASONS = [...TREE_NOT_SERVED_REASONS, 'NEEDS_ROOT_APPROVAL', 'COVERED_BY_USER'] as const;

export interface TreeAppNotServed {
  name: string;
  owner?: string;
  reason: (typeof TREE_NOT_SERVED_REASONS)[number];
  detail?: string;
}
export interface AppTreeView { served: TreeApp[]; notServed: TreeAppNotServed[] }

export const escapeAppKey = escapeTreeKey;
export const unescapeAppKey = unescapeTreeKey;

/** What an approval binds: the entry kind only (see the header). */
export function appConfigHash(record: { entry?: unknown }): string {
  return crypto.createHash('sha256').update(JSON.stringify({ entry: String(record.entry ?? '').trim().toLowerCase() })).digest('hex');
}

function asBranch(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The record an owner may declare, or why it is not one. */
export function checkAppRecord(name: string, value: unknown):
  { ok: true; entry: AppEntry; title?: string; release?: string; monad?: string; inherit?: true } | { ok: false; detail: string } {
  if (!APP_NAME.test(name)) return { ok: false, detail: 'name: lowercase letters, digits, dot, hyphen, underscore' };
  const r = asBranch(value);
  const entry = String(r.entry ?? '').trim().toLowerCase() as AppEntry;
  if (!(APP_ENTRIES as readonly string[]).includes(entry)) return { ok: false, detail: `entry is one of: ${APP_ENTRIES.join(', ')}` };
  const release = r.release === undefined || r.release === null ? undefined : String(r.release);
  if (release !== undefined && (!RELEASE.test(release) || release.includes('..'))) return { ok: false, detail: 'release: letters, digits, dot, hyphen, underscore' };
  if (FILE_ENTRIES.includes(entry) && !release) return { ok: false, detail: `a ${entry} app names the release that is live` };
  if (r.inherit !== undefined && typeof r.inherit !== 'boolean') return { ok: false, detail: 'inherit is true or false' };
  return {
    ok: true,
    entry,
    ...(typeof r.title === 'string' && r.title.trim() ? { title: r.title.trim().slice(0, 200) } : {}),
    ...(release ? { release } : {}),
    ...(typeof r.monad === 'string' && APP_NAME.test(r.monad) ? { monad: r.monad } : {}),
    ...(r.inherit === true ? { inherit: true as const } : {}),
  };
}

export async function readAppTree(root: string, read: TreeReader): Promise<AppTreeView> {
  const served = new Map<string, TreeApp>();
  const notServed: TreeAppNotServed[] = [];

  for (const [key, value] of Object.entries(asBranch(await read(root, 'netget/apps')))) {
    const name = unescapeAppKey(key);
    if (value === null || value === undefined) { notServed.push({ name, owner: root, reason: 'REMOVED' }); continue; }
    const checked = checkAppRecord(name, value);
    if (checked.ok === false) { notServed.push({ name, owner: root, reason: 'INVALID_RECORD', detail: checked.detail }); continue; }
    served.set(name, { name, source: 'root', owner: root, ...checked });
  }

  const approvals = asBranch(await read(root, 'netget/appHosting'));
  for (const key of Object.keys(approvals).sort()) {
    const name = unescapeAppKey(key);
    if (approvals[key] === null || approvals[key] === undefined) continue;
    const approval = asBranch(approvals[key]);
    const owner = String(approval.owner ?? '').trim().toLowerCase();
    if (served.has(name)) { notServed.push({ name, owner, reason: 'ROOT_DECLARES_IT' }); continue; }
    if (!owner) { notServed.push({ name, reason: 'NOT_DECLARED', detail: 'the approval names no owner' }); continue; }
    const declared = await read(owner, `netget/apps/${escapeAppKey(name)}`);
    if (declared === undefined || declared === null) { notServed.push({ name, owner, reason: 'NOT_DECLARED' }); continue; }
    if (appConfigHash(asBranch(declared)) !== String(approval.configHash ?? '')) { notServed.push({ name, owner, reason: 'CONFIG_CHANGED' }); continue; }
    const checked = checkAppRecord(name, declared);
    if (checked.ok === false) { notServed.push({ name, owner, reason: 'INVALID_RECORD', detail: checked.detail }); continue; }
    served.set(name, { name, source: 'node', owner, ...checked });
  }

  return { served: [...served.values()].sort((a, b) => a.name.localeCompare(b.name)), notServed };
}

// ── what a user of the root sees (docs/AppsInTheTree.md, "Root apps, user apps, inheritance") ───────────────────────
//
//   view(<handle>.<root>/apps) = the user's own apps  +  the root's apps declared `inherit: true`
//   a name present in both: the user's wins (overlay)
//
// * Inheriting is seeing and using, not owning: an inherited app keeps the root as its owner.
// * The root decides what reaches its users: only its OWN apps with `inherit: true` (never a node app it approved for a
//   domain, never one without the flag; an admin app such as `netget` is simply not declared inheritable).
// * A user's file app (static, dist) is served under the user's own origin without the root's approval: it is the
//   user's branch. A user's process app (vite, server) is a process on this machine: it needs the root's approval for
//   that user and that entry kind (`<root>.netget.appHosting[name] = { owner: <handle>.<root>, configHash }`).
// * The user's intent on a name wins even when it fails: a user record that is invalid or awaiting approval covers the
//   inherited app of that name (not served, with its reason), never silently replaced by the root's. A REMOVED record
//   (null) is no record: it covers nothing.

export interface UserApp {
  name: string;
  entry: AppEntry;
  title?: string;
  release?: string;
  monad?: string;
  /** `user`: the user's own; `inherited`: the root's, seen by the user. */
  source: 'user' | 'inherited';
  /** Who owns it: the user for their own, the root for an inherited one. */
  owner: string;
}
export interface UserAppNotServed {
  name: string;
  owner: string;
  reason: (typeof USER_NOT_SERVED_REASONS)[number];
  detail?: string;
}
export interface UserAppView { owner: string; served: UserApp[]; notServed: UserAppNotServed[] }

/**
 * The apps `<handle>.<root>` sees. `rootView` is the root's own view (readAppTree), read once by the caller and
 * shared between users. Pure apart from `read`.
 */
export async function readUserApps(root: string, handle: string, read: TreeReader, rootView: AppTreeView): Promise<UserAppView> {
  const owner = `${handle}.${root}`;
  const served = new Map<string, UserApp>();
  const notServed: UserAppNotServed[] = [];
  const claimed = new Set<string>(); // names the user's intent holds, served or not

  const approvals = asBranch(await read(root, 'netget/appHosting'));
  for (const [key, value] of Object.entries(asBranch(await read(owner, 'netget/apps')))) {
    const name = unescapeAppKey(key);
    if (value === null || value === undefined) { notServed.push({ name, owner, reason: 'REMOVED' }); continue; }
    claimed.add(name);
    const checked = checkAppRecord(name, value);
    if (checked.ok === false) { notServed.push({ name, owner, reason: 'INVALID_RECORD', detail: checked.detail }); continue; }
    if (!FILE_ENTRIES.includes(checked.entry)) {
      const approval = asBranch(approvals[escapeAppKey(name)]);
      const approvedFor = String(approval.owner ?? '').trim().toLowerCase();
      if (approvedFor !== owner) { notServed.push({ name, owner, reason: 'NEEDS_ROOT_APPROVAL', detail: `a ${checked.entry} app is a process on this machine` }); continue; }
      if (String(approval.configHash ?? '') !== appConfigHash(asBranch(value))) { notServed.push({ name, owner, reason: 'CONFIG_CHANGED' }); continue; }
    }
    const { inherit: _ignored, ...record } = checked; // a user's app does not pass anything down
    served.set(name, { name, source: 'user', owner, ...record });
  }

  for (const app of rootView.served) {
    if (app.source !== 'root' || app.inherit !== true) continue;
    if (claimed.has(app.name)) { notServed.push({ name: app.name, owner: app.owner, reason: 'COVERED_BY_USER' }); continue; }
    const { inherit: _i, source: _s, ...rest } = app;
    served.set(app.name, { ...rest, source: 'inherited' });
  }

  return { owner, served: [...served.values()].sort((a, b) => a.name.localeCompare(b.name)), notServed };
}

/** One DNS label, the shape cleaker uses for a namespace label (src/namespace/expression.ts). A user's handle is one. */
const LABEL = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?';
export const DNS_LABEL = new RegExp(`^${LABEL}$`);
export function isDnsLabel(value: string): boolean { return DNS_LABEL.test(String(value ?? '')); }

/**
 * The apps a host sees, from the root's view: the root's own host sees only the root's own apps (never a node app,
 * which answers on its domains), `<handle>.<root>` sees readUserApps. One rule for every caller (appResolve, the panel).
 */
export async function viewAt(root: string, handle: string | null, read: TreeReader, rootView: AppTreeView)
  : Promise<{ served: Array<TreeApp | UserApp>; notServed: Array<TreeAppNotServed | UserAppNotServed> }> {
  if (handle !== null) return readUserApps(root, handle, read, rootView);
  return {
    served: rootView.served.filter((a) => a.source === 'root'),
    notServed: rootView.notServed.filter((n) => n.owner === root),
  };
}

/** Where this machine keeps the releases of file apps: NETGET_SITES_DIR, else <dataDir>/sites. */
export function sitesDir(dataDir: string): string {
  return path.resolve(String(process.env.NETGET_SITES_DIR || '').trim() || path.join(dataDir, 'sites'));
}

/**
 * Where an owner's releases are on this machine (docs/AppsInTheTree.md, implementation status 3):
 *
 *   the root's own apps (and what a user inherits from them)   <sitesDir>/<name>/<release>
 *   anyone else's (a user's own app, a node app the root approved)   <sitesDir>/@<owner>/<name>/<release>
 *
 * The root's layout is the one already on disk and on the VM, unchanged. `@` cannot begin an app name (APP_NAME), so an
 * owner's folder never collides with an app's. One record has one folder, whoever looks at it: a node app read through
 * the root's domains and the same app read as the user's own resolve to the same place.
 */
const OWNER = new RegExp(`^${LABEL}(\\.${LABEL})+$`);
export function ownerSitesDir(owner: string | null, sites: string): string | null {
  const base = path.resolve(sites);
  if (owner === null) return base;
  const o = String(owner).trim().toLowerCase();
  if (!OWNER.test(o) || o.length > 253) return null;
  return path.join(base, `@${o}`);
}

type ReleaseOf = { name: string; entry: AppEntry; release?: string; source: 'root' | 'node' | 'user' | 'inherited'; owner: string };

/**
 * True when `target` is physically where its logical path says, below `sites`: no component between the sites folder
 * and `target` is a symlink (realpath(target) = realpath(sites) + the logical relative path). The sites folder itself is
 * the operator's and is trusted as it is; everything below it is what publishers write, and it is never followed.
 */
export function physicallyBelow(sites: string, target: string): boolean {
  const base = path.resolve(sites);
  const logical = path.resolve(target);
  if (logical !== base && !logical.startsWith(base + path.sep)) return false;
  try {
    return fs.realpathSync(logical) === path.join(fs.realpathSync(base), path.relative(base, logical));
  } catch {
    return false;
  }
}

/**
 * The folder a file app's live release is served from, if this machine has it, with an index.html. A release the tree
 * names but this machine does not have is null, never another release. The folder must physically be the owner's: no
 * symlink anywhere from the sites folder down (`@owner`, the app, the release), so a release cannot point at another
 * owner's files or outside the store.
 */
export function releaseFolder(app: ReleaseOf, sites: string): string | null {
  const state = releaseState(app, sites);
  return state.kind === 'here' ? state.folder : null;
}

/** Where a file app's release stands on this machine: here (a real folder of its owner), missing, or present but not
 *  contained (a symlink somewhere from the sites folder down: refused, never followed). */
export function releaseState(app: ReleaseOf, sites: string):
  { kind: 'here'; folder: string } | { kind: 'missing' } | { kind: 'not-contained' } {
  if (!FILE_ENTRIES.includes(app.entry) || !app.release) return { kind: 'missing' };
  if (!APP_NAME.test(app.name) || !RELEASE.test(app.release) || app.release.includes('..')) return { kind: 'missing' };
  const rootOwned = app.source === 'root' || app.source === 'inherited';
  const base = ownerSitesDir(rootOwned ? null : app.owner, sites);
  if (base === null) return { kind: 'missing' };
  const folder = path.join(base, app.name, app.release);
  if (path.dirname(path.dirname(folder)) !== base) return { kind: 'missing' };
  const index = path.join(folder, 'index.html');
  if (!fs.existsSync(index)) return { kind: 'missing' };
  return physicallyBelow(sites, index) ? { kind: 'here', folder } : { kind: 'not-contained' };
}

/** One user's row in the panel's "Apps by user" view: what the user has of its own, what it inherits, what is not served. */
export interface UserAppsRow {
  handle: string;
  owner: string;
  own: Array<{ name: string; entry: AppEntry; title?: string; release?: string; releaseOnThisMachine: boolean | null; path: string }>;
  /** Root apps this user sees (inherit: true), not covered by an app of its own. */
  inherited: string[];
  notServed: UserAppNotServed[];
}

/** Pure: the row of one user, from readUserApps. `path` is where the app answers under the user's own host. */
export function describeUserApps(handle: string, view: UserAppView, sites: string): UserAppsRow {
  return {
    handle,
    owner: view.owner,
    own: view.served.filter((a) => a.source === 'user').map((a) => ({
      name: a.name, entry: a.entry,
      ...(a.title ? { title: a.title } : {}),
      ...(a.release ? { release: a.release } : {}),
      releaseOnThisMachine: FILE_ENTRIES.includes(a.entry) ? releaseFolder(a, sites) !== null : null,
      path: `/apps/${a.name}/`,
    })),
    inherited: view.served.filter((a) => a.source === 'inherited').map((a) => a.name),
    notServed: view.notServed,
  };
}

/** One row of the panel's Apps view: what the tree declares, plus this machine's facts about it. */
export interface AppRow {
  name: string;
  entry: AppEntry;
  title?: string;
  release?: string;
  owner: string;
  source: 'root' | 'node';
  /** For a file app: whether its live release is on this machine (not served when false). null for a process app. */
  releaseOnThisMachine: boolean | null;
  /** The domains whose target is `app:<name>`. */
  domains: string[];
  /** The release folder, only for a caller that may read the gateway's configuration. */
  folder?: string;
}

/** Pure: the tree's view, where releases are, and the domains this gateway serves. */
export function describeApps(view: AppTreeView, sites: string, domains: ReadonlyArray<{ domain?: string; target?: string }>,
  options: { withFolders?: boolean } = {}): { apps: AppRow[]; notServed: TreeAppNotServed[] } {
  const pointing = (name: string) => domains
    .filter((d) => d?.domain && /^app:(.+)$/i.exec(String(d.target ?? '').trim())?.[1].trim().toLowerCase() === name)
    .map((d) => String(d.domain)).sort();
  const apps = view.served.map((a): AppRow => {
    const folder = releaseFolder(a, sites);
    return {
      name: a.name, entry: a.entry,
      ...(a.title ? { title: a.title } : {}),
      ...(a.release ? { release: a.release } : {}),
      owner: a.owner, source: a.source,
      releaseOnThisMachine: FILE_ENTRIES.includes(a.entry) ? folder !== null : null,
      domains: pointing(a.name),
      ...(options.withFolders && folder ? { folder } : {}),
    };
  });
  return { apps, notServed: view.notServed };
}
