import inquirer from 'inquirer';
import fs from 'fs';
import os from 'os';
import path from 'path';
import chalk from 'chalk';
import { fileURLToPath } from 'url';
import { handlePermission } from '../../utils/handlePermissions.ts';
import { getNetgetDataDir } from '../../../utils/netgetPaths.js';
import { detectOpenRestyLayout, type OpenRestyLayout } from './platformDetect.ts';
import { MKCERT_CERT_PATH, MKCERT_KEY_PATH } from '../Domains/SSL/mkcert/mkcert.ts';
import { doorDenyRules } from './doorDenyRules.ts';

/**
 * Builds the nginx.conf content for the detected platform layout.
 * @memberof module:NetGetX.OpenResty
 */
export function buildNginxConfigContent(layout: OpenRestyLayout = detectOpenRestyLayout()): string {
    const xConfig = getNetgetDataDir();
    // The default servers get the same door deny rules as every netget_app.conf block (doorDenyRules.ts): the 443 one
    // proxies a domain-map route of type server/proxy to its target -- `app:<name>` resolves to the app's registered
    // port, which for a monad IS the monad -- so a domain pointed at a monad would otherwise reach its control routes.
    const doorDeny = doorDenyRules('        ');
    // A domain-map route of type redirect (routeTargets.ts: target is https://<host>, nothing else) answers the same on
    // :80 and :443, with the request's own path and query. The target is checked again here: the map is a file, and a
    // file is not an authority. Exact host only on :80 (a wildcard is a :443 route like any other).
    const redirectLua = (route: string) => `
                    local rt = ${route}.target
                    if type(rt) ~= "string" or not rt:match("^https://[%w%.%-]+$") then
                        ngx.exit(ngx.HTTP_NOT_FOUND)
                        return
                    end
                    return ngx.redirect(rt .. ngx.var.request_uri, ngx.HTTP_MOVED_TEMPORARILY)`;
    const sslCertPath = MKCERT_CERT_PATH;
    const sslKeyPath  = MKCERT_KEY_PATH;
    const sqliteDatabasePath = path.join(xConfig, 'domains.db');
    const domainMapPath      = path.join(xConfig, 'runtime', 'domain-map.json');
    const domainMapVersionPath = path.join(xConfig, 'runtime', 'domain-map.version');
    const appRegistryPath = path.join(xConfig, 'runtime', 'apps.json');
    const gatewayStatusTemplatePath = path.join(fileURLToPath(new URL('../../../htmls/GatewayStatus.html', import.meta.url)));
    const noMonadTemplatePath = path.join(fileURLToPath(new URL('../../../../assets/namespace-surface/no-monad.html', import.meta.url)));

    // Assets for the State 1 .GUI landing on the default server (unknown
    // hosts such as *.localhost). Paths are resolved from this file so a
    // regenerate does not depend on a stale release tree. /ns-assets/this.gui.umd.js
    // is the current this.gui bundle (QrBadge, Layout, Theme); other /ns-assets/
    // files (styles, material symbols) come from the namespace-surface assets dir.
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const allThisRoot = path.resolve(thisDir, '../../../../../../..');
    const guiUmdPath = path.join(allThisRoot, 'packages/GUI/Typescript/dist/this.gui.umd.js');
    const reactUmdDir = path.join(allThisRoot, 'packages/GUI/Typescript/node_modules/react/umd');
    const reactDomUmdDir = path.join(allThisRoot, 'packages/GUI/Typescript/node_modules/react-dom/umd');
    const namespaceSurfaceAssetsDir = path.resolve(thisDir, '../../../../assets/namespace-surface/assets');
    // The landing for a host with no route ("<host> reaches this gateway: claim it"), on :80 (on :443 a host with no route
    // has no certificate, so the handshake fails before any page), and
    // what it reads: the domain's status (runtime/domain-status.json, written by the generator from the tree) and the
    // claim requests it records (runtime/domain-requests.json: a hint for the root's owner, never an authority).
    const landingPagePath = path.resolve(thisDir, '../../../../assets/gateway-pages/unknown-host.html');
    const domainStatusPath = path.join(xConfig, 'runtime', 'domain-status.json');
    const domainRequestsPath = path.join(xConfig, 'runtime', 'domain-requests.json');
    const posix = (value: string) => value.replaceAll('\\', '/');
    const landingAssetLocations = [
        fs.existsSync(guiUmdPath) ? `
    location = /ns-assets/this.gui.umd.js {
        alias ${posix(guiUmdPath)};
        access_log off;
        add_header Cache-Control "no-store";
    }` : '',
        fs.existsSync(namespaceSurfaceAssetsDir) ? `
    location /ns-assets/ {
        alias ${posix(namespaceSurfaceAssetsDir)}/;
        access_log off;
        add_header Cache-Control "no-store";
    }` : '',
        fs.existsSync(reactUmdDir) ? `
    location /vendor/react/ {
        alias ${posix(reactUmdDir)}/;
        expires 1d;
        access_log off;
    }` : '',
        fs.existsSync(reactDomUmdDir) ? `
    location /vendor/react-dom/ {
        alias ${posix(reactDomUmdDir)}/;
        expires 1d;
        access_log off;
    }` : '',
    ].filter(Boolean).join('\n');

    // The landing's two endpoints, on the :80 default server, for the host asked for (never a host named in the request).
    const domainStatusLocations = `
    location = /.well-known/netget/domain {
        access_log off;
        content_by_lua_block { _G.serve_domain_status() }
    }
    location = /.well-known/netget/domain/request {
        client_max_body_size 4k;
        content_by_lua_block { _G.record_domain_request() }
    }`;

    // mainServerName drives State 1 (NOT_CONFIGURED). Empty/unset → no public
    // domain has been set up yet via `netget` CLI → Main Server → Set public domain.
    let mainServerName = '';
    try {
        const xConfigPath = path.join(xConfig, 'xConfig.json');
        if (fs.existsSync(xConfigPath)) {
            const xConfigData = JSON.parse(fs.readFileSync(xConfigPath, 'utf8'));
            mainServerName = String(xConfigData.mainServerName || '').trim();
        }
    } catch { /* ignore — treat as unconfigured */ }

    const userLine = layout.userDirective ? `${layout.userDirective}\n` : '';
    const envLines = [
        'env CORS_ALLOWED_ORIGINS;',
        'env NODE_ENV;',
        'env USE_HTTPS;',
        'env NETGET_DATA_DIR;',
        'env NGINX_LOGS_PATH;',
        'env SERVER_LOG_PATH;',
        'env LOCAL_BACKEND_PORT;',
        'env AUTHORIZED_KEYS;',
        'env DEPLOY_TOKEN;'
    ].join('\n');

    return `${envLines}
${userLine}events {
    worker_connections 1024;
}

http {
    resolver    8.8.8.8 8.8.4.4 valid=300s;
    include     mime.types;
    include     ${layout.confDDir}/*.conf;

    sendfile on;
    tcp_nopush on;
    tcp_nodelay on;
    keepalive_timeout 65;
    types_hash_max_size 2048;
    default_type application/octet-stream;

    gzip on;
    gzip_disable "msie6";

    lua_shared_dict ssl_cache 10m;
    lua_package_path "${layout.luaPackagePath}";

    error_log ${layout.logDir}/error.log;
    access_log ${layout.logDir}/access.log;

    init_worker_by_lua_block {
        local cjson = require "cjson"
        local MAP_PATH     = "${domainMapPath}"
        local VERSION_PATH = "${domainMapVersionPath}"
        local GATEWAY_STATUS_TEMPLATE_PATH = "${gatewayStatusTemplatePath}"
        local NO_MONAD_TEMPLATE_PATH = "${noMonadTemplatePath}"
        local MAIN_SERVER_NAME = "${mainServerName}"
        local LANDING_PATH = "${posix(landingPagePath)}"
        local DOMAIN_STATUS_PATH = "${posix(domainStatusPath)}"
        local DOMAIN_REQUESTS_PATH = "${posix(domainRequestsPath)}"

        local function read_file(p)
            local f = io.open(p, "r")
            if not f then return nil end
            local d = f:read("*a")
            f:close()
            return d
        end

        local function load_map()
            local content = read_file(MAP_PATH)
            if not content then return end
            local ok, decoded = pcall(cjson.decode, content)
            if ok and decoded then
                _G.DOMAIN_MAP = decoded
            end
        end

        load_map()
        _G.DOMAIN_MAP_VERSION = read_file(VERSION_PATH) or ""

        -- GatewayStatus.html template: read once at init, gsub'd per request.
        _G.GATEWAY_STATUS_TEMPLATE = read_file(GATEWAY_STATUS_TEMPLATE_PATH)

        -- The landing for a host with no route: served as-is (static; it asks /.well-known/netget/domain for the rest).
        _G.LANDING_PAGE = read_file(LANDING_PATH)
        function _G.serve_landing(status)
            if not _G.LANDING_PAGE then return false end
            ngx.status = status or ngx.HTTP_OK
            ngx.header["Content-Type"] = "text/html; charset=utf-8"
            ngx.header["Cache-Control"] = "no-store"
            ngx.say(_G.LANDING_PAGE)
            return true
        end

        local function request_host()
            return (string.lower(ngx.var.host or ""):gsub(":%d+$", ""))
        end

        -- What this gateway knows about the host asked for, and what it received: read-only, about this host only.
        function _G.serve_domain_status()
            ngx.header["Content-Type"] = "application/json; charset=utf-8"
            ngx.header["Cache-Control"] = "no-store"
            local host = request_host()
            local status = nil
            local raw = read_file(DOMAIN_STATUS_PATH)
            if raw then
                local ok, decoded = pcall(cjson.decode, raw)
                if ok and type(decoded) == "table" then status = decoded end
            end
            local entry = status and type(status.domains) == "table" and status.domains[host] or nil
            local map = _G.DOMAIN_MAP
            local route = map and type(map.domains) == "table" and map.domains[host] or nil
            ngx.say(cjson.encode({
                host = host,
                received = {
                    host = ngx.var.http_host or "",
                    scheme = ngx.var.scheme,
                    port = ngx.var.server_port,
                    from = ngx.var.remote_addr,
                    at = ngx.now(),
                },
                routed = route ~= nil,
                root = status and status.root or cjson.null,
                transport = status and status.transport or cjson.null,
                updatedAt = status and status.updatedAt or cjson.null,
                domain = entry or cjson.null,
            }))
        end

        -- "Someone declared this host in their node": recorded for the host this request reached (so only for a name
        -- whose DNS already points here), one entry per host, at most 500 hosts. It grants nothing: the generator
        -- shows it only if that node really holds a signed declaration, and serving it takes the root's signature.
        function _G.record_domain_request()
            ngx.header["Content-Type"] = "application/json; charset=utf-8"
            ngx.header["Cache-Control"] = "no-store"
            if ngx.req.get_method() ~= "POST" then
                ngx.status = 405
                ngx.say('{"ok":false,"error":"METHOD"}')
                return
            end
            local host = request_host()
            if not host:match("^[a-z0-9][a-z0-9.-]*[a-z0-9]$") or not host:find(".", 1, true) or #host > 253 then
                ngx.status = ngx.HTTP_BAD_REQUEST
                ngx.say('{"ok":false,"error":"HOST"}')
                return
            end
            ngx.req.read_body()
            local raw = ngx.req.get_body_data() or ""
            local ok, body = pcall(cjson.decode, raw)
            local owner = (ok and type(body) == "table" and type(body.owner) == "string") and string.lower(body.owner) or ""
            if #owner > 253 or not owner:match("^[a-z0-9][a-z0-9.-]*[a-z0-9]$") or not owner:find(".", 1, true) then
                ngx.status = ngx.HTTP_BAD_REQUEST
                ngx.say('{"ok":false,"error":"OWNER"}')
                return
            end
            local requests = {}
            local current = read_file(DOMAIN_REQUESTS_PATH)
            if current then
                local okc, decoded = pcall(cjson.decode, current)
                if okc and type(decoded) == "table" then requests = decoded end
            end
            if not requests[host] then
                local n = 0
                for _ in pairs(requests) do n = n + 1 end
                if n >= 500 then
                    ngx.status = 429
                    ngx.say('{"ok":false,"error":"FULL"}')
                    return
                end
            end
            requests[host] = { owner = owner, at = ngx.now() }
            local tmp = DOMAIN_REQUESTS_PATH .. ".tmp"
            local f = io.open(tmp, "w")
            if not f then
                ngx.status = ngx.HTTP_SERVICE_UNAVAILABLE
                ngx.say('{"ok":false,"error":"UNWRITABLE"}')
                return
            end
            f:write(cjson.encode(requests))
            f:close()
            os.rename(tmp, DOMAIN_REQUESTS_PATH)
            ngx.say('{"ok":true}')
        end
        _G.MAIN_SERVER_NAME = MAIN_SERVER_NAME

        -- no-monad.html template (NRP namespace surface, state 5): read once at
        -- init, gsub'd per request by surface_proxy.lua when no live monad
        -- claims the requested namespace.
        _G.NO_MONAD_TEMPLATE = read_file(NO_MONAD_TEMPLATE_PATH)

        -- Renders no-monad.html with placeholders substituted via gsub.
        -- cjson.encode is used for the JS-literal placeholders so the
        -- injected window.__NETGET_DATA__ is valid JSON even when host/error
        -- contain quotes or other special characters.
        function _G.render_no_monad(host, rootspace, hint, err)
            local tpl = _G.NO_MONAD_TEMPLATE
            if not tpl then return nil end
            local out = tpl
            out = out:gsub("{{HOST}}", host or "")
            out = out:gsub("{{ROOTSPACE}}", rootspace or "")
            out = out:gsub("{{HINT}}", hint or "")
            out = out:gsub("{{ERROR}}", err or "")
            out = out:gsub("{{HOST_JSON}}", (cjson.encode(host or "")))
            out = out:gsub("{{ROOTSPACE_JSON}}", (cjson.encode(rootspace or "")))
            out = out:gsub("{{HINT_JSON}}", (cjson.encode(hint or "")))
            out = out:gsub("{{ERROR_JSON}}", (cjson.encode(err or "")))
            return out
        end

        -- Public IP: fetched once and cached for the life of the worker.
        -- Used to populate {{PUBLIC_IP}} in GatewayStatus.html states 1/2/3.
        _G.GATEWAY_PUBLIC_IP = ""
        local function fetch_public_ip(premature)
            if premature then return end
            local httpc = require("resty.http").new()
            httpc:set_timeout(3000)
            local res, err = httpc:request_uri("https://api.ipify.org", { method = "GET" })
            if res and res.status == 200 and res.body then
                _G.GATEWAY_PUBLIC_IP = (res.body or ""):gsub("%s+", "")
            end
        end
        local ok, err = ngx.timer.at(0, fetch_public_ip)
        if not ok then
            ngx.log(ngx.ERR, "public IP fetch timer failed to start: ", err)
        end

        -- Renders GatewayStatus.html for the given state (1-4) with placeholders
        -- substituted via gsub. HOST/TARGET default to "" when not applicable.
        -- show_dev_server_button is only ever passed true from
        -- setNginxConfigRoutes.ts's @netget_panel_unavailable location (this
        -- panel's own dev-proxy failure) -- not from @gateway_service_unavailable
        -- or @mesh_gateway_error, where the failing target is some arbitrary
        -- registered app/monad, not this repo's Vite dev server.
        function _G.render_gateway_status(state, host, target, show_dev_server_button)
            local tpl = _G.GATEWAY_STATUS_TEMPLATE
            if not tpl then return nil end
            local out = tpl
            out = out:gsub("{{STATE}}", tostring(state))
            out = out:gsub("{{HOST_JSON}}", (cjson.encode(host or "")))
            out = out:gsub("{{HOST}}", host or "")
            out = out:gsub("{{TARGET}}", target or "")
            out = out:gsub("{{PUBLIC_IP}}", _G.GATEWAY_PUBLIC_IP or "")
            out = out:gsub("{{MAIN_SERVER}}", _G.MAIN_SERVER_NAME or "")
            local devServerButton = ""
            if show_dev_server_button then
                devServerButton = [[<a class="button button-secondary" href="#" id="start-dev-server-button">Start dev server</a>]]
            end
            out = out:gsub("{{DEV_SERVER_BUTTON}}", devServerButton)
            return out
        end

        local function check_reload(premature)
            if premature then return end
            local v = read_file(VERSION_PATH)
            if v and v ~= _G.DOMAIN_MAP_VERSION then
                load_map()
                _G.DOMAIN_MAP_VERSION = v
            end
        end

        local ok, err = ngx.timer.every(1, check_reload)
        if not ok then
            ngx.log(ngx.ERR, "domain-map timer failed to start: ", err)
        end
    }

    server {
        listen 80 default_server;
        listen [::]:80 default_server;
        server_name _;
${doorDeny}

        root ${xConfig}/html;

        location /.well-known/acme-challenge/ {
            root ${xConfig}/html;
            try_files $uri =404;
            access_log off;
        }
${landingAssetLocations}
${domainStatusLocations}

        location / {
            # State 1 (NOT_CONFIGURED): if no public main domain has been set
            # via the netget CLI -> Main Server -> Set public domain, this default
            # server block would otherwise serve the panel's static dist/ for
            # ANY host. We special-case this: serve the GatewayStatus page
            # instead, EXCEPT for requests to local.netget/localhost/127.0.0.1,
            # which must continue to show the real panel so the CLI-driven
            # setup flow (which runs against local.netget) keeps working.
            content_by_lua_block {
                do
                    local rhost = string.lower(ngx.var.host or ""):gsub(":%d+$", "")
                    local rmap = _G.DOMAIN_MAP
                    local rroute = rmap and type(rmap.domains) == "table" and rmap.domains[rhost] or nil
                    if type(rroute) == "table" and rroute.type == "redirect" then${redirectLua('rroute')}
                    end
                    -- A declared domain that has its certificate is https: plain http goes there, same path and query.
                    -- (A domain with its own server block listens on :80 there; this is the one served by this default
                    -- server, a static site: before this it got "Not on this gateway" on http.)
                    if type(rroute) == "table" and type(rroute.ssl) == "table" and rroute.ssl.enabled == true then
                        return ngx.redirect("https://" .. rhost .. ngx.var.request_uri, ngx.HTTP_MOVED_PERMANENTLY)
                    end
                    -- A host with no route that reached this gateway (its DNS points here): the landing, where it can be
                    -- claimed. Not this gateway's own names (the panel) and not before a main domain is set (State 1).
                    if rroute == nil and rmap and type(rmap.domains) == "table" then
                        local rest = rhost:match("^[^.]+%.(.+)$")
                        if rest then rroute = rmap.domains["*." .. rest] end
                    end
                    local rlocal = rhost == "local.netget" or rhost == "localhost" or rhost == "127.0.0.1" or rhost:match("%.local$")
                    if rroute == nil and not rlocal and _G.MAIN_SERVER_NAME ~= "" and rhost ~= _G.MAIN_SERVER_NAME then
                        if _G.serve_landing(ngx.HTTP_NOT_FOUND) then return end
                    end
                end
                if _G.MAIN_SERVER_NAME == "" then
                    local host = string.lower(ngx.var.host or ""):gsub(":%d+$", "")
                    local is_local = host == "local.netget"
                        or host == "localhost"
                        or host == "127.0.0.1"
                        or host:match("%.local$")

                    if not is_local then
                        local body = _G.render_gateway_status(1, host, "")
                        if body then
                            ngx.header["Content-Type"] = "text/html; charset=utf-8"
                            ngx.say(body)
                            return
                        end
                    end
                end

                -- Fall through to serving the static panel.
                local index_path = "${xConfig}/html/index.html"
                local f = io.open(index_path, "r")
                if not f then
                    ngx.exit(ngx.HTTP_NOT_FOUND)
                    return
                end
                local content = f:read("*a")
                f:close()
                ngx.header["Content-Type"] = "text/html; charset=utf-8"
                ngx.say(content)
            }
        }

        error_page 400 401 402 403 404 405 406 407 408 409 410 411 412 413 414 415 416 417 418 421 422 423 424 425 426 428 429 431 451 500 501 502 503 504 505 506 507 508 510 511 /NetgetErrorCodeHandler.html;
        location = /NetgetErrorCodeHandler.html {
            root ${xConfig}/html;
            internal;
        }
    }

    server {
        listen 443 ssl default_server;
        listen [::]:443 ssl default_server;
        server_name _;
${doorDeny}

        ssl_certificate     ${sslCertPath};
        ssl_certificate_key ${sslKeyPath};

        set $target_url "";
        set $root "";
        set $gateway_target "";

        access_by_lua_block {
            local ssl_cache = ngx.shared.ssl_cache
            local host = ngx.var.host
            local wildcard_domain = "*." .. host:match("[^.]+%.(.+)")

            if host then
                ssl_cache:set("host", host)
                ssl_cache:set("wildcard_domain", wildcard_domain)
            end

            if not host then
                return ngx.exit(ngx.HTTP_BAD_REQUEST)
            end
        }

        ssl_certificate_by_lua_block {
            local ssl = require "ngx.ssl"

            local ok, err = ssl.clear_certs()
            if not ok then return ngx.exit(ngx.ERROR) end

            local host = ssl.server_name()
            if not host then return end

            host = string.lower(host):gsub(":%d+$", "")

            local map = _G.DOMAIN_MAP
            if not map then return end

            local route = map.domains[host]
            if not route then
                local wildcard = host:match("[^.]+%.(.+)")
                if wildcard then
                    route = map.domains["*." .. wildcard]
                end
            end
            if not route or not route.ssl or not route.ssl.enabled then
                return
            end

            local cert_path = route.ssl.cert
            local key_path  = route.ssl.key
            if not cert_path or not key_path then return end

            local function read_file(p)
                local f = io.open(p, "r")
                if not f then return nil end
                local d = f:read("*a")
                f:close()
                return d
            end

            local pem_cert = read_file(cert_path)
            if not pem_cert then return end

            local der_cert = ssl.cert_pem_to_der(pem_cert)
            if not der_cert then return ngx.exit(ngx.ERROR) end

            local ok = ssl.set_der_cert(der_cert)
            if not ok then return ngx.exit(ngx.ERROR) end

            local pem_key = read_file(key_path)
            if not pem_key then return end

            local der_key = ssl.priv_key_pem_to_der(pem_key)
            if not der_key then return ngx.exit(ngx.ERROR) end

            local ok = ssl.set_der_priv_key(der_key)
            if not ok then return ngx.exit(ngx.ERROR) end
        }

        location /domain-target {
            default_type application/json;
            content_by_lua_block {
                local sqlite = require "lsqlite3"
                local cjson = require "cjson"

                local domain = ngx.var.arg_domain or ngx.var.host
                if domain then
                    domain = domain:match("([^:]+)")
                end

                if not domain then
                    ngx.status = ngx.HTTP_BAD_REQUEST
                    ngx.say(cjson.encode({ success = false, error = "Domain not specified" }))
                    return
                end

                local db, err = sqlite.open("${sqliteDatabasePath}")
                if not db then
                    ngx.status = ngx.HTTP_INTERNAL_SERVER_ERROR
                    ngx.say(cjson.encode({ success = false, error = "Failed to open SQLite database" }))
                    return
                end

                local stmt, err = db:prepare("SELECT target FROM domains WHERE domain = ?")
                if not stmt then
                    ngx.status = ngx.HTTP_INTERNAL_SERVER_ERROR
                    ngx.say(cjson.encode({ success = false, error = "Failed to prepare SQL statement" }))
                    db:close()
                    return
                end

                local res, err = stmt:bind_values(domain)
                if not res then
                    ngx.status = ngx.HTTP_INTERNAL_SERVER_ERROR
                    ngx.say(cjson.encode({ success = false, error = "Failed to bind values to SQL statement" }))
                    stmt:finalize()
                    db:close()
                    return
                end

                res = stmt:step()
                if res == sqlite.ROW then
                    local target = stmt:get_value(0)
                    stmt:finalize()
                    db:close()
                    ngx.say(cjson.encode({ success = true, target = target }))
                else
                    stmt:finalize()
                    db:close()
                    ngx.say(cjson.encode({ success = false, target = ngx.null, message = "Domain target not found" }))
                end
            }
        }

        location / {
            content_by_lua_block {
                local host = string.lower(ngx.var.host):gsub(":%d+$", "")

                -- The main-server domain (whatever an operator sets via
                -- Main Server -> Set public domain) is netget's own
                -- loopback/panel surface: always served from netget's own
                -- static build (${xConfig}/html), the same as
                -- local.netget/localhost/127.0.0.1 — entirely independent
                -- of domain-map routing or whatever a monad behind it would
                -- otherwise decide to serve at "/". It is never proxied.
                if _G.MAIN_SERVER_NAME ~= "" and host == _G.MAIN_SERVER_NAME then
                    ngx.var.root = "${xConfig}/html"
                    ngx.exec("@dynamic_root")
                    return
                end

                local map = _G.DOMAIN_MAP
                if not map then
                    ngx.exit(ngx.HTTP_SERVICE_UNAVAILABLE)
                    return
                end

                local route = map.domains[host]

                if not route then
                    local wildcard = host:match("[^.]+%.(.+)")
                    if wildcard then
                        route = map.domains["*." .. wildcard]
                    end
                end

                if not route then
                    -- State 3 (DOMAIN_NOT_FOUND): host is not registered in
                    -- domain-map.json and is not local.netget/*.local/an IP.
                    -- Serve the GatewayStatus page with setup instructions
                    -- instead of a bare 404. (Rarely seen: a host with no route
                    -- gets no certificate, so its TLS handshake fails before
                    -- this. The claim landing is on :80.)
                    local body = _G.render_gateway_status(3, host, "")
                    if body then
                        ngx.status = ngx.HTTP_NOT_FOUND
                        ngx.header["Content-Type"] = "text/html; charset=utf-8"
                        ngx.say(body)
                        return
                    end
                    ngx.exit(ngx.HTTP_NOT_FOUND)
                    return
                end

                -- A redirect has nothing behind it to wait for: it answers before the ACME_PENDING page.
                if route.type == "redirect" then${redirectLua('route')}
                end

                -- State 2 (ACME_PENDING): domain is registered but its cert
                -- has not been provisioned yet (route.ssl.enabled == false).
                -- For plain HTTP (port 80) requests, show the "setting up
                -- HTTPS" status page instead of proxying/serving normally —
                -- the backend may not even be reachable yet, and this avoids
                -- a confusing error while Let's Encrypt issuance is pending.
                if ngx.var.server_port == "80" and route.ssl and route.ssl.enabled == false then
                    local body = _G.render_gateway_status(2, host, "")
                    if body then
                        ngx.header["Content-Type"] = "text/html; charset=utf-8"
                        ngx.say(body)
                        return
                    end
                end

                if route.type == "server" or route.type == "proxy" then
                    local target = route.target
                    if target and target:sub(1, 4) == "app:" then
                        local app_name = target:sub(5)

                        local function read_file(p)
                            local f = io.open(p, "r")
                            if not f then return nil end
                            local d = f:read("*a")
                            f:close()
                            return d
                        end

                        local cjson = require "cjson"
                        local raw = read_file("${appRegistryPath}")
                        local registry = nil
                        if raw then
                            local ok, decoded = pcall(cjson.decode, raw)
                            if ok then registry = decoded end
                        end
                        local apps = registry and registry.apps or {}
                        local now_ms = ngx.now() * 1000
                        local resolved = nil

                        -- app:<name> names an app as the registry knows it: a monad reports itself as
                        -- "monad:<name>" (and carries metadata.monadName), so the bare name, the prefixed one and the
                        -- monad's own name all mean the same app (surface_proxy.lua resolves it the same way).
                        local want = string.lower(app_name)
                        local function names_app(app)
                            local name = string.lower(tostring(app.name or ""))
                            local short = (name:gsub("^monad:", ""))
                            local meta = type(app.metadata) == "table" and app.metadata or {}
                            return name == want or short == want or string.lower(tostring(meta.monadName or "")) == want
                        end

                        local resolved_app = nil
                        for _, app in pairs(apps) do
                            if names_app(app) and app.port then
                                local ttl = tonumber(app.ttlMs) or 12000
                                local last_seen = tonumber(app.lastSeenMs) or 0
                                if now_ms - last_seen <= ttl then
                                    resolved = (app.host or "127.0.0.1") .. ":" .. tostring(app.port)
                                    resolved_app = app
                                    break
                                end
                            end
                        end

                        if not resolved then
                            ngx.status = ngx.HTTP_SERVICE_UNAVAILABLE
                            ngx.say("NetGet app is not available: " .. app_name)
                            return
                        end

                        -- A domain is one more way in to the app, not a way around what the app declared: the same
                        -- policy that /apps/<name>/ and the host door apply (enabled, visibility, network.allow*, a
                        -- guest-trust app) is applied here, on the address that connected. A domain cannot publish an
                        -- app whose policy keeps it on this machine; widening that is the operator's change of the
                        -- app's policy, not a side effect of pointing a domain at it. (The app's own writes are
                        -- authorized by the app, with a proof; this does not refuse them.) If the policy library is not
                        -- installed the answer is "no", not "allowed".
                        local okdc, dc = pcall(require, "lib.door_connections")
                        if not okdc then
                            ngx.status = ngx.HTTP_SERVICE_UNAVAILABLE
                            ngx.say("NetGet cannot apply this app's exposure policy on this gateway (policy library missing): " .. app_name)
                            return
                        end
                        local allowed, denied_status = dc.exposure_allows(resolved_app, ngx.var.remote_addr)
                        if not allowed then
                            ngx.status = denied_status or ngx.HTTP_FORBIDDEN
                            ngx.header["Content-Type"] = "application/json; charset=utf-8"
                            ngx.say('{"ok":false,"error":"app_not_exposed","message":"This app is not exposed to this address by its own policy."}')
                            return
                        end

                        target = resolved
                    end

                    if not target then
                        ngx.exit(ngx.HTTP_SERVICE_UNAVAILABLE)
                        return
                    end

                    ngx.var.target_url = "http://" .. target
                    ngx.var.gateway_target = target
                    ngx.exec("@server")
                elseif route.type == "static" then
                    local root = route.root
                    if not root or root:find("%.%.") then
                        ngx.exit(ngx.HTTP_FORBIDDEN)
                        return
                    end
                    ngx.var.root = root
                    ngx.exec("@dynamic_root")
                else
                    ngx.exit(ngx.HTTP_NOT_FOUND)
                end
            }
        }

        location @dynamic_root {
            internal;
            root $root;
            index index.html index.htm;
            try_files $uri /index.html;
        }

        location @server {
            internal;
            proxy_pass $target_url;
            proxy_http_version                 1.1;
            proxy_set_header Upgrade           $http_upgrade;
            proxy_set_header Connection        'upgrade';
            proxy_set_header Host              $host;
            proxy_cache_bypass                 $http_upgrade;
            proxy_ssl_server_name              on;
            proxy_set_header X-Real-IP         $remote_addr;
            # the real peer, replaced (not appended: a forged value is not passed on), and nothing the gateway trusts
            # from itself or its own proof reaches the service -- the same hygiene the door connections have.
            proxy_set_header X-Forwarded-For   $remote_addr;
            proxy_set_header X-Forwarded-Proto $scheme;
            proxy_set_header X-Forwarded-Host  $host;
            proxy_set_header X-Monad-Internal-Token "";
            proxy_set_header X-NetGet-Internal "";
            proxy_set_header X-NetGet-Identity "";
            proxy_set_header X-NetGet-Scopes "";
            proxy_set_header X-Me-Proof "";
            proxy_set_header X-Forwarded-Port  $server_port;
            proxy_connect_timeout              60s;
            proxy_send_timeout                 60s;
            proxy_read_timeout                 60s;

            # State 4 (SERVICE_UNAVAILABLE): host is registered with a valid
            # target, but the proxied backend is down (connection refused or
            # 502/503/504). Show the GatewayStatus page instead of a raw
            # nginx error.
            proxy_intercept_errors on;
            error_page 502 503 504 = @gateway_service_unavailable;
        }

        location @gateway_service_unavailable {
            internal;
            default_type 'text/html; charset=utf-8';
            content_by_lua_block {
                local host = string.lower(ngx.var.host or ""):gsub(":%d+$", "")
                local body = _G.render_gateway_status(4, host, ngx.var.gateway_target or "")
                if body then
                    ngx.status = ngx.HTTP_SERVICE_UNAVAILABLE
                    ngx.say(body)
                else
                    ngx.exit(ngx.HTTP_SERVICE_UNAVAILABLE)
                end
            }
        }

        location ~* \.(conf|sh|sql|env|log)$ {
            deny all;
        }

        error_page 400 401 402 403 404 405 406 407 408 409 410 411 412 413 414 415 416 417 418 421 422 423 424 425 426 428 429 431 451 500 501 502 503 504 505 506 507 508 510 511 /NetgetErrorCodeHandler.html;
        location = /NetgetErrorCodeHandler.html {
            root ${xConfig}/html;
        }
    }
}`;
}

