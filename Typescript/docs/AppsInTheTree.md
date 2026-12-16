# Apps in the tree — `netget.app(neurons.me)`

Status: 2026-12-13. Step 1 (declare, read, route a file app by release) is built in `src/runtime/appTree.ts` and
`domainMap.ts`, tested in `tests/app-tree.test.ts`. Steps 2–3 are not. Same pattern as
[DomainsInTheTree.md](DomainsInTheTree.md), one level up: a domain says **where** (a host name), an app says **what**
(a site or a service). A domain points at an app with `app:<name>`.

## The model

```
<root>.netget.apps["neurons.me"]      = { entry: "static", title, release: "r20261213-1" }   the root's own app
<node>.netget.apps["polls"]           = { entry: "dist", release: "v7" }                      a node declares its app
<root>.netget.appHosting["polls"]     = { owner: "<node>", configHash }                       the root agrees to serve it
<root>.netget.domains["neurons.me"]   = { type: "server", target: "app:neurons.me" }          where it is reached
```

| | In the tree (the owner declares, signed) | On the machine (a fact of this machine) |
|---|---|---|
| file app (`static`, `dist`) | entry, title, **which release is live** | the release's files: `<sitesDir>/<name>/<release>/index.html` |
| process app (`vite`, `server`) | entry, title, monad | the process, its port, alive or not (`netget attach`, the registry) |
| domain | type, target `app:<name>` | certificate, ACME email, generated nginx |

`sitesDir` = `NETGET_SITES_DIR`, else `<NETGET_DATA_DIR>/sites` (on the VM: `/mnt/neuroverse/sites`).

- **Who writes.** The owner of the node, with its own signature or an executor under its grant (monad
  `claim/writeGrants.ts`): an agent can publish a release without holding the owner's key, and the write evidence
  says who published what.
- **What an approval binds.** The entry kind only. The root agrees to serve this node's app; a new release is the
  node's business. Turning a static site into a server needs a new approval (`CONFIG_CHANGED`).
- **Publishing is one write.** `release` changes, the next routing table serves that folder. Rolling back is writing
  the previous release. `current` stops being a symlink someone moves by hand.
- **A release this machine lacks is not served** — never "the folder that happens to be there".
- **Precedence**: the root's own app of a name wins over an approval for that name (`ROOT_DECLARES_IT`).

## Local → public

The same records, two roots. Locally (`dev-env`, root `localhost`) every app you declare is listed and served. To
publish, the same declaration is written again in the public root (`cleaker.me`, `netget.site`) by your identity
there: a signed write is bound to its namespace and chain head, so it is re-signed, never copied. Files travel
separately (the build goes to `<sitesDir>/<name>/<release>` on the VM); the write is the activation.

## Steps

1. **Declare, read, route** (done): `readAppTree` (root apps + approved node apps, with reasons for what is not
   served), `releaseFolder`, and `generateDomainMap` projecting `app:<name>` of a file app as a static route to its
   live release. A failed app read never drops the map.
2. **List and serve locally**: the panel and `dev-env` list the tree's apps; `dev-env` serves them by path
   (`<root>/apps/<name>/`, `<user>.<root>/apps/<name>/`; see "Implementation status" below). `<name>.localhost` is a
   user, not an app (2026-12-15).
3. **`netget promote <app> --to <root>`**: shows the record, uploads the release, re-signs it in the other root.
   Tried against a second disposable monad first.
4. **The VM** (with DomainsInTheTree step 7, separate yes): the VM's routing reads apps from the tree.

## Not decided

- Whether the monad should refuse `netget.appHosting` outside the root (as it does `netget.hosting`). Today the
  reader only reads approvals from the root, so one written elsewhere is ignored.
- Process apps: whether the tree's `monad` field should bind which registered process may answer `app:<name>`.

## Root apps, user apps, inheritance (design 2026-12-15; built in steps 1-6 below, not installed in the machine's nginx)

Agreed in conversation with the owner; recorded to be reviewed, not a contract yet.

### Grammar: a user is a branch, an app is a path

