# The machine and the namespace — `127.0.0.1` and `localhost`

> **2026-12-15 — the panel is gone.** `NETGET_DOCUMENT`, `offerGatewayDocument`, `DoorRouter` and the panel's pages
> (Dashboard, Domains, Logs, Machine, Monad, Apps, Terms, Privacy) were removed from `frontend_local`. Every door, `127.0.0.1`
> included, now mounts `<Cleaker>` in namespace mode with nothing over it (the bare QR.me landing); `/netget` on a
> namespace's origin stays a pointer to the machine's own door. What follows describes the earlier design.

Status: 2026-12-13, design. The guarantees below were checked against the code on that date (paths cited);
the entry split (§3) is not built.

## 1. Two entries, two planes

| Entry | What you see | What it is |
|---|---|---|
| **IP** — `127.0.0.1` locally; on a VM, `127.0.0.1` through an SSH tunnel | the machine ("root mode") | what this machine runs: processes, ports, monads, releases on disk, certificates, nginx, logs, which namespace it answers as (main server name) |
| **Name** — `localhost`, `<x>.localhost`; on a VM `cleaker.me`, `netget.site`, … | a namespace | what an owner declares in the tree: apps, domains, identity |

`127.0.0.1` and `localhost` are different origins to a browser: separate cookies and storage, so a machine session
and a namespace session never mix.

Root mode adds no power beyond the shell: whoever reaches loopback on the machine can already edit its files and
processes. So the machine panel can be fully custom and needs no signatures for machine facts.

## 2. The guarantee: root over the machine is not root over the namespace

**Goal:** in the worst case, a bad operator or agent with root on the machine can corrupt or stop serving a
namespace, but cannot read its secrets or write as its owner.

What holds today and what does not:

| Claim | Today | Why (code) |
|---|---|---|
| Cannot **write as the owner** | holds, if the owner's key is not on the machine | Every namespace write needs the owner's signature or an executor's under the owner's grant (monad `handlers/commandHandler.ts`, `claim/writeGrants.ts`). The internal token (`http/internalToken.ts`) only writes gateway routing records and telemetry, and lets the installation claim its root, still with the owner's key proof (`claim/records.ts`, `ROOT_CLAIM_REQUIRES_INSTALLATION`). |
| Cannot **read** values sealed to an audience | holds | `audienceWrite.ts` (GUI) seals on the client with `this.me` `sealAudience`; the ledger holds ciphertext, the keys are on the members' devices. |
| Cannot read `_` secret branches the monad decrypts | **does not hold** | The snapshot on disk redacts scope secrets (`this.me` `core-snapshot.ts`), but a secret written through the monad passes through it in plaintext, and the running process holds the derived keys (`secret-context.ts`). Root can read process memory. |
| Cannot **forge** history | holds | Signatures and per-write evidence (`claim/writeEvidence.ts`) make an edited block fail verification. |
| Cannot **hide** a write or roll back | **does not hold** | Root can serve an older state or drop writes. Only a second copy the owner controls (phone, Pi, another monad) can notice: tree sync. |

So the rule for anything that must stay private from the machine: **seal it on your device** (audience), never
send it in plaintext to a monad you do not control. And keep owner keys on your devices (AgentsInTheTree §3a), never
on the serving machine. `dev-env` keeps `creds/devowner.json` on disk; that is fine for development only.

## 3. Root mode must really mean "on the machine"

A page from the internet can make your browser send requests to `127.0.0.1` (CSRF to loopback, DNS rebinding):
"the request came from loopback" proves nothing in a browser. The gateway already follows this: every change
through the admin block needs a signed `X-Me-Proof` (or a signed tree write), whatever the peer. So:

- **Changes authorized by a signature** stay as they are, including cross-origin (a panel elsewhere that selected
  this gateway and signs). A blanket `Origin` rule would add nothing there and would break that.
- **Anything authorized only by being on the machine** (root-mode actions, today none) must check `Host` exactly
  `127.0.0.1[:port]` / `[::1]` and `Origin` equal to that same origin, and send no CORS headers.
