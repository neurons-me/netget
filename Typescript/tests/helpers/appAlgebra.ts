/**
 * appAlgebra.ts -- the apps-by-path model as sets and maps (docs/AppsInTheTree.md, "The algebra"), written apart from
 * the implementation so a test can hold one against the other, plus a seeded generator of random worlds.
 *
 *   T_r : N ⇀ Rec ∪ {null}         the root's records          T_h : N ⇀ Rec ∪ {null}   a user's records
 *   Ap  : N ⇀ (owner, hash)        the root's approvals of process apps
 *   C_h = { n | T_h(n) ≠ null }    the names the user claims (valid or not)
 *   U_h = { n ↦ T_h(n) | n ∈ C_h, valid, and file ∨ Ap(n) = (h.r, hash T_h(n)) }
 *   I_r = { n ↦ T_r(n) | valid, inherit = true }
 *   V_h = U_h ∪ I_r|_(N ∖ C_h)     what h sees: its own, then the root's it does not claim
 *   V_∅ = { n ↦ T_r(n) | valid }   what the root's own host sees
 */
// Independent of the implementation's validation and hash on purpose: the rules below are written from the doc
// (docs/AppsInTheTree.md), not imported, so a bug shared by the code and the model cannot hide. Only the key escaping
// (a storage detail of the tree, not a rule of the model) comes from the code.
import { createHash } from 'node:crypto';
import { escapeTreeKey } from '../../src/runtime/treeKeys.ts';

const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const RELEASE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ENTRIES = ['static', 'dist', 'vite', 'server'];
const entryOf = (v: unknown) => String((v as any)?.entry ?? '').trim().toLowerCase();

/** A record an owner may declare (the doc's rules). */
export function validRecord(name: string, v: unknown): boolean {
  if (!NAME.test(name)) return false;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  const entry = entryOf(r);
  if (!ENTRIES.includes(entry)) return false;
  const release = r.release === undefined || r.release === null ? undefined : String(r.release);
  if (release !== undefined && (!RELEASE_ID.test(release) || release.includes('..'))) return false;
  if ((entry === 'static' || entry === 'dist') && !release) return false;
  if (r.inherit !== undefined && typeof r.inherit !== 'boolean') return false;
  return true;
}

/** What an approval binds: sha256 of exactly {"entry":"<kind>"} (the doc's definition). */
export function approvalHash(v: unknown): string {
  return createHash('sha256').update(JSON.stringify({ entry: entryOf(v) })).digest('hex');
}

/** Fixed vectors, computed outside Node (`printf '{"entry":"server"}' | shasum -a 256`). */
export const APPROVAL_HASH_VECTORS: Record<string, string> = {
  server: '7247d6fca2079cfddec3dd9096fac5a7e685fd285135a02a82a8bb97b463bb49',
  vite: 'cfcedabf7690a278099ad62e90269f30ce084465c2052d62e6cca674c4c26450',
  static: 'c7a6361f9e009b9339ae1004947d18bc9dee3440ea6897399dbe8e7d9cb21317',
  dist: 'eb6b9577f1fd705500ca687de063369b84d04e65d1633d7f301bd7e18a9c459e',
};
const appConfigHash = approvalHash;
const escapeAppKey = escapeTreeKey;

export type Rec = Record<string, unknown> | null;
export type World = {
  root: string;
  tr: Record<string, Rec>;
  ap: Record<string, { owner: string; configHash: string } | null>;
  users: Record<string, Record<string, Rec>>;
};

const valid = (n: string, v: Rec) => v !== null && v !== undefined && validRecord(n, v);
const isFile = (v: Rec) => entryOf(v) === 'static' || entryOf(v) === 'dist';

/** C_h */
export function claims(th: Record<string, Rec>): Set<string> {
  return new Set(Object.keys(th).filter((n) => th[n] !== null && th[n] !== undefined));
}
/** I_r */
export function inheritable(w: World): Map<string, Rec> {
  return new Map(Object.entries(w.tr).filter(([n, v]) => valid(n, v) && (v as any).inherit === true));
}
/** U_h */
export function own(w: World, h: string): Map<string, Rec> {
  const th = w.users[h] ?? {};
  const owner = `${h}.${w.root}`;
  return new Map([...claims(th)].filter((n) => {
    const v = th[n];
    if (!valid(n, v)) return false;
    if (isFile(v)) return true;
    const a = w.ap[n];
    return !!a && String(a.owner ?? '').trim().toLowerCase() === owner && a.configHash === appConfigHash(v as any);
  }).map((n) => [n, th[n]]));
}
/** V_h as name -> 'user' | 'inherited' */
export function view(w: World, h: string): Map<string, 'user' | 'inherited'> {
  const C = claims(w.users[h] ?? {});
  const V = new Map<string, 'user' | 'inherited'>();
  for (const n of own(w, h).keys()) V.set(n, 'user');
  for (const n of inheritable(w).keys()) if (!C.has(n)) V.set(n, 'inherited');
  return V;
}
/** V_∅ */
export function rootView(w: World): Set<string> {
  return new Set(Object.keys(w.tr).filter((n) => valid(n, w.tr[n])));
}

/** A tree reader over a world (the TreeReader shape). Keys are stored escaped (`x.y` -> `x__DOT__y`), as the monad's
 *  tree stores them: a dot in a key would otherwise be a path separator. */