`<handle>.<root>` is a user inside a namespace, never an app and never another root.

| Address | What it is |
| --- | --- |
| `localhost` | the machine's own namespace: the host seen as a root |
| `sui.localhost` | the user `sui`, a branch of `localhost` (same shape as `jabellae.cleaker.me`) |
| `localhost/apps/<name>`, `localhost/sites/<name>` | the root's apps and sites (the host owner's) |
| `sui.localhost/apps/<name>` | `sui`'s own apps |
| `sui.localhost/` | `sui`'s own page or static site |
| `127.0.0.1` | the machine itself (netget panel): which roots it serves, their users, by which door |

Consequences:

* A new app does not need a new root, a domain or a `.local` name. It is a branch. A domain (`delpais.mx`) is only an
  extra public door to the same `<user>.localhost/apps/<name>`.
* `fulltrailer.localhost` reads as a USER named `fulltrailer`. Publishing an app that way is a grammar error.
* Agent rigs (`grok-rig.localhost`) are users of `localhost`, not separate roots.
* A real second namespace needs another root name that resolves to this machine (DNS, mDNS `.local`, `/etc/hosts`);
  any `x.localhost` is always a branch of `localhost`.
* "Who made what" is the signer of each claim. Counting per agent works only if each agent signs with its own key.
* Isolation per user is of data (each branch its own tree, permissions, owner), not of processes: all users of a root
  share the root's monad.

### Port is transport, the path is the app (NRP v0.3.0 rule 1)

`sui.localhost:8099/apps/fulltrailer` is the same app as `sui.localhost/apps/fulltrailer`, reached by another door.
`sui.localhost:8099` must never MEAN an app ("8099 = fulltrailer"): that makes the port a coordinate (two ports, two
apps; the process moves, the address breaks). The port an app's own server listens on is an internal fact the gateway
knows, declared in the tree as a door connection (path prefix -> the app's server), see
[DoorConnections.md](DoorConnections.md).

### Inheritance: what a user sees in `/apps`

```
view(sui.localhost/apps) = sui.localhost/apps  +  localhost/apps     (union)
on a name present in both: sui's branch wins                         (overlay: sui.localhost @ localhost)
```

1. **Inheriting is seeing and using, not owning.** A root app seen under `sui.localhost/apps/<name>` stays the root
   owner's. `sui` cannot change or delete it, only cover it with its own of the same name.
2. **Data written through an inherited app lives in the user's branch.** The app is shared; each user's data is not.
3. **The root decides what is inherited.** Some root apps do not reach users (e.g. `localhost/apps/netget`, admin).
   Declared in the tree, not by convention.

This is one level only. `NamedSpaces.md` already states that a nested name (`a.b.localhost`) is not an heir of
`b.localhost` until a delegation is declared and signed; nothing here changes that.

### Control works like git

| git | tree |
| --- | --- |
| upstream repo | the root's app (`localhost/apps/<name>`) |
| fork | `sui.localhost/apps/<name>`: the same app plus `sui`'s changes on top (overlay) |
| clone without changes | inheriting: using the root's app without copying it |
| commit / author | a signed write in the user's branch / the key that signed it |
| pull | bring into the fork what is new in the root |
| push | propose changes to the root; its owner accepts or not (a pull request) |
| log | the tree's history of signed operations |

`@` keeps its meaning (position: where you stand). Push, pull and fork are explicit operations, never implied by `@`.

Not defined yet, needed for this to really work like git:

* **The fork's base.** A fork must record which version of the root it came from; without it a pull cannot tell what
  is new.
* **Conflicts.** When the fork and the root changed the same thing, a pull needs a rule: "the fork wins" (what the
  overlay does today) or an explicit merge.

### Policies as .me expressions ("contracts")

The merge, push and inheritance rules need not live in code: they can be .me expressions stored in the tree next to
the app, so each root or fork declares its own, and the policy itself can be forked and versioned. Shapes (not .me
syntax):

* on `localhost/apps/<name>`: accept a push if signed by the owner or by a holder of `apps.<name>.write`;
* on `sui.localhost/apps/<name>`: on a pull conflict, my branch wins (or the root wins);
* inheritance: this app reaches every user, or only those with a given grant.

Limits, checked against `.me` (`me/Typescript/src/evaluator.ts`, 2026-12-15):

1. **An expression reads tree values only.** Tokens resolve through `readPath`; compilation depends on the text only
   ("never on values, scope, caller or identity"). An expression cannot see who is signing. To decide a push, the host
   writes the request into the tree first (the signer **as verified by the host from the signature**, never as stated
   by the requester; the target; the base version), and the policy evaluates over that record.
2. **Who runs it.** The host that keeps the branch (its monad). There is no consensus between nodes: "smart" means
   declarative and checkable, not unstoppable.
3. **A policy grants nothing by being declared.** It decides inside what its owner may already do (same principle as
   "render never acts, declarations grant nothing").

### Implementation status

1. **Address grammar** (done, `src/runtime/appAddress.ts`, `tests/app-address.test.ts`): `resolveAppAddress(host, path,
   root)`; port dropped, IP literal = `MACHINE_ADDRESS`, nested names and unsafe paths refused with a reason.
2. **What a user sees** (done, `readUserApps` in `src/runtime/appTree.ts`, `tests/user-apps.test.ts`). Storage: the
   user's own branch, `<handle>.<root>/netget.apps` (in the monad: `users.<handle>.netget.apps`), same record as a
   node app. Rules as built:
   * inheritance is opt-in per root app: `inherit: true` on the root's OWN record (a boolean; anything else is an
     invalid record). Node apps the root approved for a domain are never passed down; a user's flag passes nothing.
   * a user's file app (`static`, `dist`) is served without the root's approval; a process app (`vite`, `server`)
     needs `<root>.netget.appHosting[name] = { owner: <handle>.<root>, configHash }` (`NEEDS_ROOT_APPROVAL`,
     `CONFIG_CHANGED`). That approval is the same record `readAppTree` reads, so an approved user process app is
     also a node app the root's domains may point at. One approval per name per root (the key is the app name).
   * on a name in both, the user's wins, even when the user's record is invalid or awaiting approval (the root's app
     is reported `COVERED_BY_USER`, never served in its place). A removed record (`null`) covers nothing.
