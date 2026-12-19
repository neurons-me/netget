import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { getNetgetDataDir } from '../../../utils/netgetPaths.js';
import { detectOpenRestyLayout, type OpenRestyLayout } from './platformDetect.ts';
import {
  getActiveStaticRoot,
  resolveMainServerFrontendConfig,
} from './mainServerFrontend.ts';
import { MKCERT_CERT_PATH, MKCERT_KEY_PATH } from '../Domains/SSL/mkcert/mkcert.ts';
import { getDomainMapPath } from '../../../runtime/domainMap.ts';
import { sitesDir } from '../../../runtime/appTree.ts';
import { doorName } from '../../../runtime/appDoors.ts';
import { getMonadName } from '../../../kernel/netgetMonadProcess.ts';
import { readReportedApps } from '../../../runtime/appRegistry.ts';
import { doorDenyRules } from './doorDenyRules.ts';
import { letsEncryptLiveRoot } from '../../../runtime/letsEncryptPaths.ts';

export { doorDenyRules } from './doorDenyRules.ts';

/**
 * Generate the content for netget_app.conf (app routes) with concrete paths.
 * We resolve xConfig from getNetgetDataDir() and bake absolute paths where nginx needs them.
 *
 * SSL is conditional: if the cert files are not present on disk, the server block
 * only listens on port 80 so OpenResty starts cleanly even before certs are generated.
 * Once certs exist (self-signed or mkcert), refresh the config and port 443 activates.
 */
// OpenResty worker processes run under launchd with a stripped-down PATH (no
// nvm/homebrew bin dirs) and nginx clears inherited env vars entirely except
// what's explicitly declared via `env` directives (HOME is not declared) —
// so Lua handlers that shell out to the netget CLI (openresty.lua) can't
// reliably rediscover it at request time via `which`/PATH lookups. This
// Node process, running the actual netget CLI, still has a real PATH, so
// resolve the absolute bin path once here and bake it into the generated
// config as $NETGET_CLI_BIN — the same pattern already used for
// $NETGET_DATA_DIR.
/**
 * Where nginx sends the gateway's own API. An origin, no trailing slash:
 * xConfig.gatewayUpstream (written by `netget gateway-adopt`), else the
 * NETGET_GATEWAY_UPSTREAM env, else the standalone backend on :3000.
 * Only http(s) origins on this machine are accepted -- this ends up in a
 * proxy_pass, so it must not be able to name anywhere else.
 */
export function resolveGatewayUpstream(xConfigData: Record<string, unknown> = {}): string {
  const fallback = 'http://127.0.0.1:3000';
  const raw = String(xConfigData.gatewayUpstream || process.env.NETGET_GATEWAY_UPSTREAM || '').trim().replace(/\/+$/, '');
  if (!raw) return fallback;
  return /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{2,5}$/.test(raw) ? raw : fallback;
}

/**
 * Which browser origins may read the gateway's answers (docs/MachineAndNamespace.md §3).
 *
 * A page anywhere on the internet can make your browser send requests to this machine: "it arrived over loopback"
 * proves nothing about whose script sent it. Until 2026-12-17 every admin location echoed the request's Origin with
 * credentials, so any page you opened could also READ the answers of loopback-gated reads (registry, networks, status).
 * Signed actions were never at stake (a proof authorizes them, from any origin); the answers were.
 *
 * Allowed: the names this installation serves to its owner (localhost, 127.0.0.1, [::1], the machine's .local name, its
 * local/public IP), on any port and http or https (a port is transport; an SSH tunnel to 127.0.0.1:8080 is still this
 * machine), plus the exact origins the owner lists in xConfig.corsOrigins (another gateway's panel, the extension).
 * `<handle>.localhost` is NOT included: it is a user's origin, whose apps are not the root's code.
 * Anything else maps to "" and nginx adds no header for an empty value, so the browser keeps the answer from the page.
 */