export function worldReader(w: World) {
  const esc = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [escapeAppKey(k), v]));
  const ns: Record<string, any> = { [w.root]: { netget: { apps: esc(w.tr), appHosting: esc(w.ap) } } };
  for (const [h, th] of Object.entries(w.users)) ns[`${h}.${w.root}`] = { netget: { apps: esc(th) } };
  return async (namespace: string, p: string) => {
    let node: any = ns[namespace];
    for (const seg of String(p).split('/').filter(Boolean)) node = node?.[seg];
    return node;
  };
}

// ── a seeded generator ─────────────────────────────────────────────────────────────────────────────────────────────
export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)];
  const chance = (p: number) => next() < p;
  return { next, int, pick, chance };
}
export type Rng = ReturnType<typeof rng>;

export const NAMES = ['a', 'b', 'fulltrailer', 'wiki', 'x.y'] as const;
export const HANDLES = ['u1', 'u2', 'u3'] as const;
export const RELEASE_HERE = 'ok';     // on disk for every owner and name
export const RELEASE_GONE = 'gone';   // never on disk

export function randomRecord(r: Rng, inheritAllowed: boolean): Rec {
  if (r.chance(0.25)) return r.pick<Rec>([
    { entry: ' Static ', release: RELEASE_HERE, inherit: true },       // case and spaces: valid
    { entry: 'SERVER' },                                               // a process app, upper case
    { entry: 'static', release: '..' },                                // invalid release
    { entry: 'static', release: 'a..b' },                              // invalid release: `..` inside an otherwise valid id
    { entry: 'static', release: '.hidden' },                           // invalid release
    { entry: 'static', release: 'a'.repeat(129) },                     // invalid release: too long
    { entry: 'dist', release: RELEASE_HERE, inherit: false },          // valid, not inherited
    { entry: 'static', release: RELEASE_HERE, inherit: 1 } as any,     // invalid inherit
    { entry: 'static', release: 42 } as any,                           // a number as release: '42', valid, not on disk
    [] as any,                                                         // not a record
    'static' as any,                                                   // not a record
    { entry: 'static', release: RELEASE_HERE, title: 'T', monad: 'm' },  // extra fields: valid
  ]);
  switch (r.int(9)) {
    case 0: return null;                                                     // removed
    case 1: return { entry: 'static' };                                      // invalid: no release
    case 2: return { entry: 'nope', release: RELEASE_HERE };                 // invalid: entry
    case 3: return { entry: r.pick(['server', 'vite']) };                    // process app
    case 4: return { entry: 'static', release: RELEASE_GONE, ...(inheritAllowed && r.chance(0.5) ? { inherit: true } : {}) };
    case 5: return { entry: 'static', release: RELEASE_HERE, inherit: 'yes' }; // invalid: inherit not a boolean
    default: return { entry: r.pick(['static', 'dist']), release: RELEASE_HERE, ...(r.chance(0.6) ? { inherit: true } : {}) };
  }
}

export function randomWorld(r: Rng, root = 'localhost'): World {
  const sub = <T>(xs: readonly T[]) => xs.filter(() => r.chance(0.6));
  const tr: Record<string, Rec> = {};
  for (const n of sub(NAMES)) tr[n] = randomRecord(r, true);
  const users: World['users'] = {};
  for (const h of HANDLES) {
    if (r.chance(0.15)) continue; // a user with no branch at all
    users[h] = {};
    for (const n of sub(NAMES)) users[h][n] = randomRecord(r, true); // a user's `inherit` must pass nothing
  }
  const ap: World['ap'] = {};
  for (const n of sub(NAMES)) {
    if (r.chance(0.2)) { ap[n] = null; continue; }
    const h = r.pick(HANDLES);
    const declared = users[h]?.[n] as any;
    const hash = r.chance(0.7) && declared ? appConfigHash(declared) : appConfigHash({ entry: r.pick(['server', 'vite']) });
    ap[n] = { owner: `${h}.${root}`, configHash: hash };
  }
  return { root, tr, ap, users };
}

const HOSTS = (root: string) => [
  root, `${root}:8099`, `${root.toUpperCase()}.`, '127.0.0.1', '[::1]:80', `a.b.${root}`, 'other.test', '',
  ...HANDLES.map((h) => `${h}.${root}`), ...HANDLES.map((h) => `${h}.${root}:7400`), `${HANDLES[0].toUpperCase()}.${root.toUpperCase()}`,
];
const TAILS = ['', '/', '/app.js', '/deep/route', '/leak.txt', '/../x', '/%2e%2e/x', '/..%2fx', '/%5cx', '//x', '/a%00b', '?q=1', '/?q=1', '/a%20b.txt'];

export function randomRequest(r: Rng, root: string): { host: string; uri: string; method: string } {
  const host = r.pick(HOSTS(root));
  const name = r.chance(0.9) ? r.pick(NAMES) : r.pick(['nothing', 'Bad', '@x', '-a']);
  const kind = r.chance(0.85) ? 'apps' : 'sites';
  const uri = r.chance(0.05) ? r.pick(['/apps', '/', '/sites', '/other/x']) : `/${kind}/${name}${r.pick(TAILS)}`;
  const method = r.chance(0.85) ? r.pick(['GET', 'HEAD']) : r.pick(['POST', 'PUT', 'DELETE', 'get']);
  return { host, uri, method };
}