3. **Releases on disk per owner** (done, `ownerSitesDir` / `releaseFolder` in `src/runtime/appTree.ts`, tested in
   `tests/user-apps.test.ts`). The root's own apps, and what a user inherits from them, stay at
   `<sitesDir>/<name>/<release>` (the layout already on disk and on the VM, unchanged). Anyone else's (a user's own app,
   a node app the root approved) is at `<sitesDir>/@<owner>/<name>/<release>`, `<owner>` = `<handle>.<root>`. `@` cannot
   begin an app name, so the two never collide; one record has one folder whoever reads it. Before this, a node app's
   release was looked up at the root's level; no machine had one there (checked: dev-env `localhost` and `rig.localhost`
   only hold the root's `neurons.me`; the VM not checked).
4. **Serving by path in dev-env** (done in `all.this/dev-env`, verified on a disposable rig, 2026-12-15): the front
   answers `<root>/apps/<name>/` (the root's own) and `<handle>.<root>/apps/<name>/` (`readUserApps`), redirects
   `/apps/<name>` to `/apps/<name>/`, serves a file or the app's `index.html`; an owner's name that is not served is a 404
   with its reason; `/apps` alone, unknown names, nested names, IP literals and unsafe paths go where they went before.
   `<name>.<root>` no longer serves an app. `dev-env app publish ... [--as <agent>] [--inherit]`, `apps [--as <agent>]`.
   Since the refactor (below) the dev-env front no longer decides by itself: it runs netget's `serveAppRequest`, the
   same decision nginx asks for. Three things changed with it, all toward what nginx does: a process app and a POST now
   go where they went before (the dev-env used to answer 404 / serve the file), and a symlink that leads out of a
   release is refused (the dev-env used to follow it).
5. **Serving by path in nginx** (built, tested through a disposable OpenResty in `tests/apps-by-path-openresty.test.ts`;
   not installed in the machine's nginx). The `*.localhost` block and the admin block set `$netget_app_tree`; their
   handlers (`surface_proxy.lua`, `monad_proxy.lua`) first call `lua/lib/app_tree.lua`, which asks the gateway's API
   through an internal subrequest (`/__netget_app_resolve` -> `GET /__netget/app-resolve`, `src/runtime/appResolve.ts`)
   and serves the release's file from an internal location over sitesDir (`/__netget_sites/`, `Cache-Control: no-cache`),
   redirects `/apps/<name>` to `/apps/<name>/`, or answers 404 with the reason. Anything else (not an app of the tree,
   not GET/HEAD, the API down or unreadable tree) returns to the handler, which goes on exactly as before: the root's
   monad under `*.localhost`, the registry of processes under `/apps/<name>` of the admin block (so `127.0.0.1/apps/x`
   keeps its old meaning). `/sites/<name>` on the admin block had no meaning: a site the tree does not serve is a 404.
   A symlink inside a release that leads out of it is refused. Limits: a registered process app in `dist` frontend mode
   gets an exact `^~ /apps/<name>/` block that nginx prefers, so it shadows a tree app of the same name on the admin
   block; in dev frontend mode the vite asset regex takes `/apps/<name>/*.js` on the admin block. Public domains (VM) do
   not turn it on.
6. **The panel's view** (built; endpoint tested in `tests/apps-users-route.test.ts`; the view checked in a browser with a
   stand-in backend, not on the real gateway). `GET /apps-users` (public, like `/apps-tree`): the users the root's monad
   lists to the root's own address (`readUsersFromMonad`, GET / with the root's Host), and for each one its own apps
   (`describeUserApps`: entry, release, whether the release is on this machine, the path it answers at), the root's apps
   it inherits, and what is not served and why. Users with nothing of their own are counted, not listed. The Dashboard
   shows it under "Apps in the tree" as "Apps by user" (`UserApps.jsx`), each live app linking to
   `<handle>.<root>/apps/<name>/` on the page's own scheme and port. Who wrote an app is its branch's owner: a write in
   `<handle>.<root>` is signed by that user's key or an executor under its grant (monad write rules); per-write
   attribution (`dev-env log`) is not shown here. On a two-label root (`rig.localhost`) the monad's directory lists
   the root as a user of `localhost` (known resolver limit), so the list is only meaningful with a one-label root.

