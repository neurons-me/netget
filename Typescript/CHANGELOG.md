# Changelog

## Unreleased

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