async function writeNginxConfigContent(layout: OpenRestyLayout, content: string): Promise<void> {
    try {
        fs.mkdirSync(layout.confDDir, { recursive: true });
        fs.mkdirSync(layout.logDir, { recursive: true });
        fs.writeFileSync(layout.configFilePath, content, 'utf8');
        return;
    } catch (error: any) {
        if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
    }

    const heredocCmd = `sh -c 'mkdir -p "${layout.confDDir}" "${layout.logDir}" && tee "${layout.configFilePath}" > /dev/null <<'"'"'NGXEOF'"'"'\n${content}\nNGXEOF'`;
    await handlePermission(
        `write nginx.conf at ${layout.configFilePath}`,
        heredocCmd,
        `Run manually:\nsudo ${heredocCmd}`
    );
}

async function createNginxConfig(layout: OpenRestyLayout): Promise<void> {
    await writeNginxConfigContent(layout, buildNginxConfigContent(layout));
    console.log(chalk.green(`nginx.conf created at ${layout.configFilePath}`));
}

/**
 * Ensures the NGINX configuration file exists, creating it if missing.
 * @memberof module:NetGetX.OpenResty
 */
export const ensureNginxConfigFile = async (): Promise<void> => {
    const layout = detectOpenRestyLayout();

    if (!layout.isSupported) {
        console.log(chalk.yellow('Platform not supported for automatic nginx configuration.'));
        if (layout.installNote) console.log(chalk.gray(layout.installNote));
        return;
    }

    try {
        if (!fs.existsSync(layout.configFilePath)) {
            console.log(chalk.yellow(
                `nginx.conf not found at ${layout.configFilePath}.\n` +
                'This file is required for OpenResty to function correctly.'
            ));
            const { createConfig } = await inquirer.prompt([{
                type: 'confirm',
                name: 'createConfig',
                message: `Create nginx.conf at ${layout.configDir}?`,
                default: true,
            }]);
            if (createConfig) {
                await createNginxConfig(layout);
            }
        } else {
            console.log(chalk.green('nginx.conf already exists.'));
        }
    } catch (error: any) {
        console.error(chalk.red('Error ensuring nginx.conf:', error.message));
    }
};