### The algebra

The model as sets and maps. It is written apart from the code in `tests/helpers/appAlgebra.ts`, and
`tests/app-algebra.test.ts` holds the implementation to it on random worlds.

**Objects.** `N` app names, `H` handles (one DNS label), `r` the root.

- `Rec` is the records: an entry kind (`static`, `dist` = file; `vite`, `server` = process), a release, and an `inherit`
  flag.
- `T_r, T_h : N ⇀ Rec ∪ {null}` are the root's records and user `h`'s records (`<h>.<r>/netget.apps`).
- `Ap : N ⇀ (owner, hash)` is the root's approvals of process apps (`<r>/netget.appHosting`).

**Derived sets.**

    C_h = { n | T_h(n) ≠ null }                                   what h claims, valid or not
    U_h = { n ↦ T_h(n) | n ∈ C_h, valid, (file ∨ Ap(n) = (h.r, hash T_h(n))) }   what h serves of its own
    I_r = { n ↦ T_r(n) | valid, inherit = true }                  what the root passes down

**Views.** What each host sees:

    V_h = U_h  ∪  I_r |_(N ∖ C_h)          a user: its own, then the root's it does not claim
    V_∅ = { n ↦ T_r(n) | valid }           the root's own host

`V_h` is a prioritized union, `U_h ▷ I_r`, with one difference: what it shadows is the user's *claims* `C_h`, not only
what the user serves (`dom U_h`). An invalid or unapproved record of `h` still hides the root's app, and the request
is refused with the reason (`COVERED_BY_USER` on the root's side). `null` is no claim, so it covers nothing.

**Address.**

    α(host, path) = (h | ∅, n, rest)  or  ⊥reason

`α` strips the port, lowercases, and drops a trailing dot. It refuses IP literals, nested names, other roots and unsafe
paths.

The port rule (D2 below) is a rule of this resolver: on one installation, `localhost:80/apps/x` and `localhost:8099/apps/x`
are decided the same way. It says nothing about two servers on two ports having the same tree or the same authority;
that is a separate question, settled in NRP (a port is transport, a surface is not proof of authority).

**Decision.** `δ(host, path, m) ∈ { file f, redirect ℓ, refused ρ, fallback, unavailable }`:

    m ∉ {GET, HEAD} or α = ⊥                         -> fallback     (not a path this tree governs: decided by the grammar, no read)
    the tree cannot be read                          -> unavailable  (503: "could not decide" is never "not mine")
    n ∉ dom V ∪ C                                    -> fallback     (the tree says: not one of its apps)
    n ∈ C ∖ dom U (user) / declared, not valid (root) -> refused ρ
    V(n) is a process                                -> fallback
    no trailing slash                                -> redirect path + "/" + query
    release not here                                 -> refused RELEASE_NOT_ON_THIS_MACHINE
    release here but not a real folder of its owner  -> refused RELEASE_NOT_CONTAINED
    otherwise                                        -> file φ(release(V(n)), rest)  (φ: file, dir index, SPA index)

**Doors and the tree on the admin block.** On `localhost` / `127.0.0.1`, `/apps/<name>` is also how a monad is
reached: its door. Who owns a name there is decided by the installation's own records, never by whether the gateway's
API is up:

| On the admin block | Result |
|---|---|
| the name is reserved by a door of this installation | that door answers, whatever the API's state |
| no reservation | the tree decides (the table above) |
| the tree must decide and cannot be read | `503 unavailable` |
| the reservations cannot be read (a catalog that exists but does not parse) | `503 reservations-unknown`: never "the name is free" |
| a tree app whose name a door reserves | `GET /apps-tree` marks it `adminDoorConflict`; the panel shows it as a conflict, not as live |

The reservations (`src/runtime/appDoors.ts`, read again by `lib/app_tree.lua` on each request):
- **The gateway's own monad** (`NETGET_MONAD_NAME`, default `netget`). It is written into the generated configuration,
  so it needs no file.
- **The entries of the monad catalog** (`runtime/monad-catalog.json`). It is written only with the signed capability
  `gateway:control:apps-catalog-upsert`.

A live announcement in the registry (`apps.json`, any local process's heartbeat) reserves nothing: being registered is
not being authorized. A name nobody reserves goes to the tree first; only when the tree says it is not one of its apps
does the registry answer it.

The rule is applied before any mode (`dist`, dev) and only on the admin block. `<handle>.<root>/apps/<name>` is always
the tree's, even for the gateway's own name. `/sites/<name>` has no doors.

`apps-doors-openresty.test.ts` checks every row with the API up and down, after an nginx restart, and with the catalog
unreadable. Three bugs planted in a copy are each caught: the door check removed, unknown reservations treated as free,
an announcement reserving.

**Containment.** Below the sites folder nothing is ever a symlink that is followed:

- not an owner's folder;
- not an app's;
- not a release;
- not a file inside a release, even one that points back inside it.

The decision checks it with `physicallyBelow` and `fileInRelease`, where `realpath` must equal the logical path. nginx
checks it again when it opens the file (`disable_symlinks on from=<real sites folder>` on the internal location). So a
folder swapped after the decision is not followed either. `apps-sites-symlinks-openresty.test.ts` proves nginx's
check on its own: there the API answers `file` for everything, and without the directive nginx did serve a file from
outside.

The sites folder itself is the operator's and is trusted as it is: on macOS it sits under `/var -> /private/var`.

`dev-env app publish` writes each release whole and read-only:
- staging, then one rename;
- files `0444`, folders `0555`;
- the id names its content, so a release already on disk with different content is an error;
- a source with a symlink is refused.

Read-only is not immutable. The owner of the files and the system's administrator can still change them, and so can
any process running as either. What it buys: nothing writes into a published release by accident, and a release is
complete when it appears (one rename).

The Node front (dev-env) has no `openat`-style open: between its check and its read, only read-only publishing protects
it. It is a development front, not the gateway.

**Laws.** Each one is checked on 400 random worlds and 16 000 random requests in `npm test`, from a fixed seed.

| Law | Statement |
|---|---|
| L1 | the implementation is the model: `V_h = U_h ∪ I_r|(N∖C_h)` and `V_∅ = valid(T_r)` |
| L2 | `n ∈ C_h ⇒ V_h(n)` is not inherited (the user wins) |
| L3 | `COVERED_BY_USER = dom I_r ∩ C_h` |
| L4 | `V_h ⊆ U_h ∪ I_r` (nothing leaks down) |
| L5 | `T_h = ∅` or all `null` `⇒ V_h = I_r` (`null` is the identity) |
| L6 | `V_h` does not depend on `T_k` for `k ≠ h`, and `V_∅` does not depend on any `T_h` (non-interference) |
| L7 | changing `T_h` at `n` changes `V_h` at `n` only (locality) |
| L8 | a user's `inherit` changes nothing (depth one, no transitive inheritance); L8b: no app a user serves carries it |
| L9 | key order does not matter (determinism) |
| L10 | a process app `∈ U_h ⇔ Ap(n) = (h.r, hash T_h(n))` (an approval binds an owner and a configuration) |
| D1 | `δ` is total: exactly one of the five answers |
| D2 | `δ(h:p) = δ(h)`, `δ(H.) = δ(h)` (the port is transport; case and the trailing dot do not matter) |
| D3 | `m ∉ {GET, HEAD} ⇒ fallback` |
| D4 | `file ⇒` inside the release of `V(n)`, never outside sites (containment, symlinks included) |
| D5 | `file ∨ redirect ⇒ n ∈ dom V` |
| D6 | `redirect ℓ ⇒ ℓ = path + "/" + query`, and `δ(ℓ)` answers the same app (one step to the fixpoint) |
| D7 | `fallback` on a GET of an app path `⇒ n ∉ dom V` or `V(n)` is a process |
| D8 | `RELEASE_NOT_ON_THIS_MACHINE ⇒ n ∈ dom V` and its release is not on disk |
| D9 | the tree unreadable `⇒` every app path of the root is `unavailable`, never `fallback` or a file |

The model's validation of a record and its approval hash are written from this doc, not imported from the code. The
test first holds them equal on 20 000 generated records, and the hash on fixed vectors computed outside Node (`shasum`).
So a bug shared by the code and the model's rules does not hide.

**Are the laws worth anything?** `npm run test:apps:mutations` plants 16 real bugs, one at a time. It runs
`app-algebra` and `app-resolve` on a copy of the sources in a temp dir, so the checkout is never edited.

The baseline must pass first. Each result is classified:

| Class | Meaning | Counts as caught? |
|---|---|---|
| `LAW` | a named law failed | yes |
| `ASSERTION` | another assertion of the tests failed | yes |
| `COMPILE` | the mutant does not load | no |
| `ENV` | a crash or a timeout | no |
| `MISSED` | the tests pass with the bug in place | no |

An anchor that is not found is `INVALID`, never a detection.

The 16 bugs:

- an invalid claim that no longer covers;
- inheriting without the flag;
- a user's flag passed down;
- an approval with no owner check;
- an approval with no hash check;
- node apps on the root host;
- symlinks followed;
- POST served as a file;
- the port kept;
- a `//` redirect;
- a release id with `..`;
- a non-boolean `inherit`;
- a hash that binds the release;
- an unreadable tree as `fallback`;
- a symlinked release folder;
- an inner symlink.

All 16 are caught. How the laws got there:

- **First run:** 7 of 10 caught. Three laws were too weak: D2 stripped the port with the very function it checked, D6
  only said "not a redirect", and L8 could not see a flag that does nothing.
- **After the runner learned to classify:** it found a stale anchor (now `INVALID`, before it would have counted as
  caught).
- **One generator gap:** no release like `a..b` was ever generated.

Catching 16 planted bugs shows the tests can see those bugs. It does not show there are no others.

**Measurements** (`npm run test:apps:bench`; Apple M2, node 24, 2026-12-16):

- **Laws.** Five seeds of 2000 worlds each (80 000 decisions per seed) pass, about 2 s per seed.
- **The decision in memory:**
  - `δ` on a file takes about 50–60 µs (p50). That is mostly the filesystem checks: `realpath`, `index.html`.
  - A refusal takes about 3 µs; a bad address about 0.3 µs.
- **The view.** `V_h` is linear in the number of apps: about 6 µs at 10, 0.67 ms at 1 000, 8.7 ms at 10 000 (p50).
- **End to end**, the shared table over loopback, with no keep-alive:

  | Path | p50 | p95 |
  |---|---|---|
  | Node front (the dev-env) | 0.24 ms | 0.43 ms |
  | nginx → lua → gateway API → monad | 0.58 ms | 1.16 ms |
  | nginx on a path that never asks | 0.12 ms | — |

  The cost an app path adds through nginx is therefore about 0.45 ms. Most of it is the subrequest and the user
  branch, which is read from the monad on every request (the root's view is cached for 2 s; a user's is not).

**What it is not.**

- It is not NRP's `@`. `namespace @ surface` states where a namespace is looked at (NRP, Surface-and-Overlay); it does not
  merge records.
- It is not NRP's `+` either, which unites namespaces, not records with a priority.

The model uses NRP's rule 1 (the port is transport, meaning lives in the namespace) and its names (`<handle>.<root>`, a
path in the tree). Its operator `▷` (claims shadow) is its own. It is not part of the NRP spec.

### Code map (one decision, two fronts)

| Piece | Where | What it does |
|---|---|---|
| Address | `src/runtime/appAddress.ts` `resolveAppAddress` | host + path -> root, user, app name, rest; refusals with a reason |
| DNS label | `src/runtime/appTree.ts` `DNS_LABEL` / `isDnsLabel` | the one rule for a user's handle (address, owners, the panel's list) |
| What a host sees | `appTree.ts` `viewAt` -> `readAppTree` / `readUserApps` | root host: the root's own apps; `<handle>.<root>`: own + inherited |
| Release folder | `appTree.ts` `releaseFolder` / `ownerSitesDir` | `<sites>/<name>/<release>` (root) or `<sites>/@<owner>/<name>/<release>` |
| Tree keys | `src/runtime/treeKeys.ts` | escaping (`x.y` -> `x__DOT__y`); pure, so the model and the resolver import without starting a runtime |
| Doors (admin block) | `src/runtime/appDoors.ts` `readDoorReservations`; `lib/app_tree.lua` `door_or_tree` | which `/apps/<name>` on `localhost` belong to a door |
| Containment | `appTree.ts` `physicallyBelow`, `releaseState`; `appResolve.ts` `fileInRelease`; nginx `disable_symlinks` | no symlink followed below sites |
| Decision | `src/runtime/appResolve.ts` `decideAppRequest` | `file` / `redirect` / `refused` / `fallback` / `unavailable` |
| Answer | `appResolve.ts` `appAnswer`, `refusalText`, `contentTypeFor` | status, headers (`X-NetGet-App`), refusal words |
| Node front | `appResolve.ts` `serveAppRequest` | decide + answer, for `all.this/dev-env` and the tests |
| nginx front | `lua/lib/app_tree.lua` -> `GET /__netget/app-resolve` (`localNetget.js`) | the same decision; nginx serves the file |
| Panel | `GET /apps-users` (`describeUserApps`), `UserApps.jsx`, `treeAppsState.js` | users, own apps, inherited, not served and why |

