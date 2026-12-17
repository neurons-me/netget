# Changelog

## 2.8.0

Requires this.me ^5.2.0, monad.ai ^3.1.0 and this.gui ^4.7.0.

### Local claim

- `<username>.localhost` is claimed with a `me-proof/2` proof from the QR.me on `127.0.0.1`; `GET /connect/check-auth`
  and `GET /connect/local-runtimes` (owner or `gateway:control:runtimes-read`) verify with the this.me codec.

### Removed

- SQLite is gone: `--from-sqlite`, `netget migrate-legacy-domains` and the `lsqlite3` install step are removed;
  domains live in the `.me` tree (`netget domains-migrate` moves legacy records).
- `GET /surfaces`, `/domain-target`, the retired `gui/` front end, the static `netget_app.conf` and `local_apps.lua`.

### Fixed

- `netget ssl` no longer blanks the Let's Encrypt certificate paths after issuing them.

## 2.7.8

### Security

- **Updating netget is not enough: regenerate the nginx configuration.** The new deny rules are written into the
  configuration only when netget generates it. A server that installs the new package but keeps its existing
  `nginx.conf` and `conf.d/*.conf` keeps the old rules, and stays exposed, until the configuration is regenerated and
  nginx reloaded.
- **Every server block netget generates now refuses the monad's internal entries from outside.** That covers the
  domain servers and the default servers in `nginx.conf`: `/resolve`, `/__fetch`, `/__monads`, `/inspect`,
  `/claims/open` and `/api/v1/sync`, also behind an `/apps/<name>` or `/monads/<name>` prefix, and any request carrying
  a `target` argument (including percent-encoded spellings). The rules run before location selection.
- **Starting a monad from the gateway (`monad_proxy.lua`) is loopback-only** and follows the last-known registry policy;
  the working directory and log path given to the shell are quoted.
- **The panel's `/inspect` requires an admin session.** The backend route needs a Bearer with `gateway:read` (401
  without one or with an invalid one, 403 without the capability) and adds the internal token itself, server-side; the
  token is never sent to the browser. The panel front end sends the session's Bearer, so `frontend_local` has to be
  rebuilt for the panel's `/inspect` to keep working.

### Tests

- Every disposable OpenResty a test starts now writes only inside its own prefix (`tests/helpers/confinedOpenResty.ts`):
  `-e <prefix>/logs/error.log`, an `access_log` inside the prefix, and a refusal before start if the configuration or
  any file it includes would log, or keep a pid, outside it. Before, the tests appended to the machine's real OpenResty
  logs.

### Gateway

- **The gateway runs as a module of a monad** (`netget/gateway`): one runtime, no standalone backend on :3000 and no
  second monad. The gateway's seed is the monad's own; a monad is never handed a hostname-derived seed.
  `netget gateway-adopt` makes an existing monad the gateway's monad.
- Gateway claims and identity claims moved to the monad ledger, then to signed delegation; unauthenticated ledger
  writes are dropped. Admin sessions are bound to the anchored namespace, and hash-only login is gone.
- **Control actions are authorized where they run.** GET/HEAD no longer bypass them; catalog upsert/delete/spawn,
  `/networks`, `/logs` and restart-all require a signed proof and the capability. A proof's signature is bound to the
  query string. restart-all only restarts monads netget itself spawned. Reported ports are checked to answer as a
  monad surface. The control actions do not trust a Host header, plain HTTP, or a default secret.
- The admin block in nginx answers localhost and 127.0.0.1 only.
- Public reads are allow-listed: anonymous callers of `/domains` and `/apps` get the public view, not the machine's
  wiring or the registry. `/entrypoints` lists localhost/127.0.0.1 only to a peer on this machine.
- `/gateway-identity` has one answer, the gateway's route; nginx no longer answers it from Lua.
- Apps register with `netget attach` (`attachExisting()`), with kind "app" in `/apps/report`.
- Door connections: the operator sends a path prefix of a door to a service of the app that is not its monad,
  following the app's exposure policy. The patch bay connects, changes and disconnects routes from the panel, and
  the panel can select among the local gateway and gateways added by explicit address.
- Named spaces under localhost: an address opens without existing, being claimed or being created; a root is
  authorized, not announced.
- Server-side Facebook OAuth exchange (`/oauth/facebook/app`, `/oauth/facebook/exchange`).

### Front end

- One app for netget's front ends; the dead ones are retired. One entry for every door: the shell is composed from
  the resolved context, not from the hostname.
- The gateway front end is one Cleaker shell. The admin UI build in `assets/main-server-ui/dist` is rebuilt against the
  current this.gui.

### Other

- axios and form-data bumped past known CVEs.
- Package metadata completed; dependency ranges are publishable.
