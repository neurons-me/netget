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
2. **List and serve locally**: the panel and `dev-env` list the tree's apps; `dev-env` serves `<name>.localhost`.
3. **`netget promote <app> --to <root>`**: shows the record, uploads the release, re-signs it in the other root.
   Tried against a second disposable monad first.
4. **The VM** (with DomainsInTheTree step 7, separate yes): the VM's routing reads apps from the tree.

## Not decided

- Whether the monad should refuse `netget.appHosting` outside the root (as it does `netget.hosting`). Today the
  reader only reads approvals from the root, so one written elsewhere is ignored.
- Process apps: whether the tree's `monad` field should bind which registered process may answer `app:<name>`.