Not-served reasons are declared once (`TREE_NOT_SERVED_REASONS`, `USER_NOT_SERVED_REASONS` in `appTree.ts`); the panel's
words for them (`NOT_SERVED_REASONS`) are held equal to that list by a test.

### Tests

One fixture (`tests/helpers/appTreeFixture.ts`): a root, five users (an own app that covers the root's, a removed
record, an invalid record, an approved and an unapproved process app, a user with nothing), releases on disk with a
marker per app, and a symlink that leads out of a release. One table, `APP_PATH_CASES` (30 requests and what each must
get), is held against every path that answers an app:

| Test | Holds the table against | Plus |
|---|---|---|
| `app-resolve.test.ts` | `decideAppRequest` (kind, reason, location, file) and a Node front running `serveAppRequest` (dev-env's path) | `viewAt`, `fileInRelease`, `appAnswer`'s own checks, the root view read once, `isDnsLabel`, an unreadable tree is a 502 |
| `apps-by-path-openresty.test.ts` | a disposable OpenResty with the generated config and `app_tree.lua` | internal locations closed, `/sites/<name>` 404 on the admin block, the API down |
| `apps-users-route.test.ts` | -- (the panel) | `/apps-users` on the same fixture, directory asked of the root only, 502 never an empty list, reasons and words equal |
| `app-address.test.ts`, `user-apps.test.ts`, `app-tree.test.ts` | -- | the grammar, inheritance/approval rules, per-owner folders |
| `app-algebra.test.ts` | the laws ("The algebra") on 400 random worlds, against an independent set model | `test:apps:mutations` (16 planted bugs, on a copy), `test:apps:bench` (measurements) |
| `apps-doors-openresty.test.ts` | -- (nginx, admin block) | doors vs the tree with the API up and down, an nginx restart, unknown reservations, conflicts |
| `apps-sites-symlinks-openresty.test.ts` | -- (nginx alone) | nginx follows no symlink below sites even when the decision says `file` |

So a case added to the table is checked in the decision, in the dev-env and in nginx at once; a difference between the
two fronts fails a test. Everything runs on disposable infra (temp dirs, loopback ports, a stand-in monad).

### Open

* `/sites/<name>` and `/apps/<name>` resolve the same app today (the decision uses the name, not the kind): whether
  `sites` should be a separate space is not decided, so no test fixes either answer.
* One approval per app name per root: two users cannot both have an approved process app of the same name.
* What an approval binds: `appConfigHash` commits to the entry kind only (`{"entry": ...}`). It approves "a server for this
  user", not a configuration, not files, not a version. A release id names content only where the publisher computes
  it so (dev-env does); the gateway does not check a release's content against its id. What a grant covers (owner,
  app, executor, capabilities) and which changes need a new approval is not decided.