/**
 * Compares the live nginx.conf against the expected template and offers to reset it.
 * @memberof module:NetGetX.OpenResty
 */
export const setNginxConfigFile = async (): Promise<void> => {
    const layout = detectOpenRestyLayout();

    if (!layout.isSupported) {
        console.log(chalk.yellow('Platform not supported for automatic nginx configuration.'));
        if (layout.installNote) console.log(chalk.gray(layout.installNote));
        return;
    }

    const expectedContent = buildNginxConfigContent(layout);
    const normalize = (s: string) => s.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();

    try {
        const actual = fs.readFileSync(layout.configFilePath, 'utf8');
        if (normalize(actual) !== normalize(expectedContent)) {
            console.log(chalk.yellow(
                `nginx.conf differs from the expected template.\n` +
                `File: ${layout.configFilePath}`
            ));
            const { reset } = await inquirer.prompt([{
                type: 'confirm',
                name: 'reset',
                message: 'Reset nginx.conf to default?',
                default: false,
            }]);
            if (reset) {
                await writeNginxConfigContent(layout, expectedContent);
                console.log(chalk.green('nginx.conf reset to default.'));
            } else {
                console.log(chalk.green('nginx.conf left unchanged.'));
            }
        } else {
            console.log(chalk.green('nginx.conf matches expected template.'));
        }
    } catch (error: any) {
        if (error.code === 'ENOENT') {
            console.log(chalk.yellow(`nginx.conf not found at ${layout.configFilePath}. Run activation to create it.`));
            return;
        }
        if (error.code === 'EACCES') {
            console.log(chalk.yellow('Permission denied reading nginx.conf. Attempting with elevated privileges...'));
            await writeNginxConfigContent(layout, expectedContent);
            return;
        }
        console.error(chalk.red('Error in setNginxConfigFile:', error.message));
        throw error;
    }
};

