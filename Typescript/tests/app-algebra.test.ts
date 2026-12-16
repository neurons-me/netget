/**
 * app-algebra.test.ts -- the laws of the apps-by-path model (docs/AppsInTheTree.md, "The algebra"), checked on random
 * worlds against an independent model written as set operations (helpers/appAlgebra.ts).
 *
 * Seeded and reproducible: APP_ALGEBRA_SEED (default 20261215) and APP_ALGEBRA_WORLDS (default 400). A failure prints
 * the seed, the world and the request. Each law reports how many times it was checked and how long it took.
 * Disposable only: a temp sites dir; no network.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  rng, randomWorld, randomRequest, worldReader, view, rootView, claims, own, inheritable,
  NAMES, HANDLES, RELEASE_HERE, type World,
} from './helpers/appAlgebra.ts';
import { readAppTree, viewAt, appConfigHash, checkAppRecord } from '../src/runtime/appTree.ts';
import { validRecord, approvalHash, APPROVAL_HASH_VECTORS, randomRecord } from './helpers/appAlgebra.ts';
import { decideAppRequest } from '../src/runtime/appResolve.ts';
import { resolveAppAddress } from '../src/runtime/appAddress.ts';

const SEED = Number(process.env.APP_ALGEBRA_SEED || 20261215);
const WORLDS = Number(process.env.APP_ALGEBRA_WORLDS || 400);
const REQUESTS = 40;
const ROOT = 'localhost';

// ── releases: RELEASE_HERE for every name, for the root and for every user; a symlink in each that leads out ──────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-app-algebra-'));
const sites = path.join(dir, 'sites');
const secret = path.join(dir, 'secret.txt');
fs.writeFileSync(secret, 'SECRET');
for (const owner of [null, ...HANDLES.map((h) => `${h}.${ROOT}`)]) {
  for (const n of NAMES) {
    const f = path.join(sites, ...(owner ? [`@${owner}`] : []), n, RELEASE_HERE);
    fs.mkdirSync(path.join(f, 'deep'), { recursive: true });
    fs.writeFileSync(path.join(f, 'index.html'), `APP:${owner ?? 'root'}:${n}`);
    fs.writeFileSync(path.join(f, 'app.js'), 'js');
    fs.writeFileSync(path.join(f, 'a b.txt'), 'spaced');
    fs.symlinkSync(secret, path.join(f, 'leak.txt'));
  }
}
const realSites = fs.realpathSync(sites);

// ── laws, with counts and time ───────────────────────────────────────────────────────────────────────────────────
const stats = new Map<string, { checks: number; ms: number }>();
let current: { seed: number; world?: World; request?: unknown } = { seed: SEED };
async function law(name: string, fn: () => void | Promise<void>) {
  const t = performance.now();
  try { await fn(); } catch (e) {
    console.error(`\nLAW FAILED: ${name}\nseed ${SEED}\nworld ${JSON.stringify(current.world)}\nrequest ${JSON.stringify(current.request)}`);
    throw e;
  }
  const s = stats.get(name) ?? { checks: 0, ms: 0 };
  s.checks += 1; s.ms += performance.now() - t;
  stats.set(name, s);
}

const served = (v: { served: Array<{ name: string; source: string }> }) =>
  new Map(v.served.map((a) => [a.name, a.source]));
const sortedEq = (a: Map<string, string>, b: Map<string, string>) =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const implView = async (w: World, h: string | null) => viewAt(w.root, h, worldReader(w), await readAppTree(w.root, worldReader(w)));

// ── the model's own rules against the code's, before any composition ─────────────────────────────────────────────
// the approval hash: fixed vectors (computed with shasum), the model's hash and the code's
for (const [entry, digest] of Object.entries(APPROVAL_HASH_VECTORS)) {
  assert.equal(approvalHash({ entry }), digest, `model hash ${entry}`);
  assert.equal(appConfigHash({ entry }), digest, `code hash ${entry}`);
  assert.equal(appConfigHash({ entry: ` ${entry.toUpperCase()} `, release: 'x', title: 't' }), digest, `code hash binds the kind only (${entry})`);
}
// validation: the doc's rules (model) and checkAppRecord (code) agree on every generated record and name
{
  const v = rng(SEED ^ 0x5eed);
  const names = [...NAMES, 'Bad', '-a', 'a'.repeat(63), 'a'.repeat(64), '@x', 'a b', ''];
  for (let i = 0; i < 20000; i++) {
    const name = v.pick(names); const rec = randomRecord(v, true);
    if (rec === null) continue;
    assert.equal(checkAppRecord(name, rec).ok, validRecord(name, rec), `validation differs: ${name} ${JSON.stringify(rec)}`);
  }
}

const r = rng(SEED);
const t0 = performance.now();
let decisions = 0;
const kinds: Record<string, number> = {};
try {
  for (let i = 0; i < WORLDS; i++) {
    const w = randomWorld(r, ROOT);
    current = { seed: SEED, world: w };
    const read = worldReader(w);
    const rv = await readAppTree(ROOT, read);

    // L1  the implementation is the model: V_h for every user (with or without a branch), V_∅ for the root's host
    for (const h of HANDLES) {
      await law('L1 V_h = U_h ∪ I_r|(N∖C_h)  (implementation = model)', async () => {
        const impl = served(await viewAt(ROOT, h, read, rv));
        assert.ok(sortedEq(impl, view(w, h)), `user ${h}: impl ${JSON.stringify([...impl])} model ${JSON.stringify([...view(w, h)])}`);
      });
    }
    await law('L1 V_∅ = valid(T_r)  (the root host sees only the root\'s own)', async () => {
      const impl = await viewAt(ROOT, null, read, rv);
      assert.deepEqual(impl.served.map((a) => a.name).sort(), [...rootView(w)].sort());
      assert.ok(impl.served.every((a) => a.source === 'root'));
    });

    for (const h of HANDLES) {
      const v = await viewAt(ROOT, h, read, rv);
      const C = claims(w.users[h] ?? {});
      // L2  override: a claimed name never comes from the root, even when the claim is invalid or unapproved
      await law('L2 n ∈ C_h ⇒ V_h(n) ≠ inherited  (the user wins)', () => {
        for (const a of v.served) if (C.has(a.name)) assert.equal(a.source, 'user', a.name);
      });
      // L3  the root's app is reported covered exactly on I_r ∩ C_h
      await law('L3 COVERED_BY_USER = dom I_r ∩ C_h', () => {
        const covered = v.notServed.filter((n) => n.reason === 'COVERED_BY_USER').map((n) => n.name).sort();
        assert.deepEqual(covered, [...inheritable(w).keys()].filter((n) => C.has(n)).sort());
      });
      // L4  nothing leaks down: a root app without inherit, or invalid, is never under a user unless the user has its own
      await law('L4 n ∉ dom I_r ∧ n ∉ dom U_h ⇒ n ∉ dom V_h  (no leak)', () => {
        const I = inheritable(w); const U = own(w, h);
        for (const a of v.served) assert.ok(I.has(a.name) || U.has(a.name), a.name);
      });
    }

    // L5  identity: an empty branch and an all-null branch both see exactly I_r
    await law('L5 T_h = ∅ or all null ⇒ V_h = I_r  (null is the identity)', async () => {
      for (const branch of [{}, Object.fromEntries(NAMES.map((n) => [n, null]))]) {
        const w2 = clone(w); w2.users.u1 = branch as any;
        const impl = served(await implView(w2, 'u1'));
        assert.deepEqual([...impl.keys()].sort(), [...inheritable(w2).keys()].sort());
        assert.ok([...impl.values()].every((s) => s === 'inherited'));
      }
    });

    // L6  non-interference: other users' branches never change V_h; no user branch changes V_∅
    await law('L6 V_h independent of T_k (k ≠ h), V_∅ independent of every T_h', async () => {
      const w2 = clone(w);
      for (const k of HANDLES) if (k !== 'u1') w2.users[k] = randomWorld(r, ROOT).users[k] ?? {};
      const before = served(await viewAt(ROOT, 'u1', read, rv));
      const after = served(await implView(w2, 'u1'));
      // a process app approval names one owner, so only the approvals (root's) may matter, never another branch
      assert.ok(sortedEq(before, after));
      const w3 = clone(w); w3.users = {};
      assert.deepEqual(served(await implView(w3, null)), served(await viewAt(ROOT, null, read, rv)));
    });

    // L7  locality: changing one record of h changes V_h at that name at most
    await law('L7 T_h changed at n ⇒ V_h changes only at n  (locality)', async () => {
      const n = r.pick(NAMES);
      const w2 = clone(w); w2.users.u2 = { ...(w2.users.u2 ?? {}), [n]: r.pick([null, { entry: 'static', release: RELEASE_HERE }, { entry: 'server' }]) };
      const a = served(await viewAt(ROOT, 'u2', read, rv)); const b = served(await implView(w2, 'u2'));
      for (const m of new Set([...a.keys(), ...b.keys()])) if (m !== n) assert.equal(a.get(m), b.get(m), m);
    });

    // L8  depth one: a user's `inherit` flag passes nothing (toggling it changes no view)
    await law("L8 a user's inherit flag changes nothing  (no transitive inheritance)", async () => {
      const w2 = clone(w);
      for (const h of Object.keys(w2.users)) for (const [n, v] of Object.entries(w2.users[h])) {
        // only a flag that is a boolean or absent: toggling an invalid one (`1`, `"yes"`) would change validity, not the flag
        if (v && typeof v === 'object' && (v as any).entry && ((v as any).inherit === undefined || typeof (v as any).inherit === 'boolean')) {
          w2.users[h][n] = { ...v, inherit: !(v as any).inherit };
        }
      }
      for (const h of HANDLES) assert.ok(sortedEq(served(await viewAt(ROOT, h, read, rv)), served(await implView(w2, h))));
    });

    // L8b nothing a user serves carries `inherit` (a consumer reading the flag must not see a user pass anything down)
    await law("L8b ∀ a ∈ U_h: a.inherit is absent", async () => {
      for (const h of HANDLES) for (const a of (await viewAt(ROOT, h, read, rv)).served) {
        if (a.source === 'user') assert.equal((a as any).inherit, undefined, a.name);
      }
    });

    // L9  order does not matter: the same records in reverse key order give the same views
    await law('L9 key order does not matter  (determinism)', async () => {
      const rev = (o: Record<string, any>) => Object.fromEntries(Object.entries(o).reverse());
      const w2: World = { root: ROOT, tr: rev(w.tr), ap: rev(w.ap), users: Object.fromEntries(Object.entries(w.users).reverse().map(([h, b]) => [h, rev(b)])) };
      for (const h of [null, ...HANDLES]) {
        const a = await viewAt(ROOT, h, read, rv); const b = await implView(w2, h);
        assert.ok(sortedEq(served(a), served(b)));
        assert.deepEqual(a.notServed.map((x) => `${x.owner}:${x.name}:${x.reason}`).sort(), b.notServed.map((x) => `${x.owner}:${x.name}:${x.reason}`).sort());
      }
    });

    // L10 an approval binds an owner and a configuration: change either and the process app is not served
    await law('L10 process app ∈ U_h ⇔ Ap(n) = (h.r, hash T_h(n))', async () => {
      const w2 = clone(w);
      w2.users.u3 = { ...(w2.users.u3 ?? {}), a: { entry: 'server' } };
      w2.ap.a = { owner: `u3.${ROOT}`, configHash: appConfigHash({ entry: 'server' }) };
      assert.equal(served(await implView(w2, 'u3')).get('a'), 'user', 'approved');
      w2.users.u3.a = { entry: 'vite' };
      const v = await implView(w2, 'u3');
      assert.equal(served(v).has('a'), false); assert.ok(v.notServed.some((n) => n.name === 'a' && n.reason === 'CONFIG_CHANGED'));
      w2.users.u3.a = { entry: 'server' }; w2.ap.a = { owner: `u2.${ROOT}`, configHash: appConfigHash({ entry: 'server' }) };
      const v2 = await implView(w2, 'u3');
      assert.ok(v2.notServed.some((n) => n.name === 'a' && n.reason === 'NEEDS_ROOT_APPROVAL'));
    });

    // ── the decision δ(host, uri, method) ────────────────────────────────────────────────────────────────────────
    for (let j = 0; j < REQUESTS; j++) {
      const q = randomRequest(r, ROOT);
      current = { seed: SEED, world: w, request: q };
      const d = await decideAppRequest({ ...q, root: ROOT, read, sites, rootView: rv });
      decisions++; kinds[d.kind] = (kinds[d.kind] ?? 0) + 1;

      await law('D1 δ is total: exactly one of file | redirect | refused | fallback | unavailable', () => {
        assert.ok(['file', 'redirect', 'refused', 'fallback', 'unavailable'].includes(d.kind));
      });
      await law('D2 δ(h:p) = δ(h), δ(H.) = δ(h)  (the port is transport; case and the trailing dot do not matter)', async () => {
        // stripped here, not with hostWithoutPort: the law must not lean on the code it checks
        if (q.host.startsWith('[')) return; // an IPv6 literal
        const plain = q.host.replace(/:\d*$/, '').toLowerCase().replace(/\.$/, '');
        const d2 = await decideAppRequest({ ...q, host: plain, root: ROOT, read, sites, rootView: rv });
        assert.deepEqual(d2, d);
      });
      await law('D3 m ∉ {GET, HEAD} ⇒ fallback', () => {
        if (!['GET', 'HEAD'].includes(q.method.toUpperCase())) assert.equal(d.kind, 'fallback');
      });
      const addr = resolveAppAddress(q.host, q.uri, ROOT);
      const handle = addr.ok ? addr.address.handle : null;
      const V = addr.ok ? (handle === null ? new Map([...rootView(w)].map((n) => [n, 'root'])) : view(w, handle)) : new Map();
      if (d.kind === 'file') {
        await law('D4 file ⇒ inside the release of V(n), never outside sites  (containment)', () => {
          const real = fs.realpathSync(path.join(sites, d.file));
          assert.ok(real.startsWith(realSites + path.sep)); assert.notEqual(fs.readFileSync(real, 'utf8'), 'SECRET');
          const n = addr.ok ? addr.address.name! : '';
          const source = V.get(n);
          const folder = source === 'user' ? path.join(realSites, `@${handle}.${ROOT}`, n) : path.join(realSites, n);
          assert.ok(real.startsWith(folder + path.sep), `${real} in ${folder}`);
        });
      }
      if (d.kind === 'file' || d.kind === 'redirect') {
        await law('D5 file | redirect ⇒ n ∈ dom V  (only what the view holds is served)', () => {
          assert.ok(addr.ok && V.has(addr.address.name!), JSON.stringify(d));
        });
      }
      if (d.kind === 'redirect') {
        await law('D6 redirect ℓ = path + / + query, and δ(ℓ) answers the same app  (one step to the fixpoint)', async () => {
          const [p, ...qs] = q.uri.split('?');
          assert.equal(d.location, `${p}/${qs.length ? `?${qs.join('?')}` : ''}`, 'ℓ = path + / + query');
          const d2 = await decideAppRequest({ ...q, uri: d.location, root: ROOT, read, sites, rootView: rv });
          assert.ok(d2.kind === 'file' || d2.kind === 'refused', `δ(ℓ) answers the same app (got ${d2.kind})`);
        });
      }
      if (d.kind === 'fallback' && addr.ok && addr.address.name && ['GET', 'HEAD'].includes(q.method.toUpperCase())) {
        await law('D7 fallback (GET, an app path) ⇒ n ∉ dom V or V(n) is a process  (nothing the view serves falls through)', () => {
          const n = addr.address.name!;
          if (!V.has(n)) return;
          const rec: any = V.get(n) === 'user' ? w.users[handle!][n] : w.tr[n];
          assert.ok(['server', 'vite'].includes(String(rec.entry).trim().toLowerCase()), `${n} is a file app in V and fell through`);
        });
      }
      await law('D9 the tree unreadable ⇒ every app path of the root is unavailable, never fallback or a file', async () => {
        const d2 = await decideAppRequest({ ...q, root: ROOT, read: async () => { throw new Error('down'); }, sites });
        const governed = addr.ok && addr.address.name !== null && ['GET', 'HEAD'].includes(q.method.toUpperCase());
        assert.equal(d2.kind, governed ? 'unavailable' : 'fallback');
      });
      if (d.kind === 'refused' && d.reason === 'RELEASE_NOT_ON_THIS_MACHINE') {
        await law('D8 RELEASE_NOT_ON_THIS_MACHINE ⇒ n ∈ dom V and its release is not on disk', () => {
          const n = addr.ok ? addr.address.name! : '';
          assert.ok(V.has(n));
          const rec: any = V.get(n) === 'user' ? w.users[handle!][n] : w.tr[n];
          assert.notEqual(rec.release, RELEASE_HERE);
        });
      }
    }
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

const total = performance.now() - t0;
const rows = [...stats].map(([name, s]) => `  ${String(s.checks).padStart(6)}  ${s.ms.toFixed(1).padStart(8)} ms  ${name}`);
console.log(`app-algebra: ok  seed ${SEED}, ${WORLDS} worlds, ${decisions} decisions (${Object.entries(kinds).map(([k, v]) => `${k} ${v}`).join(', ')}), ${total.toFixed(0)} ms`);
console.log('  checks      time  law');
console.log(rows.join('\n'));
for (const [name, s] of stats) assert.ok(s.checks > 0, `law never exercised: ${name}`);