* A process app the tree approved for a user is reached, after `fallback`, by its global name in the registry of
  processes, not by its owner: the registry does not know owners.
* Browser origin (blocks activation with apps that are not fully trusted). Paths do not separate origins, and the panel
  keeps its admin session in `localStorage` on `localhost`. So an app served at `localhost/apps/<name>/` can read it,
  and an inherited app runs in its user's origin. Not decided: a separate origin for apps (a port is part of the
  origin), an opaque sandbox profile, and moving the session out of `localStorage`.
* "Disable for me" (keeps covering the root's app, serves nothing) is not the same as removing one's own record
  (`null`, the root's app shows again). Only removal exists today.
* The behaviour this round changed: with the gateway's API down, `localhost/apps/<name>` answers 503 unless a door of
  this installation reserves the name. A process that is only announced, not in the catalog, is no longer reached by
  name while the API is down. On the machine address (`127.0.0.1`) the tree never governs, and the registry keeps
  answering without asking.
* The catalog has no owner per entry: a door reserves its name for the whole admin block. Whether a reservation should
  name what it is for (a monad, an app's server) is not decided.
* Not measured: concurrency, a slow or failing monad under load, a change of the tree during a read. The latency
  numbers above are serial, on loopback.
* Not shipped: the npm package (`files` in package.json) does not include `src/htmls/Netget-REACT/` (the backend that
  answers `/__netget/app-resolve`) nor `src/gateway/` (`exports["./gateway"]` points at a file that is not packed).
  Releases built from the checkout are the only installation path today.
* Where the root declares what is inherited, and in what shape.
* How the version a fork came from is recorded.