export function corsOriginMapBlock(input: { hostNames: string[]; extraOrigins?: unknown }): string {
  const hosts = new Set(['localhost', '127\\.0\\.0\\.1', '\\[::1\\]']);
  for (const h of input.hostNames) {
    const name = String(h || '').trim().toLowerCase().replace(/\.$/, '');
    if (/^[a-z0-9.-]+$/.test(name)) hosts.add(name.replace(/\./g, '\\.'));
  }
  const exact: string[] = [];
  for (const o of Array.isArray(input.extraOrigins) ? input.extraOrigins : []) {
    const value = String(o || '').trim();
    try {
      const u = new URL(value);
      const allowedScheme = ['http:', 'https:', 'chrome-extension:', 'moz-extension:'].includes(u.protocol);
      // Node gives an extension URL the origin "null"; its origin is still scheme + host.
      const origin = u.origin === 'null' ? `${u.protocol}//${u.host}` : u.origin;
      if (allowedScheme && u.host && origin === value && !/["\\\s;{}]/.test(value)) exact.push(value);
    } catch { /* not an origin: ignored */ }
  }
  const lines = [
    '    map $http_origin $netget_cors_origin {',
    '        default "";',
    `        "~^https?://(${[...hosts].join('|')})(:[0-9]{1,5})?$" $http_origin;`,
    ...exact.map((o) => `        "${o}" $http_origin;`),
    '    }',
  ];
  return lines.join('\n');
}

/** The server_name of a domain's block: the domain, plus its wildcard when that is registered too. */
export function serverNamesFor(domain: string, registered: ReadonlySet<string>): string {
  const wildcard = `*.${domain}`;
  return registered.has(wildcard) ? `${domain} ${wildcard}` : domain;
}

function resolveNetgetCliBinPath(): string {
  try {
    const out = execFileSync('which', ['netget'], { encoding: 'utf8' }).trim();
    if (out) return out;
  } catch { /* fall through — Lua handlers fall back to their own candidate scan */ }
  return '';
}

// Mirrors monad_proxy.lua's normalize_token()/app_monad_name() exactly — the
// public name an app answers to at /apps/<name> is metadata.monadName if
// set, else app.name with a "monad:" prefix stripped, both normalized the
// same way. Must stay byte-for-byte consistent with the Lua version or a
// generated location block's path won't match what monad_proxy.lua/apps.lua
// resolve at request time.
function normalizeAppToken(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
}

function appPublicName(app: { name?: string; metadata?: Record<string, unknown> }): string {
  const direct = normalizeAppToken(app.metadata?.monadName);
  if (direct) return direct;
  return normalizeAppToken(String(app.name || '').replace(/^monad:/, ''));
}

// Generalizes netget's own dev↔dist Main Server panel switch
// (mainServerFrontend.ts) to any registered app. Emits one static-serve
// location per app currently in `dist` mode with a real, existing built
// dist — everything else keeps going through the live-proxy appMeshLocations
// regex untouched, so this is additive, not a replacement path. `alias`
// (not `root`) is required here since the matched prefix (/apps/<name>/)
// must be stripped before resolving the filesystem path — `root` would
// instead look under `<distDir>/apps/<name>/...`, which doesn't exist. The
// `^~` modifier makes nginx prefer this exact-prefix block over the shared
// `location ~ ^/apps/...` regex proxy even though regex normally wins over
// a plain (non-^~) prefix location — without it, every request would still
// fall through to monad_proxy.lua. Each block also carries its own
// exact-match `__frontend-mode` override: `^~` makes nginx skip regex
// evaluation entirely for anything under the matched prefix, which would
// otherwise swallow the one route needed to switch back out of dist mode
// (the generic regex route below still handles every app NOT currently in
// dist mode, including one that was never toggled at all).
function getAppFrontendDistLocations(): string {
  const apps = readReportedApps();
  const blocks: string[] = [];

  for (const app of apps) {
    const frontendMode = (app as { frontendMode?: string }).frontendMode;
    if (frontendMode !== 'dist') continue;

    const name = appPublicName(app);
    if (!name) continue;

    const distDir = String((app.metadata as Record<string, unknown> | undefined)?.frontendDistDir || '').trim();
    if (!distDir || !fs.existsSync(path.join(distDir, 'index.html'))) continue;

    const aliasRoot = distDir.endsWith('/') ? distDir : `${distDir}/`;

    blocks.push(`
    location ^~ /apps/${name}/ {
        if ($request_method = OPTIONS) { return 204; }
        alias ${aliasRoot};
        try_files $uri $uri/ /index.html;
        add_header 'Cache-Control' 'no-cache' always;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    location = /apps/${name}/__frontend-mode {
        if ($request_method = OPTIONS) { return 204; }
        set $apps_action frontend_mode;
        set $apps_target ${name};
        content_by_lua_file lua/handlers/apps.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }
`);
  }

  return blocks.join('\n');
}

export function getNetgetAppConfContent(layout: OpenRestyLayout = detectOpenRestyLayout()): string {
  const xConfig = getNetgetDataDir();
  // At server level, right after server_name, in EVERY server block below (doorDenyRules.ts says why).
  const doorDeny = doorDenyRules('    ');
  const netgetCliBin = resolveNetgetCliBinPath();
  const frontend = resolveMainServerFrontendConfig();
  const isDevFrontend = frontend.mode === 'dev';
  // Ensure POSIX paths for nginx
  const activeStaticRoot = getActiveStaticRoot(frontend).replaceAll('\\', '/');
  const distRoot = path.posix.normalize(activeStaticRoot);
  const devProxyTarget = frontend.devUrl;

  // Certs live in ~/.netget/certs/ — user-owned, no sudo needed.
  // Only emit HTTPS directives when the cert file actually exists on disk.
  // Without this guard nginx refuses to start if ssl_certificate points to a missing file.
  const certsPresent = fs.existsSync(MKCERT_CERT_PATH) && fs.existsSync(MKCERT_KEY_PATH);
  const listenLines = certsPresent
    ? '    listen 80;\n    listen [::]:80;\n    listen 443 ssl;\n    listen [::]:443 ssl;'
    : '    listen 80;\n    listen [::]:80;';
  const sslDirectives = certsPresent
    ? `\n    ssl_certificate     ${MKCERT_CERT_PATH};\n    ssl_certificate_key ${MKCERT_KEY_PATH};\n`
    : '';

  // WebCrypto (crypto.subtle) — used for every real identity operation
  // (registration, sign-in, recovery-phrase derivation) — only exists in a
  // browser "secure context": https, or the literal hostnames localhost/
  // 127.0.0.1. A custom hostname like local.cleaker served over plain http
  // can LOAD but every crypto call inside it throws ("crypto.subtle must be
  // defined") — confirmed live. Worse, http://local.cleaker and
  // https://local.cleaker are two completely different browser origins, so
  // an identity registered on one is invisible (not just broken — genuinely
  // absent) to the other's localStorage, surfacing as a false "invalid
  // claim" for an already-claimed identity. Unconditional for the two real
  // namespace-surface blocks below (nothing legitimate ever depends on
  // those answering plain http). NOT applied to local.netget/localhost/
  // 127.0.0.1/the LAN alias in the admin block further down — those are
  // real loopback-only admin/API endpoints (heartbeats, CLI calls) that
  // deliberately still speak plain http, and a 301 would silently break
  // any of them that doesn't replay a POST body across a redirect.
  const forceHttpsRedirect = certsPresent
    ? '\n    if ($scheme = http) { return 301 https://$host$request_uri; }\n'
    : '';

  // The admin block (below) used to also answer for two real identity-facing
  // hostnames (local.cleaker, local.host) that needed https forced even over
  // plain http — see forceHttpsRedirect's own comment. Retired (2026-10-06):
  // local.netget/local.host/local.cleaker are no longer in this block's
  // server_name at all (the recurring door-decides-content confusion this
  // session's own incident surfaced — two aliases of one static bundle
  // silently diverging in theme/role/session state, each hostname its own
  // browser origin with its own isolated localStorage). Everything left in
  // this block (the LAN .netget alias, localhost, 127.0.0.1) is loopback-only
  // admin/API surface that deliberately still answers plain http, so the
  // selective https-forcing map this comment used to describe has nothing
  // left to select for and was removed rather than kept as dead code.

  const proxyHeaders = `
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        # The monad's internal credential belongs to processes on this machine that talk to it directly.
        # Nothing that arrives through nginx may carry it, whatever the client sent.
        proxy_set_header X-Monad-Internal-Token "";
        proxy_cache_bypass $http_upgrade;`;

  // Locations that change what the gateway is or run commands on this machine. nginx decides by the
  // real peer address -- a Host header proves nothing about who is asking -- and reads stay open: only
  // a process on this machine may use the other methods. (The monad and the Lua handlers check again.)
  const operatorOnly = `
        limit_except GET HEAD OPTIONS {
            allow 127.0.0.1;
            allow ::1;
            deny all;
        }`;

  // Gate for a POST-only gateway control action (restart/stop a process) --
  // used instead of operatorOnly for /openresty-restart, /openresty-stop,
  // /dev-server-start, /dev-server-stop. operatorOnly's own limit_except
  // cannot be reused here: confirmed live (2026-10-03, isolated with a
  // minimal standalone nginx config varying one directive at a time) that
  // `limit_except <methods> { allow ...; deny all; }` breaks content_by_lua_
  // file/content_by_lua_block/a plain `return` as the location's content
  // handler for any method OUTSIDE the listed ones, even when the peer IS
  // allowed -- nginx falls through to its default (static-file) content
  // handler instead, which 404s. proxy_pass is unaffected (confirmed in the
  // same isolation), which is why none of the /domains* locations below hit
  // this. The real, practical effect before this fix: the INTENDED method
  // (POST, from loopback) never reached the Lua handler at all here --
  // restart/stop were broken for everyone, not just insecure for GET/HEAD.
  //
  // This gate: OPTIONS answers the CORS preflight and nothing else; any
  // method that is not POST or OPTIONS is rejected with 405 before any IP or
  // identity check runs, so GET/HEAD can never reach the action (closes the
  // actual vulnerability -- confirmed live the same session: a bare GET to
  // these locations from loopback, with no other credential, executed the
  // action); a bare (non-limit_except) allow/deny -- confirmed safe for
  // content_by_lua_file in the same isolation -- then restricts the
  // remaining POST path to this machine; middleware/me_sig.lua (the same
  // Ed25519 X-Me-Proof verification /domains/metadata already uses, loaded
  // via loadfile()() for the same ngx.exit()-across-a-C-call-boundary reason
  // documented at that location) verifies the caller's identity and exposes
  // ngx.ctx.me_is_owner/me_scopes; the handler itself (openresty.lua/
  // dev_server.lua) makes the actual capability decision via
  // lib/operator_access.lua's has_capability() -- loopback alone is
  // necessary (this gate) but not sufficient (the handler's own check),
  // mirroring the daemon's own capability-separation model (see
  // GatewayCapabilityModel.md) even though there is no daemon in this path
  // to defer to -- these handlers shell out directly, so the decision has to
  // live here instead.
  const controlActionGate = `
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Credentials' 'true' always;
            add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
            add_header 'Access-Control-Max-Age' 86400 always;
            return 204;
        }
        if ($request_method != POST) { return 405; }
        allow 127.0.0.1;
        allow ::1;
        deny all;
        # Unlike /domains/metadata below, nothing here proxies away to the
        # daemon -- openresty.lua/dev_server.lua read ngx.ctx.me_is_owner/
        # me_scopes directly in the same request's content phase, so there's
        # no need to round-trip them through nginx variables the way a
        # proxy_set_header handoff would require.
        access_by_lua_block {
            local me_sig_chunk = loadfile("${layout.luaDir}/middleware/me_sig.lua")
            me_sig_chunk()
        }`;

  // Shared troubleshooting page for proxy_pass failures where the target was picked
  // from a live-looking registry entry but the connection itself failed — either
  // surface_proxy.lua's mesh reduction (apps.json) or monad_proxy.lua's /monads/:name
  // proxy, e.g. the target heartbeated recently but has since crashed. Without this,
  // nginx returns a bare, unbranded 502 straight from OpenResty. Reuses the exact same
  // _G.render_gateway_status(4, host, target) template (GatewayStatus.html "State 4:
  // SERVICE_UNAVAILABLE") that the main domain-map routing path already renders for the
  // same class of failure — see setNginxConfigFile.ts's @gateway_service_unavailable —
  // so both routing paths present one consistent troubleshooting page, not two.
  // _G.render_gateway_status is set once per worker in nginx.conf's
  // init_worker_by_lua_block and is available here because OpenResty shares one Lua VM
  // per worker across every included server block.
  // Door connections (src/runtime/doorConnections.ts, lua/lib/door_connections.lua): the operator declared that a path
  // prefix of a door belongs to a service of the app that is not a monad (FullTrailer's own server at /api/fuel).
  // surface_proxy.lua (the host door) and monad_proxy.lua (/apps/<name>/) decide, then ngx.exec to this location with
  // the upstream in $door_connection_target. It is a location of its own, not the monad's, for four reasons:
  //   * a failure (the service is off) is JSON, never the gateway's HTML status page and never the app's index.html:
  //     an API call must not receive a page;
  //   * the request goes out with what a public client may send to an app's own server and NOTHING of the gateway's:
  //     the monad's internal token, the identity/scopes headers that the gateway trusts from itself, the signing
  //     proof for the gateway, the gateway's cookies and bearer. The service sees the real client address as
  //     X-Forwarded-For (replaced, not appended: a forged one is not passed on), so it can tell a public request
  //     from a local one even though nginx reaches it over loopback;
  //   * the path is the one the client used (minus the /apps/<name> mount, which monad_proxy.lua strips);
  //   * no WebSocket upgrade is offered.
  // The two variables are declared at server level (a snippet appended wherever @mesh_gateway_error exists, so every
  // server block that can exec here has them).
  const doorConnectionLocations = `
    set $door_connection_target "";
    set $door_connection_prefix "";

    location @door_connection {
        internal;
        proxy_pass $door_connection_target;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Monad-Internal-Token "";
        proxy_set_header X-NetGet-Internal "";
        proxy_set_header X-NetGet-Identity "";
        proxy_set_header X-NetGet-Scopes "";
        proxy_set_header X-NetGet-Surface "";
        proxy_set_header X-NetGet-Monad "";
        proxy_set_header X-NetGet-App-Kind "";
        proxy_set_header X-Me-Proof "";
        proxy_set_header Authorization "";
        proxy_set_header Cookie "";
        proxy_connect_timeout 3s;
        proxy_next_upstream off;
        proxy_intercept_errors off;
        error_page 502 503 504 = @door_connection_error;
        add_header X-NetGet-Connection $door_connection_prefix always;
    }

    location @door_connection_error {
        internal;
        default_type 'application/json; charset=utf-8';
        content_by_lua_block {
            local cjson = require "cjson.safe"
            ngx.status = 502
            ngx.header["Content-Type"] = "application/json; charset=utf-8"
            ngx.header["Cache-Control"] = "no-store"
            ngx.say(cjson.encode({
                ok = false,
                error = "connection_unavailable",
                prefix = ngx.var.door_connection_prefix,
                message = "The service behind this path is not answering.",
            }))
            return ngx.exit(ngx.OK)
        }
    }`;

  const meshGatewayErrorLocation = `${doorConnectionLocations}
    location @mesh_gateway_error {
        internal;
        default_type 'text/html; charset=utf-8';
        content_by_lua_block {
            local host = string.lower(ngx.var.host or ""):gsub(":%d+$", "")
            local target = ngx.var.surface_proxy_target
            if not target or target == "" then target = ngx.var.monad_proxy_target or "" end
            local body = _G.render_gateway_status and _G.render_gateway_status(4, host, target)
            if body then
                ngx.status = ngx.HTTP_SERVICE_UNAVAILABLE
                ngx.say(body)
            else
                ngx.exit(ngx.HTTP_SERVICE_UNAVAILABLE)
            end
        }
    }`;
  // Entry point for the failures nginx itself produces. A location that proxies to the gateway API (/gateway-identity,
  // /setup/*, /admin-session/*, /domains, ...) answers 502/503/504 with nginx's bare page (it names "openresty" and
  // nothing else) when nothing is behind it. For a BROWSER NAVIGATION (Accept: text/html) the page that says what is
  // missing already exists: the front end, whose first screen reads the layers behind this door and says which one is
  // off. So that is what a navigation gets, with the status it had (502 stays 502: monitors and curl still see the
  // failure). Anything that is not a navigation (the front end's own fetches, curl, health checks) keeps the plain
  // error it always had, which is also what the front end reads to tell "off" from "answered with an error".
  //
  // Only where this server serves the front end itself (so its assets come from disk, not through the proxy that is
  // down), and never in dev-frontend mode (there the front end is behind a proxy too). A location with its own
  // error_page (the mesh paths: @mesh_gateway_error) keeps it: a location's error_page replaces the inherited one.
  // $door_entry marks "this server has @door_entry" for Lua (monad_proxy.lua); $door_status carries the status of a
  // response Lua answers itself into @door_entry (an internal redirect forgets ngx.status).
  const doorEntryLocation = isDevFrontend ? '' : `
    location @door_entry {
        internal;
        default_type 'text/html; charset=utf-8';
        content_by_lua_block {
            local status = tonumber(ngx.var.door_status)
            if not status or status < 400 then status = ngx.status end
            if status < 400 then status = 502 end
            local accept = ngx.var.http_accept or ""
            if not accept:find("text/html", 1, true) then
                return ngx.exit(status)
            end
            local file = io.open("${distRoot}/index.html", "rb")
            if not file then return ngx.exit(status) end
            local body = file:read("*a")
            file:close()
            ngx.status = status
            ngx.header["Content-Type"] = "text/html; charset=utf-8"
            ngx.header["Cache-Control"] = "no-store"
            ngx.print(body)
            return ngx.exit(ngx.OK)
        }
    }`;
  const doorEntryServerDirectives = isDevFrontend ? '' : `
    set $door_entry "1";
    set $door_status "";
    error_page 502 503 504 @door_entry;
`;

  const meshProxyErrorHandling = `
        proxy_intercept_errors on;
        error_page 502 503 504 = @mesh_gateway_error;`;

  // /monads/:name and /apps/:name — the app-mesh reverse proxy, same
  // monad_proxy.lua handler for both (see the per-location comments below).
  // Shared across every server block that should be able to reach a
  // registered app by name — not just the local.netget/admin alias block,
  // but this machine's own hostname too (suis-macbook-air.local/apps/:name),
  // so an app is reachable through the host's real namespace, not only
  // through the loopback alias. Not wired into the NRP handle block
  // ({handle}.hostname) — that block addresses .me identities, and an app
  // is a virtual host/container, not an identity; conflating the two there
  // is exactly the confusion this route split is meant to avoid.
  const appMeshLocations = `
    # Monad reverse proxy — internal/infra route. Named by mechanism (which
    # monad answers this), not by product. Kept for debugging/tooling; the
    # public, user-facing route is /apps/:name below — both resolve through
    # the exact same monad_proxy.lua handler today (an app is just "a monad,
    # addressed publicly" for now), but /apps/:name is the one GUI/templates
    # and end users should ever see or type, since not every future app is
    # guaranteed to be a monad directly (a static surface, or netget's own
    # built-in admin UI, could just as well answer at /apps/<name>).
    location ~ ^/monads/([^/]+)(/.*)?$ {
        if ($request_method = OPTIONS) { return 204; }
        set $monad_proxy_name $1;
        set $monad_proxy_tail $2;
        set $monad_proxy_target "";
        rewrite_by_lua_file lua/handlers/monad_proxy.lua;
        proxy_pass $monad_proxy_target;
${proxyHeaders}
        proxy_set_header X-NetGet-App-Kind monad;
        proxy_set_header X-NetGet-Monad $monad_proxy_name;${meshProxyErrorHandling}
        # The monad's own Express app sets a blanket 'Access-Control-Allow-Origin: *'
        # (app.use(cors()) with no options) — nginx's add_header below does not
        # replace an upstream response header, only appends, so without hiding
        # it first the browser sees two Access-Control-Allow-Origin values and
        # rejects the response outright. The specific-origin echo below is the
        # one that's actually correct here anyway ('*' is invalid alongside
        # Access-Control-Allow-Credentials: true per the CORS spec).
        proxy_hide_header 'Access-Control-Allow-Origin';
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization, X-Forwarded-Host' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    # App reverse proxy — the public, canonical route. Regex-matched, so it
    # never shadows the exact-match /apps/report, /apps/catalog/* routes
    # (only present in the admin-block copy of this same regex — those
    # exact-match routes still take priority over the regex per nginx's
    # matching order regardless of file order). Same handler as
    # /monads/:name today — nothing here assumes the target is a monad,
    # monad_proxy.lua just happens to be the only backing implementation
    # so far.
    location ~ ^/apps/([^/]+)(/.*)?$ {
        if ($request_method = OPTIONS) { return 204; }
        set $monad_proxy_name $1;
        set $monad_proxy_tail $2;
        set $monad_proxy_target "";
        rewrite_by_lua_file lua/handlers/monad_proxy.lua;
        proxy_pass $monad_proxy_target;
${proxyHeaders}
        proxy_set_header X-NetGet-App-Kind app;
        proxy_set_header X-NetGet-Monad $monad_proxy_name;${meshProxyErrorHandling}
        # The monad's own Express app sets a blanket 'Access-Control-Allow-Origin: *'
        # (app.use(cors()) with no options) — nginx's add_header below does not
        # replace an upstream response header, only appends, so without hiding
        # it first the browser sees two Access-Control-Allow-Origin values and
        # rejects the response outright. The specific-origin echo below is the
        # one that's actually correct here anyway ('*' is invalid alongside
        # Access-Control-Allow-Credentials: true per the CORS spec).
        proxy_hide_header 'Access-Control-Allow-Origin';
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization, X-Forwarded-Host' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }
`;

  // /nrp — Beatle's WebSocket entry point, admin-block only. The bare
  // hostname and {handle}.hostname server blocks don't need this: their
  // own "location /" already proxies EVERY path (including /nrp) through
  // surface_proxy.lua with the WS upgrade headers already in ${proxyHeaders}
  // (confirmed: surface_proxy.lua never calls ngx.req.set_uri(), so nginx's
  // own path-preserving proxy_pass behavior already forwards /nrp verbatim
  // there). The admin block (localhost/127.0.0.1/the LAN .netget alias) is
  // different — its own "location /" serves the static SPA, not a monad
  // proxy — so /nrp there previously had nowhere to go but a 404/index.html
  // fallback, silently failing every WebSocket upgrade attempt. This routes
  // it to netget's own monad specifically, the same one /apps/netget
  // already resolves to via the generic name-based regex above — Beatle's
  // "here" entry (the admin page you're actually looking at) should reach
  // the SAME monad any other "netget" mesh route already does, not a
  // separate resolution path invented just for this.
  //
  // monad_proxy.lua rewrites the outbound request URI to $monad_proxy_tail
  // verbatim (defaulting to "/" if empty) — must be set to "/nrp" itself,
  // not left blank, or the monad receives "/" instead of the path its own
  // WS handler actually listens on.
  const nrpLocation = `
    location = /nrp {
        set $monad_proxy_name "netget";
        set $monad_proxy_tail "/nrp";
        set $monad_proxy_target "";
        rewrite_by_lua_file lua/handlers/monad_proxy.lua;
        proxy_pass $monad_proxy_target;
${proxyHeaders}
        proxy_set_header X-NetGet-App-Kind app;
        proxy_set_header X-NetGet-Monad $monad_proxy_name;${meshProxyErrorHandling}
    }
`;

  // Per-app dev↔dist toggle route — generic, works immediately for any
  // registered app with zero per-app config, since netget_app.conf is only
  // ever regenerated on an explicit CLI action (frontend-mode, app-frontend-mode,
  // `netget init`), never automatically when an app registers. Placed BEFORE
  // appMeshLocations's /apps/:name proxy regex in the same server blocks —
  // nginx picks among competing regex locations by first match in file
  // order (not specificity), so this always wins for the __frontend-mode
  // path regardless of whether the app is currently proxied live or (once
  // getAppFrontendDistLocations() below adds its own more-specific
  // exact-match override for that case) served from a static dist.
  const appFrontendModeLocation = `
    location ~ ^/apps/([^/]+)/__frontend-mode$ {
        if ($request_method = OPTIONS) { return 204; }
        set $apps_action frontend_mode;
        set $apps_target $1;
        content_by_lua_file lua/handlers/apps.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }
`;
  const appFrontendDistLocations = getAppFrontendDistLocations();

  // The local.netget/127.0.0.1/localhost control-plane block proxies its own
  // panel to the Vite dev server (devProxyTarget). When that dev server isn't
  // running — e.g. after a reboot/sleep, before `npm run dev` has been
  // started again — nginx would otherwise return a bare, unbranded 502.
  // Reuses the same State 4 (SERVICE_UNAVAILABLE) GatewayStatus.html template
  // as @mesh_gateway_error / @gateway_service_unavailable, so every routing
  // path in netget shows one consistent, editable troubleshooting page
  // instead of raw OpenResty output. Only wired into rootLocation (the
  // document the browser actually navigates to) — the branded page is
  // self-contained (no external assets), so asset requests failing the same
  // way is a non-issue in that failure state.
  const netgetPanelErrorLocation = `
    location @netget_panel_unavailable {
        internal;
        default_type 'text/html; charset=utf-8';
        content_by_lua_block {
            local host = string.lower(ngx.var.host or ""):gsub(":%d+$", "")
            local body = _G.render_gateway_status and _G.render_gateway_status(4, host, "${devProxyTarget}", true)
            if body then
                ngx.status = ngx.HTTP_SERVICE_UNAVAILABLE
                ngx.say(body)
            else
                ngx.exit(ngx.HTTP_SERVICE_UNAVAILABLE)
            end
        }
    }`;
  const netgetPanelErrorHandling = `
        proxy_intercept_errors on;
        error_page 502 503 504 = @netget_panel_unavailable;`;

  // Declares the nginx var surface_proxy.lua fills with the winning candidate's
  // identity_hash (trust-tier-aware reduction — see surface_proxy.lua's
  // TRUST_RANK). Exposed as a response header so callers can observe which
  // monad identity actually answered, instead of that being silent.
  const meshIdentityVar = `set $surface_proxy_identity "";`;
  const meshIdentityHeader = `add_header X-NetGet-Identity $surface_proxy_identity always;`;

  const rootLocation = isDevFrontend
    ? `
    # Root SPA proxied to React/Vite dev server
    location / {
        if ($request_method = OPTIONS) { return 204; }
        proxy_pass ${devProxyTarget};
${proxyHeaders}
${netgetPanelErrorHandling}
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }
`
    : `
    # Root SPA served from selected Main Server UI dist. index.html is
    # deliberately never cached — it's the one file whose content decides
    # which hashed asset filenames get loaded next; a stale cached copy of
    # THIS specific file (not /assets/ below, already long-cached with
    # immutable + expires 365d) is what makes a browser show an old build
    # after a redeploy, silently, with no error to explain why.
    location / {
        if ($request_method = OPTIONS) { return 204; }
        root ${distRoot};
        index index.html;
        try_files $uri $uri/ /index.html;
        add_header 'Cache-Control' 'no-cache' always;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }
`;

  const viteAssetLocation = isDevFrontend
    ? `
    # Vite dev/HMR and static files from dev server
    location ~* ^/(assets/|@vite|@react-refresh|src/|node_modules/|.*\\.(css|js|map|png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf|eot)$) {
        if ($request_method = OPTIONS) { return 204; }
        proxy_pass ${devProxyTarget};
${proxyHeaders}
        access_log off;
    }
`
    : `
    # Vite hashed assets
    location /assets/ {
        if ($request_method = OPTIONS) { return 204; }
        root ${distRoot};
        try_files $uri =404;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
        add_header 'Cache-Control' 'public, max-age=31536000, immutable';
        expires 365d;
    }

    # Serve static assets (CSS, JS, images).
    # NOT under /apps/: a regex location wins over a later regex location by file order, so without the lookahead
    # /apps/<name>/assets/app.js was answered from this root (404) and never reached the app's monad. An app served
    # by its monad under /apps/<name>/ keeps its own files.
    location ~* ^(?!/apps/).+\\.(css|js|png|jpg|jpeg|gif|ico|svg|woff|woff2|ttf|eot)$ {
        root ${distRoot};
        expires 1h;
        add_header Cache-Control "public, max-age=3600";
        add_header Access-Control-Allow-Origin "*";
        add_header Content-Security-Policy "default-src 'self'; img-src 'self' data: blob: http: https:;";
        access_log off;
    }
`;
    
  const machineHostname      = (() => { const h = os.hostname(); return h.endsWith('.local') ? h : `${h}.local`; })();
  const machineHostnameLower = machineHostname.toLowerCase();
  // Escape dots for PCRE regex in nginx server_name  (e.g. "suis-macbook-air\.local")
  const machineHostnameRegex = machineHostnameLower.replace(/\./g, '\\.');

  // Resolve public and local IPs from xConfig so nginx server_name covers all
  // Main Server entry points — hostname, local IP, and public IP serve the dashboard.
  const xConfigData = (() => {
    try {
      const p = path.join(xConfig, 'xConfig.json');
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch { /* ignore */ }
    return {};
  })();
  const publicIP = String(xConfigData.publicIP || '').trim();
  const localIP  = String(xConfigData.localIP  || '').trim();
  const mainServerName = String(xConfigData.mainServerName || '').trim().toLowerCase();
  // Where the gateway's own API answers (/setup/*, /domains, /admin-session/*,
  // /main-server-namespace, ...). By default the standalone backend on :3000;
  // when the gateway is mounted in a monad (src/gateway/monadModule.mjs) it is
  // that monad's origin -- `netget gateway-adopt <monad>` writes it here.
  const gatewayUpstream = resolveGatewayUpstream(xConfigData);

  // Extra server_name tokens for the Main Server dashboard block (IPs, if known).
  const extraServerNames = [localIP, publicIP]
    .filter(ip => ip && ip !== '127.0.0.1' && ip !== '::1')
    .join(' ');

  // ─── Shared vendor assets (React UMD) — served by mesh, never reach the monad ──
  // Resolve paths relative to all.this root (6 levels up from this file's directory).
  const allThisRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../../../');
  const reactUmdDir = path.join(allThisRoot, 'packages/GUI/npm/node_modules/react/umd').replaceAll('\\', '/');
  const reactDomUmdDir = path.join(allThisRoot, 'packages/GUI/npm/node_modules/react-dom/umd').replaceAll('\\', '/');
  const namespaceSurfaceRoot = path
    .join(allThisRoot, 'modules/netget/Typescript/assets/namespace-surface')
    .replaceAll('\\', '/');
  const namespaceSurfaceAssetsDir = path.join(namespaceSurfaceRoot, 'assets').replaceAll('\\', '/');
  const vendorLocations = fs.existsSync(reactUmdDir) ? `
    # Vendor assets — mesh intercepts, monad never sees these requests
    location /vendor/react/ {
        alias ${reactUmdDir}/;
        expires 1d;
        add_header Cache-Control "public, max-age=86400";
        add_header Access-Control-Allow-Origin "*";
        access_log off;
    }

    location /vendor/react-dom/ {
        alias ${reactDomUmdDir}/;
        expires 1d;
        add_header Cache-Control "public, max-age=86400";
        add_header Access-Control-Allow-Origin "*";
        access_log off;
    }
` : '';
  const namespaceAssetLocations = fs.existsSync(namespaceSurfaceAssetsDir) ? `
    # Namespace surface assets — served locally in development, never proxied to monad
    location /ns-assets/ {
        alias ${namespaceSurfaceAssetsDir}/;
        expires -1;
        add_header Cache-Control "no-store";
        add_header Access-Control-Allow-Origin "*";
        access_log off;
    }
` : '';

  // ─── Apps of the tree, by path (docs/AppsInTheTree.md step 5, lua/lib/app_tree.lua) ─────────────────────────────────
  // `<root>/apps/<name>/` and `<handle>.<root>/apps/<name>/`: the handler of the block (surface_proxy.lua, monad_proxy.lua)
  // asks the gateway's API what the tree says through an internal subrequest, and serves the file of the live release
  // from an internal location over sitesDir, or goes on as before when the path is not an app of the tree. Turned on per
  // block with $netget_app_tree: the `*.localhost` block and the admin block (localhost / 127.0.0.1) only.
  // proxy_pass carries variables here, so its host must be a literal address (no resolver): `localhost` -> 127.0.0.1.
  const appTreeUpstream = gatewayUpstream.replace(/^http:\/\/localhost:/, 'http://127.0.0.1:');
  // The sites folder as it really is (macOS: /var -> /private/var), so nginx's own symlink check below starts exactly at
  // it: the folder is the operator's and trusted; nothing below it (an owner, an app, a release, a file) may be a
  // symlink. The same rule the decision applies (appTree.ts physicallyBelow, appResolve.ts fileInRelease), enforced again
  // when nginx opens the file, so a folder swapped after the decision is not followed either.
  const appTreeSitesDir = (() => {
    const dir = sitesDir(xConfig);
    try { return fs.realpathSync(dir); } catch { return dir; }
  })().replaceAll('\\', '/');
  const appTreeLocations = `
    # Apps of the tree, by path (lib/app_tree.lua): what the tree declares under /apps/<name>, /sites/<name>.
    set $netget_app_tree 1;
    location = /__netget_app_resolve {
        internal;
        proxy_pass ${appTreeUpstream}/__netget/app-resolve$is_args$args;
        proxy_set_header Host $host;
        proxy_set_header X-Monad-Internal-Token "";
        proxy_pass_request_body off;
        proxy_set_header Content-Length "";
        proxy_connect_timeout 2s;
        proxy_read_timeout 5s;
    }
    location ^~ /__netget_sites/ {
        internal;
        alias ${appTreeSitesDir}/;
        disable_symlinks on from=${appTreeSitesDir};
        add_header Cache-Control "no-cache" always;
    }
`;
  // In the admin block /apps/<name> already reaches monad_proxy.lua (which asks first); /sites/<name> has no other meaning
  // there, so a site the tree does not serve is a plain 404.
  // On the admin block, /apps/<name> is also a monad's door. The names of this installation's doors are the tree's to
  // leave alone, whatever the state of the gateway's API (src/runtime/appDoors.ts): the gateway's own monad, written
  // here, and the signed monad catalog, read by lib/app_tree.lua on each request.
  const ownDoor = doorName(getMonadName());
  const appTreeAdminSitesLocation = `
    set $netget_app_doors "${ownDoor}";
    location ~ ^/sites/[^/]+ {
        rewrite_by_lua_block {
            local ok, app_tree = pcall(require, "lib.app_tree")
            if not (ok and app_tree.handle()) then return ngx.exit(404) end
        }
    }
`;

  // ─── PWA (GRO-50, manifest option A) ───────────────────────────────────────────────────────────────────────────────
  // The door's web app manifest is named after the namespace its Host stands for (src/gateway/webManifest.mjs), so it is
  // built by the gateway's API, not shipped in the dist: an exact location, because without it location / (try_files)
  // answered /manifest.webmanifest with index.html. When the API does not answer (down, refused, 5xx), nginx serves the
  // generic manifest the front's build ships (pwa/manifest.fallback.webmanifest, from this.gui's PWA kit), so installing
  // never breaks on a dead backend. /sw.js is the kit's service worker: from the root, never cached by the browser (a new
  // build must replace it), scope "/". The icons (/pwa/*.png, /pwa/icon.svg) are ordinary build files (regex below).
  const pwaManifestFallbackPath = '/pwa/manifest.fallback.webmanifest';
  const pwaLocations = `
    # PWA: the door's manifest, named after its namespace (gateway API), else the build's generic one.
    location = /manifest.webmanifest {
        proxy_pass ${gatewayUpstream}/manifest.webmanifest;
${proxyHeaders}
        proxy_connect_timeout 2s;
        proxy_read_timeout 5s;
        proxy_intercept_errors on;
        error_page 404 500 502 503 504 = @pwa_manifest_fallback;
    }

    location @pwa_manifest_fallback {
        root ${distRoot};
        types { }
        default_type application/manifest+json;
        add_header Cache-Control "no-cache" always;
        try_files ${pwaManifestFallbackPath} =404;
    }
${isDevFrontend ? '' : `
    # PWA: the service worker, from the root of the build, revalidated on every load.
    location = /sw.js {
        root ${distRoot};
        try_files $uri =404;
        add_header Cache-Control "no-cache" always;
        add_header Service-Worker-Allowed "/" always;
    }
`}`;

  const mainServerLocations = `
${doorEntryServerDirectives}${rootLocation}
${pwaLocations}
${isDevFrontend ? netgetPanelErrorLocation : ''}

    # Networks API -- networks.lua itself owns authorization (is_local_request()
    # for reads, middleware/me_sig.lua + has_capability() for the POST/PUT/
    # DELETE mutations), NOT limit_except: confirmed live 2026-10-03 (same
    # audit as the catalog/apps-registry fixes) that limit_except breaks
    # content_by_lua_file for any method outside its own GET/HEAD/OPTIONS
    # list even when the peer is allowed -- the exact bug fixed on
    # /openresty-restart etc. This location also found with ZERO handler-side
    # auth at all (unlike openresty.lua/dev_server.lua, which at least had
    # is_local_request()) -- networks.lua relied entirely on the broken
    # limit_except. $NETGET_LUA_DIR lets networks.lua loadfile() me_sig.lua
    # itself (Lua can't read the TS-side layout.luaDir the generator used for
    # /domains/metadata's own inline access_by_lua_block); see that file's
    # own comment for why this must be a fresh loadfile()() per request, not
    # require() (require() would cache and skip verification after the
    # first call in a worker). try_files below still shadows this handler
    # entirely for now (a separate, already-flagged bug) -- protecting the
    # handler FIRST, before that routing bug is fixed, is deliberate: fixing
    # the routing first would have made an unauthorized handler reachable.
    location /networks {
        set $NETGET_LUA_DIR "${layout.luaDir}";
        if ($request_method = OPTIONS) { return 204; }
        content_by_lua_file lua/handlers/networks.lua;
        try_files $uri $uri/ /index.html;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization, X-Me-Proof' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    # Deploy API
    location /deploy {
        if ($request_method = OPTIONS) { return 204; }
        content_by_lua_file lua/handlers/deploy.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }


    # Static assets (legacy path)
    location /media/ {
        if ($request_method = OPTIONS) { return 204; }
        root ${distRoot};
        try_files $uri $uri/ /index.html;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
        expires 30d;
    }

${viteAssetLocation}

    # Auth — stateless per-request Ed25519 (X-Me-Proof). No JWT, no cookie.
    # me_sig.lua verifies the proof and sets ngx.ctx.me_identity before auth.lua runs.
    location /check-auth {
        if ($request_method = OPTIONS) { return 204; }
        access_by_lua_file  lua/middleware/me_sig.lua;
        set $auth_action check_auth;
        content_by_lua_file lua/handlers/auth.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    location /logout {
        if ($request_method = OPTIONS) { return 204; }
        set $auth_action logout;
        content_by_lua_file lua/handlers/auth.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    # .me challenge — GET → { nonce } (one-time 120s nonce for Ed25519 sign)
    location /me/challenge {
        if ($request_method = OPTIONS) { return 204; }
        set $auth_action challenge;
        content_by_lua_file lua/handlers/auth.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    # .me identity auth — POST { proof } (Ed25519 challenge-response) or { identityHash } (legacy hash fallback)
    location /me/auth {
        if ($request_method = OPTIONS) { return 204; }
        set $auth_action me_auth;
        content_by_lua_file lua/handlers/auth.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    # .me physical hostname — browser resolves namespace anchor from here
    location /me/gateway {
        if ($request_method = OPTIONS) { return 204; }
        set $auth_action gateway_info;
        content_by_lua_file lua/handlers/auth.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type' always;
    }

    # .me claim — POST { proof, username } → register identity on this gateway
    location /me/claim {
        if ($request_method = OPTIONS) { return 204; }
        content_by_lua_file lua/handlers/claim_identity.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    # Internal bridge used only by claim_identity.lua after it has verified
    # the signed .me proof. The state mutation itself lives in the Node
    # backend so GatewayClaimsManager can write the semantic ledger first and
    # materialize gateway-claims.json afterwards. This endpoint is not public.
    location = /__netget/internal/gateway-claim {
        internal;
        proxy_pass ${gatewayUpstream}/__gateway/claim;
        proxy_set_header Content-Type application/json;
        proxy_set_header X-NetGet-Internal claim_identity.lua;
    }

    # .me claims list — GET → { claimed, owner, admins } with usernames
    location /me/claims {
        if ($request_method = OPTIONS) { return 204; }
        set $auth_action gateway_claims;
        content_by_lua_file lua/handlers/auth.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type' always;
    }

    # Logs -- read access to real server/nginx logs (remote_addr, full
    # request line INCLUDING query string, referer, user-agent). Found live
    # 2026-10-03: this was gated only by operator_access.is_loopback()
    # (logs.lua's own verify_cookie(), a stale name for the same check --
    # see that file's own comment), and this location's own CORS headers
    # reflect any Origin with credentials -- meaning a page on ANY origin
    # could both trigger a read (the same browser-mediated loopback request
    # everything else in this audit pass closes) AND actually read the
    # response back, cross-origin. "Requires loopback" is not "safe" when
    # loopback is exactly what a browser on this machine already satisfies,
    # and read-only is not low-stakes when the content is request logs.
    # $NETGET_LUA_DIR lets logs.lua loadfile() middleware/me_sig.lua itself.
    location /logs {
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Credentials' 'true' always;
            add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
            add_header 'Access-Control-Max-Age' 86400 always;
            return 204;
        }
        # Same /domains-vs-page collision (see that location's comment) —
        # /logs is also both a React Router page and a real API route.
        if ($http_sec_fetch_mode = "navigate") { rewrite ^ /index.html last; }
        set $NETGET_LUA_DIR "${layout.luaDir}";
        content_by_lua_file lua/handlers/logs.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    # .me kernel — gateway identity. ONE answer: the gateway's own route (gatewayIdentityResponse.ts),
    # not a second implementation in Lua that reported a different contract (adminCount without the owner,
    # ISO dates, its own scheme/port). CORS is the gateway's: a foreign origin is refused there, not allowed here.
    location = /gateway-identity {
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type' always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/gateway-identity;
${proxyHeaders}
        # the port THIS request arrived on, which the screens show
        proxy_set_header X-Forwarded-Port $server_port;
    }

    # OpenResty gateway control — status/restart/stop. status is read-only
    # (no sudo); restart/stop shell out through sudo (see openresty.lua).
    location = /openresty-status {
        if ($request_method = OPTIONS) { return 204; }
        set $NETGET_CLI_BIN "${netgetCliBin}";
        set $openresty_action status;
        content_by_lua_file lua/handlers/openresty.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    location = /openresty-restart {
${controlActionGate}
        set $NETGET_CLI_BIN "${netgetCliBin}";
        set $openresty_action restart;
        content_by_lua_file lua/handlers/openresty.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    location = /openresty-stop {
${controlActionGate}
        set $NETGET_CLI_BIN "${netgetCliBin}";
        set $openresty_action stop;
        content_by_lua_file lua/handlers/openresty.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    # Local GUI dev server control — status/start/stop. status is read-only
    # (no sudo, safe to poll); start/stop just manage a plain child process
    # (no sudo needed, unlike openresty-restart/stop). Powers the "Start dev
    # server" button GatewayStatus.html shows for State 4 on this panel's
    # own domain when isDevFrontend and the dev server isn't responding.
    location = /dev-server-status {
        if ($request_method = OPTIONS) { return 204; }
        set $NETGET_CLI_BIN "${netgetCliBin}";
        set $dev_server_action status;
        content_by_lua_file lua/handlers/dev_server.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    location = /dev-server-start {
${controlActionGate}
        set $NETGET_CLI_BIN "${netgetCliBin}";
        set $dev_server_action start;
        content_by_lua_file lua/handlers/dev_server.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    location = /dev-server-stop {
${controlActionGate}
        set $NETGET_CLI_BIN "${netgetCliBin}";
        set $dev_server_action stop;
        content_by_lua_file lua/handlers/dev_server.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    # Local app registry. A program (fetch, curl: no text/html in Accept) gets the registry as JSON, as before. A
    # browser navigating here gets the panel (the SPA answers /apps with the apps registered on this host).
    location = /apps {
        if ($request_method = OPTIONS) { return 204; }
        if ($http_accept ~* "text/html") { rewrite ^ /index.html last; }
        set $apps_action list;
        content_by_lua_file lua/handlers/apps.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    location = /apps/report {
        if ($request_method = OPTIONS) { return 204; }
        set $apps_action report;
        content_by_lua_file lua/handlers/apps.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    location = /apps/release {
        if ($request_method = OPTIONS) { return 204; }
        set $apps_action release;
        content_by_lua_file lua/handlers/apps.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    # restart-all's own fresh-probe fix (apps.lua's probe_monad_surface())
    # answers "is something genuinely speaking the monad protocol on this
    # port right now" -- it does NOT answer "is the caller allowed to kill
    # it" or "does netget actually administer this process." Identity and
    # permission are different questions (the same distinction the
    # capability model already draws everywhere else in this pass) --
    # confirmed live 2026-10-04 that this location still had neither: any
    # loopback-reachable caller could trigger a real sweep over whatever is
    # currently registered. $NETGET_LUA_DIR lets apps.lua loadfile()
    # me_sig.lua itself, same as the catalog fix.
    location = /apps/restart-all {
        set $NETGET_LUA_DIR "${layout.luaDir}";
        if ($request_method = OPTIONS) { return 204; }
        set $apps_action restart_all;
        content_by_lua_file lua/handlers/apps.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    # Monad catalog — name → start-command registry
    location = /apps/catalog {
        if ($request_method = OPTIONS) { return 204; }
        set $apps_action catalog_list;
        content_by_lua_file lua/handlers/apps.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    # upsert/delete/spawn are the catalog's real mutation surface -- spawn in
    # particular runs the catalog entry's own 'cmd' via io.popen (see
    # apps.lua), so writing an entry and then spawning it is, end to end, an
    # arbitrary-shell-command primitive. Confirmed live 2026-10-03 on
    # disposable infra: a simulated cross-origin request chain (Origin:
    # https://evil.example, no credentials beyond being on this machine)
    # upserted a catalog entry and spawned it, and the shell command
    # genuinely ran -- is_local_request() alone (apps.lua's own loopback
    # check, same shape as operator_access.is_loopback()) doesn't
    # distinguish a real operator from a browser on this machine that a
    # malicious page tricked into sending the request. controlActionGate
    # (same gate /openresty-restart etc. use) closes that: 405 for anything
    # but POST/OPTIONS, loopback-only, then a real X-Me-Proof. apps.lua's
    # own has_capability() checks make the actual capability decision.
    location = /apps/catalog/upsert {
${controlActionGate}
        set $apps_action catalog_upsert;
        content_by_lua_file lua/handlers/apps.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    location = /apps/catalog/delete {
${controlActionGate}
        set $apps_action catalog_delete;
        content_by_lua_file lua/handlers/apps.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

    location = /apps/catalog/spawn {
${controlActionGate}
        set $apps_action catalog_spawn;
        content_by_lua_file lua/handlers/apps.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }

${appFrontendModeLocation}
${appMeshLocations}
${nrpLocation}
${appFrontendDistLocations}
${meshGatewayErrorLocation}
${doorEntryLocation}

    # Which namespace this netget's own monad is designated as -- proxied to
    # Express (getGatewayRootNamespace() is a plain TS function, not Lua-
    # reachable), same forward-only pattern as /domains below.
    location = /main-server-namespace {
        # CORS headers ONLY on the OPTIONS branch, which nginx answers itself
        # (never reaches Express) -- the proxied GET response already carries
        # its own Access-Control-* headers from proxy.js's cors() middleware,
        # and add_header always appends on top of an upstream header of the
        # same name rather than replacing it. Duplicating them here produced
        # two Access-Control-Allow-Origin headers on every GET response,
        # which browsers treat as an invalid CORS response and reject
        # outright (confirmed live: curl saw a clean 200 with the value
        # doubled; a real fetch() failed with "Failed to fetch") -- the same
        # bug already latent on /domains and every other proxied location
        # below that repeats this pattern, not introduced here, just not
        # copied forward onto this new route.
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type' always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/main-server-namespace;
${proxyHeaders}
    }

    # The apps declared in the tree (docs/AppsInTheTree.md) -- same forward-only pattern as /main-server-namespace.
    location = /apps-tree {
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/apps-tree;
${proxyHeaders}
    }

    # The root's users and their apps (docs/AppsInTheTree.md step 6) -- same forward-only pattern.
    location = /apps-users {
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/apps-users;
${proxyHeaders}
    }

    # GatewaySetup's own claim flow (netgetSetupClient.ts ->
    # gatewaySetupSession.ts's real /setup/* routes on the Express backend,
    # backend/routes/setupSession.js) -- POST-only. Missing here entirely
    # was a real, confirmed gap: with no location matching /setup/*, these
    # requests fell through to the generic "/" static-file location below,
    # whose ngx_http_static_module rejects any non-GET/HEAD method with a
    # bare OpenResty 405 -- before Express, or even this app, ever saw the
    # request. Three exact-match blocks (matching this file's own
    # established per-route style, not a new prefix-match pattern) rather
    # than one broader location, since that's what this whole file already
    # does for every other proxied Express route.
    location = /setup/verify-code {
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type' always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/setup/verify-code;
${proxyHeaders}
    }

    location = /setup/challenge {
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type' always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/setup/challenge;
${proxyHeaders}
    }

    location = /setup/claim {
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type' always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/setup/claim;
${proxyHeaders}
    }

    # CleakerNetgetClaimView's own server-verified return-callback check
    # (verifyClaimCallback, gatewaySetupSession.ts) -- added after the
    # exact same class of gap the comment above already describes: a new
    # backend route with no matching location here falls through to the
    # static-file location's bare 405, confirmed live the same way.
    location = /setup/verify-callback {
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type' always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/setup/verify-callback;
${proxyHeaders}
    }

    # The identity agent's signed standing (me-proof/2): the agent signs a read of exactly GET /connect/check-auth at
    # this door, the page only forwards it, and the backend verifies it against the key anchored at the claim
    # (backend/routes/connect.js -> connectCheckAuth.ts). Read-only. The v1 /check-auth above is unchanged.
    location = /connect/check-auth {
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/connect/check-auth;
${proxyHeaders}
    }

    # This installation's own monads (connectLocalRuntimes.ts): the same agent-signed read, then owner or the
    # gateway:control:runtimes-read grant. Read-only; verified by the backend, never by nginx.
    location = /connect/local-runtimes {
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/connect/local-runtimes;
${proxyHeaders}
    }

    # CleakerNetgetAdminSignView's own admin re-authentication (adminSession.ts)
    # -- fetched genuinely cross-origin (Cleaker's own origin calling netget's),
    # unlike /setup/* above, so the CORS headers here are load-bearing, not
    # just OPTIONS-preflight ceremony. Same class of gap as /setup/* before it
    # was added: with no location matching these two, both POST routes fell
    # through to the generic "/" static-file location's bare 405, confirmed
    # the same way.
    location = /admin-session/challenge {
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type' always;
            return 204;
        }
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        proxy_pass ${gatewayUpstream}/admin-session/challenge;
${proxyHeaders}
    }

    location = /admin-session/verify {
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type' always;
            return 204;
        }
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        proxy_pass ${gatewayUpstream}/admin-session/verify;
${proxyHeaders}
    }

    # Slice 2 — read-only network entrypoints report.
    # See src/types/SurfaceResolution.ts for the contract. No writes here;
    # /add-domain etc. below remain the only way to change what's registered.
    location = /entrypoints {
        if ($request_method = OPTIONS) { return 204; }
        set $surface_resolution_action entrypoints;
        content_by_lua_file lua/handlers/surface_resolution.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type' always;
    }

    # Domains — kernel-backed (domainStore.ts) via the daemon, same pattern as
    # /domains/metadata below. Was content_by_lua_file into domains.lua
    # (SQLite, io.popen) until the Domain Store Split-Brain migration — see
    # docs/DomainStoreSplitBrain.md. No Lua business logic left here; verify
    # (loopback-only, enforced by nginx itself) and forward only. Response
    # shapes are unchanged from domains.lua's, so no frontend changes needed.
    location /domains {
        # /domains is both a React Router page (client-side navigation, no
        # server round-trip for the page itself) AND a real API route
        # (this app's own fetch('/domains') for row data). They collide on
        # a hard navigation — typing this URL directly, or refreshing — where
        # the browser's real HTTP request hits this location first and gets
        # raw JSON instead of the SPA shell. Sec-Fetch-Mode: navigate is set
        # by the browser only for real top-level navigations, never for a
        # fetch() call from the app's own JS, so it's a reliable signal to
        # fall through to the SPA instead of the API here — confirmed by
        # testing (this bug reproduced consistently on direct navigation).
        if ($http_sec_fetch_mode = "navigate") { rewrite ^ /index.html last; }
        # CORS headers ONLY on the OPTIONS branch — see /main-server-namespace
        # above: add_header appends onto an upstream header of the same name
        # rather than replacing it, so putting these on the proxied GET/POST
        # branch double-sends Access-Control-Allow-Origin (proxy.js's cors()
        # middleware already sets it) and browsers reject the response.
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Credentials' 'true' always;
            add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
            add_header 'Access-Control-Max-Age' 86400 always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/domains;
${proxyHeaders}
    }

    location ~ ^/domains/([^/]+)/subdomains$ {
        # CORS headers ONLY on the OPTIONS branch — see /main-server-namespace
        # above for why (duplicate Access-Control-Allow-Origin on the proxied
        # response otherwise).
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Credentials' 'true' always;
            add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
            add_header 'Access-Control-Max-Age' 86400 always;
            return 204;
        }
        proxy_pass ${gatewayUpstream};
${proxyHeaders}
    }
    location /add-domain {
${operatorOnly}
        # CORS headers ONLY on the OPTIONS branch — see /main-server-namespace
        # above for why (duplicate Access-Control-Allow-Origin on the proxied
        # response otherwise).
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Credentials' 'true' always;
            add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
            add_header 'Access-Control-Max-Age' 86400 always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/add-domain;
${proxyHeaders}
    }
    location /update-domain {
${operatorOnly}
        # CORS headers ONLY on the OPTIONS branch — see /main-server-namespace
        # above for why (duplicate Access-Control-Allow-Origin on the proxied
        # response otherwise).
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Credentials' 'true' always;
            add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
            add_header 'Access-Control-Max-Age' 86400 always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/update-domain;
${proxyHeaders}
    }
    location /delete-domain {
${operatorOnly}
        # CORS headers ONLY on the OPTIONS branch — see /main-server-namespace
        # above for why (duplicate Access-Control-Allow-Origin on the proxied
        # response otherwise).
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Credentials' 'true' always;
            add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
            add_header 'Access-Control-Max-Age' 86400 always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/delete-domain;
${proxyHeaders}
    }
    # Gateway capability model (Phase 1 prototype) — see
    # docs/GatewayCapabilityModel.md. me_sig.lua verifies the request's
    # Ed25519 proof (payload-bound: method+path+bodyHash+nonce+timestamp)
    # and sets ngx.ctx.me_identity/me_scopes; the block below bridges those
    # into nginx variables so proxy_set_header can forward them. The write
    # itself, and the capability check ("does me_scopes include
    # gateway:write:domain-metadata"), happen downstream in the daemon
    # (backend/routes/localNetget.js) — never decided here. Unlike every
    # other /domains* location above, this one has no Lua-side business
    # logic to duplicate; Lua's job stops at verify-and-forward.
    location = /domains/metadata {
${operatorOnly}
        # CORS headers ONLY on the OPTIONS branch — see /main-server-namespace
        # above for why (duplicate Access-Control-Allow-Origin on the proxied
        # response otherwise).
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Credentials' 'true' always;
            add_header 'Access-Control-Allow-Methods' 'POST, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, X-Me-Proof' always;
            add_header 'Access-Control-Max-Age' 86400 always;
            return 204;
        }
        set $me_identity "";
        set $me_scopes "[]";
        # access_by_lua_file and access_by_lua_block are the same directive
        # slot in nginx (can't declare both in one location), so this block
        # loads me_sig.lua itself instead. Must use loadfile()() here, NOT
        # dofile(): dofile() executes the chunk while still inside dofile's
        # own C call frame, and me_sig.lua's deny() path calls ngx.exit(),
        # which needs to yield — yielding across that C boundary aborts the
        # request with a reset connection ("attempt to yield across C-call
        # boundary", only ever hit when a proof is actually rejected here).
        # loadfile() only compiles and returns a function; calling that
        # function afterward is a plain Lua call with no C frame in between,
        # so ngx.exit() can yield normally — same verification behavior as
        # access_by_lua_file (used as-is by /check-auth), just invoked in a
        # way that also lets this block continue past it.
        access_by_lua_block {
            local me_sig_chunk = loadfile("${layout.luaDir}/middleware/me_sig.lua")
            me_sig_chunk()
            ngx.var.me_identity = ngx.ctx.me_identity or ""
            local cjson = require "cjson.safe"
            ngx.var.me_scopes = cjson.encode(ngx.ctx.me_scopes or {})
        }
        proxy_pass ${gatewayUpstream}/domains/metadata;
${proxyHeaders}
        proxy_set_header X-Netget-Identity $me_identity;
        proxy_set_header X-Netget-Scopes $me_scopes;
    }

    # Issues a real Let's Encrypt cert for an already-registered domain via
    # netget provision-cert (netget.cli.ts -> certbotProvision.ts). Slow --
    # a real certbot round-trip, expect tens of seconds, not milliseconds.
    location /provision-cert {
${operatorOnly}
        # CORS headers ONLY on the OPTIONS branch — see /main-server-namespace
        # above for why (duplicate Access-Control-Allow-Origin on the proxied
        # response otherwise).
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Credentials' 'true' always;
            add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
            add_header 'Access-Control-Max-Age' 86400 always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/provision-cert;
${proxyHeaders}
    }

    # Semantic Inspector: Explain / Inspect — passthrough to netget's own
    # monad (see kernel/netgetMonadProcess.ts + localNetget.js's /explain,
    # /inspect routes). Same missing-location-block bug class already found
    # for /domains, /entrypoints, /surfaces earlier this session — these two
    # were added when the routes themselves were built but never wired into
    # the production gateway config, only Vite's dev proxy.
    location /explain {
        # CORS headers ONLY on the OPTIONS branch — see /main-server-namespace
        # above for why (duplicate Access-Control-Allow-Origin on the proxied
        # response otherwise).
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Credentials' 'true' always;
            add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
            add_header 'Access-Control-Max-Age' 86400 always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/explain;
${proxyHeaders}
    }
    location /inspect {
        # CORS headers ONLY on the OPTIONS branch — see /main-server-namespace
        # above for why (duplicate Access-Control-Allow-Origin on the proxied
        # response otherwise).
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Credentials' 'true' always;
            add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
            add_header 'Access-Control-Max-Age' 86400 always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/inspect;
${proxyHeaders}
    }

    # cleaker's TopologyResolver, implemented by netget (see
    # kernel/topologyResolver.ts) — "given a namespace, which live surface
    # currently claims it" — addressed here AND at local.cleaker (see the
    # admin server_name block below) so cleaker's resolver has its own name
    # distinct from local.netget's admin/control-plane surface.
    location /cleaker/resolve {
        # CORS headers ONLY on the OPTIONS branch — see /main-server-namespace
        # above for why (duplicate Access-Control-Allow-Origin on the proxied
        # response otherwise).
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Credentials' 'true' always;
            add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
            add_header 'Access-Control-Max-Age' 86400 always;
            return 204;
        }
        proxy_pass ${gatewayUpstream}/cleaker/resolve;
${proxyHeaders}
    }

    # <handle>.local.cleaker identity resolution — /@handle path form
    # (same convention useCleakerAuth.ts already uses against the machine's
    # own hostname, and monad's own resolveChainNamespace()/
    # getAtSelectorFromPath() already parse — reused here rather than
    # inventing a subdomain-based address, which /etc/hosts can't resolve
    # for arbitrary handles: no wildcard syntax exists there, only one
    # static entry per host is possible). The bare "location /" above is a
    # static try_files block (serves index.html straight from disk), so
    # this needs its own explicit regex location to ever reach Express —
    # same reasoning as /cleaker/resolve just above.
    location ~ ^/@ {
        # CORS headers ONLY on the OPTIONS branch — see /main-server-namespace
        # above for why (duplicate Access-Control-Allow-Origin on the proxied
        # response otherwise).
        if ($request_method = OPTIONS) {
            add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
            add_header 'Access-Control-Allow-Credentials' 'true' always;
            add_header 'Access-Control-Allow-Methods' 'GET, OPTIONS' always;
            add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
            add_header 'Access-Control-Max-Age' 86400 always;
            return 204;
        }
        proxy_pass ${gatewayUpstream};
${proxyHeaders}
    }

    # Misc
    location /healthcheck {
        if ($request_method = OPTIONS) { return 204; }
        set $misc_action healthcheck;
        content_by_lua_file lua/handlers/misc.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }
    location /ip-info {
        if ($request_method = OPTIONS) { return 204; }
        set $misc_action ip_info;
        content_by_lua_file lua/handlers/misc.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }
    location /port-info {
        if ($request_method = OPTIONS) { return 204; }
        set $misc_action port_info;
        content_by_lua_file lua/handlers/misc.lua;
        add_header 'Access-Control-Allow-Origin' $netget_cors_origin always;
        add_header 'Access-Control-Allow-Credentials' 'true' always;
        add_header 'Access-Control-Allow-Methods' 'GET, POST, PUT, DELETE, OPTIONS' always;
        add_header 'Access-Control-Allow-Headers' 'Content-Type, Authorization' always;
        add_header 'Access-Control-Max-Age' 86400 always;
    }
`;

  // ─── Public domain server blocks (Let's Encrypt) ───────────────────────────
  // For each registered public domain that has a real Let's Encrypt cert on disk,
  // emit a dedicated server block on 443 with that cert. Without this, public
  // domains fall through to the first server block (mkcert/self-signed cert).
  const publicDomainBlocks = (() => {
    let domains: string[] = [];
    let staticDomains = new Set<string>();
    try {
      const mapPath = getDomainMapPath();
      if (fs.existsSync(mapPath)) {
        const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
        domains = Object.keys(map.domains || {});
        // A redirect is answered by the same default server as a static folder (it has no app behind it).
        staticDomains = new Set(domains.filter((d) => map.domains[d]?.type === 'static' || map.domains[d]?.type === 'redirect'));
      }
    } catch { /* ignore */ }

    const registered = new Set(domains);
    return domains.map(domain => {
      // A static folder is served by the main conf's default server (its Lua reads the folder from domain-map.json and
      // picks the certificate by SNI). The block below would send it to surface_proxy.lua, which answers only monads, so
      // the site would get "no content" instead of its files.
      if (staticDomains.has(domain)) return '';
      const letsencryptLiveRoot = letsEncryptLiveRoot();
      const liveDir = path.join(letsencryptLiveRoot, domain);
      const certPath = path.join(liveDir, 'fullchain.pem');
      const keyPath = path.join(liveDir, 'privkey.pem');
      if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) return '';
      const isMainServerDomain = !!mainServerName && domain.toLowerCase() === mainServerName;
      const domainLocations = isMainServerDomain
        ? mainServerLocations
        : `
${vendorLocations}
${namespaceAssetLocations}
    location / {
        # No OPTIONS short-circuit here: a preflight goes to the monad like any other request, and the monad's own CORS
        # answers it. A bare "return 204" (no Access-Control-* headers) made every cross-origin call a browser makes to a
        # namespace fail its preflight (a claim from another site ended as NETWORK_ERROR), while the monad allows it.
        set $surface_proxy_target "";
        ${meshIdentityVar}
        rewrite_by_lua_file lua/handlers/surface_proxy.lua;
        proxy_pass $surface_proxy_target;
${proxyHeaders}
        add_header Vary "Accept" always;
        add_header Cache-Control $netget_default_cache_control always;
        ${meshIdentityHeader}
        proxy_set_header X-NetGet-Surface $host;
        proxy_set_header X-Forwarded-Host $host;${meshProxyErrorHandling}
    }
${meshGatewayErrorLocation}`;

      const domainDescription = isMainServerDomain
        ? 'Main Server dashboard with a public certificate.'
        : 'registered public domain with a public certificate.';

      return `
# ─── Public Domain (Let's Encrypt) ─────────────────────────────────────────────
# ${domain} → ${domainDescription}
server {
    listen 80;
    listen [::]:80;
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name ${serverNamesFor(domain, registered)};
${doorDeny}
    client_max_body_size 500M;
    ssl_certificate     ${certPath};
    ssl_certificate_key ${keyPath};

    set $NETGET_DATA_DIR ${xConfig};
    set $NETGET_CLI_BIN "${netgetCliBin}";
    set $netget_logs_path ${layout.logDir};
    access_log ${layout.logDir}/netget_access.log netget_access;
    error_log  ${layout.logDir}/netget_error.log warn;

    # ACME HTTP-01 for this domain: certbot's webroot (getAcmeWebroot() = <data dir>/html), answered before any location of
    # the app. Without it the app's try_files answered the challenge with its index.html and Let's Encrypt refused
    # ("reader size limit exceeded"): netget.site's renewal failed from 2026-10-31 until a manual renewal on 2026-11-09.
    location ^~ /.well-known/acme-challenge/ {
        root ${xConfig}/html;
        default_type "text/plain";
        try_files $uri =404;
        access_log off;
    }
${domainLocations}
}
`;
    }).join('');
  })();

  // ─── NRP server blocks ─────────────────────────────────────────────────────
  //
  // NRP namespace tree for this machine:
  //   ${machineHostnameLower}              ← the monad itself (machine substrate)
  //   {handle}.${machineHostnameLower}     ← human identity namespace on this monad
  //     me://handle.${machineHostnameLower}[selector]/path
  //
  // Two server blocks:
  //   1. Monad root  — ${machineHostnameLower} (bare)
  //      surface_proxy.lua → app whose namespace/hostname matches
  //   2. NRP handles — {handle}.${machineHostnameLower}
  //      surface_proxy.lua → registered monad; the monad resolves namespace
  //      semantics from the forwarded Host header.

  // Block 1: monad root (bare hostname)
  const namespaceSurfaceBlock = `
# ─── NRP Monad Root ───────────────────────────────────────────────────────────
# ${machineHostnameLower} = the monad itself.
# Everything goes to the monad — it decides HTML vs JSON from Accept header.
server {
${listenLines}
    server_name ${machineHostnameLower};
${doorDeny}
    client_max_body_size 500M;
${sslDirectives}${forceHttpsRedirect}
    set $NETGET_DATA_DIR ${xConfig};
    set $NETGET_CLI_BIN "${netgetCliBin}";
    access_log ${layout.logDir}/netget_access.log netget_access;
    error_log  ${layout.logDir}/netget_error.log warn;
${vendorLocations}
${namespaceAssetLocations}
${appFrontendModeLocation}
${appMeshLocations}
${appFrontendDistLocations}
    location / {
        # No OPTIONS short-circuit here: a preflight goes to the monad like any other request, and the monad's own CORS
        # answers it. A bare "return 204" (no Access-Control-* headers) made every cross-origin call a browser makes to a
        # namespace fail its preflight (a claim from another site ended as NETWORK_ERROR), while the monad allows it.
        set $surface_proxy_target "";
        ${meshIdentityVar}
        rewrite_by_lua_file lua/handlers/surface_proxy.lua;
        proxy_pass $surface_proxy_target;
${proxyHeaders}
        add_header Vary "Accept" always;
        add_header Cache-Control $netget_default_cache_control always;
        ${meshIdentityHeader}
        proxy_set_header X-NetGet-Surface $host;
        proxy_set_header X-Forwarded-Host $host;${meshProxyErrorHandling}
    }
${meshGatewayErrorLocation}
}
`;

  // Block 2: NRP handle surface  — {handle}.${machineHostnameLower}
  // The regex server_name captures the handle label into $nrp_handle.
  // Current binding sends handle hosts through surface_proxy.lua. There is no
  // separate nrp_handle.lua handler in the shipped OpenResty handlers.
  const nrpHandleBlock = `
# ─── NRP Handle Surface ───────────────────────────────────────────────────────
# {handle}.${machineHostnameLower} → same monad, namespace resolved from Host header.
# The monad handles HTML vs JSON from Accept. No static SPA split.
server {
${listenLines}
    server_name ~^(?<nrp_handle>[^.]+)\\.${machineHostnameRegex}$;
${doorDeny}
    client_max_body_size 500M;
${sslDirectives}${forceHttpsRedirect}
    set $NETGET_DATA_DIR ${xConfig};
    set $NETGET_CLI_BIN "${netgetCliBin}";
    access_log ${layout.logDir}/netget_access.log netget_access;
    error_log  ${layout.logDir}/netget_error.log warn;
${vendorLocations}
${namespaceAssetLocations}

    location / {
        # No OPTIONS short-circuit here: a preflight goes to the monad like any other request, and the monad's own CORS
        # answers it. A bare "return 204" (no Access-Control-* headers) made every cross-origin call a browser makes to a
        # namespace fail its preflight (a claim from another site ended as NETWORK_ERROR), while the monad allows it.
        set $surface_proxy_target "";
        ${meshIdentityVar}
        rewrite_by_lua_file lua/handlers/surface_proxy.lua;
        proxy_pass $surface_proxy_target;
${proxyHeaders}
        add_header Vary "Accept" always;
        add_header Cache-Control $netget_default_cache_control always;
        ${meshIdentityHeader}${meshProxyErrorHandling}
    }
${meshGatewayErrorLocation}
}
`;

  // Block 3: named spaces under localhost -- <name>.localhost (docs/NamedSpaces.md).
  // An address is not an existence and not a claim. surface_proxy.lua decides: (1) a route the operator DECLARED, else
  // (2) the monad that IS the nearest enclosing root attends the address with its full context (the Host is passed on
  // unchanged), else (3) a neutral "no content available". Never the admin block (an exact name, below), never the root's
  // own surface in place of the address. Loopback peers only: a name under .localhost means "on this machine". Port 80
  // only and no https redirect: the machine's certificate does not carry *.localhost, so a redirect would end in a name
  // mismatch; issuing one that does is a separate, explicit step.
  const localhostNamedSpaceBlock = `
# ─── Named spaces under localhost ──────────────────────────────────────────
# <name>.localhost → a declared route, else the monad that IS the root of the address, else "no content available".
# Loopback peers only. Visiting creates nothing.
server {
    listen 80;
    listen [::]:80;
    server_name *.localhost;
${doorDeny}
    client_max_body_size 500M;
    allow 127.0.0.1;
    allow ::1;
    deny all;

    set $NETGET_DATA_DIR ${xConfig};
    set $NETGET_CLI_BIN "${netgetCliBin}";
    access_log ${layout.logDir}/netget_access.log netget_access;
    error_log  ${layout.logDir}/netget_error.log warn;
${vendorLocations}
${namespaceAssetLocations}
${appTreeLocations}
    location / {
        # No OPTIONS short-circuit here: a preflight goes to the monad like any other request, and the monad's own CORS
        # answers it. A bare "return 204" (no Access-Control-* headers) made every cross-origin call a browser makes to a
        # namespace fail its preflight (a claim from another site ended as NETWORK_ERROR), while the monad allows it.
        set $surface_proxy_target "";
        ${meshIdentityVar}
        rewrite_by_lua_file lua/handlers/surface_proxy.lua;
        proxy_pass $surface_proxy_target;
${proxyHeaders}
        add_header Vary "Accept" always;
        add_header Cache-Control $netget_default_cache_control always;
        ${meshIdentityHeader}${meshProxyErrorHandling}
    }
${meshGatewayErrorLocation}
}
`;

  return `
# netget_app.conf (generated)
# -----------------------------------------------------------
# Generated by setNginxConfigRoutes.ts - do not edit by hand in conf.d
# NRP namespace tree:
#   ${machineHostnameLower}              → monad root (surface_proxy.lua → registered monad)
#   {handle}.${machineHostnameLower}     → handle namespace surface (surface_proxy.lua → registered monad)
#   <name>.localhost                     → named space: declared route, else the root's monad, else no content (loopback only)
#   localhost / 127.0.0.1                → admin/control plane (loopback alias)
#   (local.netget/local.host/local.cleaker/${machineHostnameLower.replace(/\.local$/, '')}.netget
#    retired 2026-10-06 — the three local.* names were each their own browser
#    origin serving the identical static bundle, silently diverging in
#    theme/role/session state door to door; the LAN .netget alias never
#    actually resolved on this machine, confirmed live, dead in practice.
#    localhost/127.0.0.1 are the only loopback admin entries left.)

lua_shared_dict gateway_nonces  1m;

log_format netget_access '$remote_addr - - [$time_local] "$request" $status $body_bytes_sent "$http_referer" "$http_user_agent"';
    # A response that already carries a Cache-Control from the gateway keeps it (the front end's hashed assets are
    # immutable, its fixed-name files no-cache); only a response with none is marked no-store. An unconditional
    # add_header Cache-Control "no-store" put a second, contradictory value on every hashed asset, and browsers obey
    # no-store: the 2.4 MB script and the 5 MB icon font were downloaded again on every page load. (add_header with an
    # empty value adds nothing.)
    map $upstream_http_cache_control $netget_default_cache_control {
        default "";
        ""      "no-store";
    }

    # Which origins may read these answers: corsOriginMapBlock() (docs/MachineAndNamespace.md §3).
${corsOriginMapBlock({ hostNames: [machineHostnameLower, localIP, publicIP], extraOrigins: xConfigData.corsOrigins })}

${namespaceSurfaceBlock}
${nrpHandleBlock}
${localhostNamedSpaceBlock}
${publicDomainBlocks}

server {
${listenLines}
    # The LAN ${machineHostnameLower.replace(/\.local$/, '')}.netget alias retired alongside
    # local.netget/local.host/local.cleaker (2026-10-06): confirmed live it
    # never actually resolved on this machine (no /etc/hosts entry, not an
    # mDNS .local name, .netget is not a real TLD) -- dead in practice, not
    # just redundant. localhost/127.0.0.1 are the only loopback admin
    # entries left; neither needs any resolution mechanism to work.
    server_name localhost 127.0.0.1${extraServerNames ? ' ' + extraServerNames : ''};
${doorDeny}
    client_max_body_size 500M;
${sslDirectives}
    set $NETGET_DATA_DIR ${xConfig};
    set $NETGET_CLI_BIN "${netgetCliBin}";
    set $netget_logs_path ${layout.logDir};
    access_log ${layout.logDir}/netget_access.log netget_access;
    error_log  ${layout.logDir}/netget_error.log warn;
${appTreeLocations}${appTreeAdminSitesLocation}
${mainServerLocations}

}
`;
}
