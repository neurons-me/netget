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

## Root apps, user apps, inheritance (design, 2026-12-15; nothing here is built)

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

### Open

* One approval per app name per root: two users cannot both have an approved process app of the same name.
* Where the root declares what is inherited, and in what shape.
* How the version a fork came from is recorded.