- **Found 2026-12-13, closed 2026-12-17:** every admin location reflected any `Origin` with credentials
  (`networks.lua`, `/apps/<name>/`, `/healthcheck`, the status reads...), so a page elsewhere could read their answers
  through your browser. Now `$netget_cors_origin` (`corsOriginMapBlock` in `setNginxConfigRoutes.ts`) names only the
  origins this installation serves to its owner -- `localhost`, `127.0.0.1`, `[::1]`, the machine's `.local` name and
  its local/public IP, on any port, http or https -- plus the exact origins listed in `xConfig.json` `corsOrigins`
  (another gateway's panel, the browser extension). Any other page gets no `Access-Control-Allow-Origin`, so the
  browser keeps the answer from it. `<handle>.localhost` is not on the list: it is a user's origin, not the root's.
  Signed actions are unchanged: a page whose origin is listed can still sign and send them. Tested in
  `tests/cors-origin-allowlist.test.ts` (disposable OpenResty).

On a VM, root mode is never published on the public IP. You reach it with an SSH tunnel, so it is loopback again,
with the same code and the same rule:

```bash
ssh -L 8080:127.0.0.1:80 <vm>      # then open http://127.0.0.1:8080
```

The public IP serves only what the main server name points at (a namespace), never the machine panel.

## 4. Main server name

Set from root mode: which namespace this machine answers as by default (`netget.main.server.name`, monad
`claim/mainServer.ts`). The machine chooses; the namespace owner accepts by signing, as with `netget.hosting`.

## 5. Built (2026-12-13)

- Front end: `127.0.0.1` / `::1` enter **root mode** (`providerBoot.js` `isMachineHost`, `entryContext.js`): netget's
  app at the `/netget` pointer, in the namespace this machine declares, offered without the owner check (each part
  keeps its `requires`; the gateway authorizes every request). New part **Machine** (`/machine`): this machine's own
  monad report (`HostSurface`). `localhost` is a namespace door; since 2026-12-14 its `/netget` is a pointer to the
  machine's panel (below), no longer the panel drawn in the `localhost` origin.

## 5a. Built (2026-12-14, GRO-50)

- **`/netget` on a namespace's origin is a pointer.** The panel is drawn only on the machine's own origin: root mode
  (`127.0.0.1` / `::1`) or the declared main server's door (`netget.site` on the VM, for its owner).
  `offerGatewayDocument.js`: `servesPanel`, `atPanelPointer`, `machinePanelAddress`. On `localhost`, `cleaker.me` or a
  handle, the gateway branch (`/netget`, `/domains`, `/logs`, …) shows where the panel is and links there:
  `https://<main server name>/` when one is declared, else `http://127.0.0.1[:port]/netget` (offered only from a
  loopback name). `NETGET_DOCUMENT` is never offered there, to anyone. The panel's own pages (Dashboard, Domains, Logs)
  are separate build chunks, loaded only where the panel is drawn. It is another origin, so an admin signs in there again
  (the agent will carry that step later).
- **The front is a PWA (this.gui's kit, opted in by `frontend_local/vite.config.js`).** The build ships `/sw.js`,
  `/pwa/icon*.png`, `/pwa/icon.svg` and the generic `/pwa/manifest.fallback.webmanifest`; the tab icon follows the theme
  (`followThemeFavicon`).
- **The manifest is named after the namespace.** nginx's `location = /manifest.webmanifest` (generator) asks the gateway
  API (`GET /manifest.webmanifest`, `src/gateway/webManifest.mjs`): an IP literal or the main server name are the machine
  (the panel) and carry the machine's name (`netget.main.server.name`, else "netget"), so `127.0.0.1` never installs a
  second "localhost"; any other name is the namespace itself (`localhost` → "localhost"). Colours follow the dark QR.me
  icon (`#121214`). If the API does not answer, nginx
  serves the generic manifest from the dist.

## 6. Not built

- Splitting the admin block. Today one server block serves `localhost` and `127.0.0.1` alike, loopback-only
  (`setNginxConfigRoutes.ts`, `server_name localhost 127.0.0.1`), and the same `<Cleaker>` gateway entry renders on
  both. The front end already has a third entry kind, `host` ("this machine's own dashboard",
  `frontend_local/src/session/entryContext.js`), reached only from `local.host`, a name retired on 2026-10-07 and
  unreachable since. The split is therefore mostly routing: `127.0.0.1` → `host`, `localhost` → gateway/namespace.
  `*.localhost` already has its own block (declared routes, else the monad that is the root of the address).
- The `Host`/`Origin` rule for root mode.
- Making the main server name a two-sided choice (machine chooses, owner signs).
- Tree sync to detect rollback.