/**
 * Non-interactive counterpart to setNginxConfigFile(): writes nginx.conf
 * whenever it differs from the current template, no confirmation prompt.
 *
 * setNginxConfigFile()'s "offer to reset" UX makes sense for someone
 * driving the interactive menu, but `netget init` already treats every
 * other step (cert, netget_app.conf) as "always refresh so a git pull
 * takes effect" — nginx.conf was the one file with no non-interactive path
 * to pick up template changes at all, discovered when default_server and
 * the wildcard cert-lookup fallback (both landed in buildNginxConfigContent)
 * had to be hand-patched onto a live server because nothing regenerated it.
 * Returns true if the file was written (created or updated).
 */
export const syncNginxConfigFile = async (layout: OpenRestyLayout = detectOpenRestyLayout()): Promise<boolean> => {
    if (!layout.isSupported) return false;

    const expectedContent = buildNginxConfigContent(layout);
    const normalize = (s: string) => s.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();

    let actual: string | null = null;
    try {
        actual = fs.readFileSync(layout.configFilePath, 'utf8');
    } catch (error: any) {
        if (error.code !== 'ENOENT') throw error;
    }

    if (actual !== null && normalize(actual) === normalize(expectedContent)) return false;

    await writeNginxConfigContent(layout, expectedContent);
    return true;
};
