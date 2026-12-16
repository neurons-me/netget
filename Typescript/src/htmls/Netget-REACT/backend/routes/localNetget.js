/**
 * local.netget backend routes — .me kernel model
 *
 * All data comes from materialized runtime snapshots on disk.
 * No SQLite. No JWT. No re-derivation of identity.
 *
 * Trust:    nginx enforces loopback-only for local.netget — the caller IS the operator.
 * Identity: gateway-claims.json is the resolved state; we read it, never re-derive it.
 * Mesh:     apps.json is the live monad registry; we read and filter stale entries.
 */
import express from "express";
import path from "path";
import fs from "fs";
import os from "os";
import { execFile, execFileSync } from "child_process";
import { parseLogLine } from "../logParsers.js";
import {
    getDomainByName,
    registerDomain,
    updateDomain,
    updateDomainConnections,
    deleteDomain,
    sanitizeOwnerLabel,
} from "../../../../kernel/domainStore.ts";
import { readDomains, readDomain, monadTreeReader } from "../../../../runtime/domainRead.ts";
import { readAppTree, describeApps, sitesDir, readUserApps, describeUserApps, isDnsLabel } from "../../../../runtime/appTree.ts";
import { readUsersFromMonad } from "../../../../kernel/monadHttpClient.ts";
import { decideAppRequest } from "../../../../runtime/appResolve.ts";
import { readDoorReservations } from "../../../../runtime/appDoors.ts";
import { getNetgetMonadOrigin, getGatewayRootNamespace, getMonadName } from "../../../../kernel/netgetMonadProcess.ts";
import { resolveSurface } from "../../../../kernel/topologyResolver.ts";
import { loadOrCreateXConfig } from "../../../../modules/NetGetX/config/xConfig.ts";
import { GatewayClaimsManager } from "../../../../modules/NetGetX/Auth/GatewayClaimsManager.ts";
import { resolveAdminSession } from "../../../../modules/NetGetX/Auth/adminSession.ts";
import { internalHeaders } from "../../../../gateway/internalToken.ts";
import { upsertReportedApp } from "../../../../runtime/appRegistry.ts";
import { getNetgetDataDir } from "../../../../utils/netgetPaths.js";
import { buildGatewayIdentityResponse, arrivalOf, localIPv4 } from "../../../../modules/NetGetX/Auth/gatewayIdentityResponse.ts";
import { publicDomainView } from "../../../../gateway/domainsProjection.mjs";
import { publicAppView } from "../../../../gateway/appsProjection.mjs";
import net from "net";
import { describeDomain } from "../../../../runtime/domainStatus.ts";
import { doorManifestHandler } from "../../../../gateway/webManifest.mjs";

const NGINX_LOGS_PATH = process.env.NGINX_LOGS_PATH || "/usr/local/openresty/nginx/logs";

// The data directory is decided in ONE place (utils/netgetPaths.js): NETGET_DATA_DIR, else the platform's first
// writable default -- /opt/.get on Linux. This file used to carry its own `NETGET_DATA_DIR || ~/.get`, so on a
// machine where the rest of netget writes to /opt/.get these routes read ~/.get: a gateway that had been claimed
// (gateway-claims.json in /opt/.get) still answered "unclaimed", and /apps read a stale registry.
function runtimePath(filename) {
    return path.join(getNetgetDataDir(), 'runtime', filename);
}

function readJson(filePath) {
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return null;
    }
}

function firstExistingPath(paths) {
    return paths.find(filePath => fs.existsSync(filePath)) ?? paths[0];
}

// Same resolution order as resolve_netget_bin() in domains.lua: prefer a
// `netget` on PATH, fall back to `npx netget` (works from this monorepo).
function resolveNetgetBin() {
    try {
        const out = execFileSync("which", ["netget"], { encoding: "utf8" }).trim();
        if (out) return out;
    } catch {
        // not on PATH — fall through
    }
    return null;
}

// Runs `netget <args...>`, parses the last non-empty stdout line as JSON
// (the CLI's status/reload --json/stop commands each print exactly one JSON
// line). Rejects with a normalized { ok:false, message } shape on failure so
// callers never have to distinguish "spawn failed" from "command failed".
function runNetgetCommand(args) {
    return new Promise((resolve) => {
        const bin = resolveNetgetBin();
        const [cmd, cmdArgs] = bin ? [bin, args] : ["npx", ["netget", ...args]];
        execFile(cmd, cmdArgs, { timeout: 30000 }, (error, stdout) => {
            const lines = (stdout || "").split("\n").map(l => l.trim()).filter(Boolean);
            const lastLine = lines[lines.length - 1];
            try {
                const parsed = JSON.parse(lastLine);
                resolve(parsed);
            } catch {
                resolve({
                    ok: false,
                    message: error ? error.message : "netget command produced no parseable output",
                    raw: stdout,
                });
            }
        });
    });
}

const router = express.Router();

// ─── cleaker identity-handle resolution (local.cleaker/@handle) ──────────────
// Path form, not subdomain — matches the convention this.gui's
// useCleakerAuth.ts already uses against the machine's own hostname
// (`https://${hostname}/@${username}/`, "mDNS only resolves the machine
// hostname, not subdomains") and that monad's own resolveChainNamespace()/
// getAtSelectorFromPath() (modules/monad/Typescript/src/http/namespace.ts)
// already parse. A subdomain form (<handle>.local.cleaker, this route's
// first cut) tested fine under curl's Host-header override but isn't
// reachable by a real browser/phone at all — /etc/hosts has no wildcard
// syntax, only one static entry per host is possible, and per-handle
// entries don't scale or travel to another device scanning a QR.
//
// Two shapes:
//   GET /@handle         → identity + surface JSON (unchanged from before)
//   GET /@handle/<path>  → proxied read through to the resolved surface,
//                          reusing monad's already-correct disclosure
//                          envelope (public/closed/404, pathResolver.ts)
//                          as-is. No new classification logic here, this
//                          is a plain reverse-proxy hop.
//
// The upstream shape is NOT "GET /@handle/<path>" on the monad — tested
// that directly first and it hits the ledger/blockchain-history endpoint
// instead (same response for a real path and a made-up one, not a
// disclosure envelope at all). The real shape monad's own path resolver
// expects: the handle goes in X-Forwarded-Host as the full canonical
// namespace (so namespaceToKernelPrefix() composes users.<handle>
// server-side), and the URL path is just the field path relative to that
// user's own tree — confirmed live: GET /domains.x.target with
// x-forwarded-host: netget.local.cleaker returns
// {"disclosure":"public","value":...}; a made-up path correctly 404s.
// Writes are deliberately NOT proxied here — they go through the existing,
// separately-protected monad write path (isNamespaceWriteAuthorized),
// untouched by this route.
//
// nginx's "location ~ ^/@" is what routes here (see
// setNginxConfigRoutes.ts) — the admin block's bare "/" is a static
// try_files location serving index.html straight from disk, which never
// reaches Express at all, so /@handle needed its own explicit location the
// same way /cleaker/resolve did.
router.use((req, res, next) => {
    const match = req.path.match(/^\/@([^/]+)(\/.*)?$/);
    if (!match) return next();
    if (req.method !== "GET") {
        return res.status(404).json({ ok: false, error: "NOT_FOUND" });
    }

    const handle = sanitizeOwnerLabel(match[1]);
    const subPath = match[2] && match[2] !== "/" ? match[2] : "";
    const canonicalNamespace = `${handle}.${getGatewayRootNamespace()}`;

    if (!subPath) {
        resolveSurface({ namespace: canonicalNamespace })
            .then((surface) => {
                res.json({
                    ok: true,
                    handle,
                    namespace: canonicalNamespace,
                    semanticPath: `users.${handle}`,
                    surface: surface || null,
                });
            })
            .catch((error) => {
                res.status(500).json({ ok: false, error: "RESOLVE_FAILED", detail: String(error?.message || error) });
            });
        return;
    }

    resolveSurface({ namespace: canonicalNamespace })
        .then(async (surface) => {
            if (!surface?.url) {
                return res.status(404).json({ ok: false, error: "SURFACE_NOT_FOUND" });
            }
            const upstream = await fetch(`${surface.url}${subPath}`, {
                method: "GET",
                headers: {
                    accept: "application/json",
                    "x-forwarded-host": canonicalNamespace,
                },
            });
            const payload = await upstream.json().catch(() => ({}));
            res.status(upstream.status).json(payload);
        })
        .catch((error) => {
            res.status(502).json({ ok: false, error: "SURFACE_UNREACHABLE", detail: String(error?.message || error) });
        });
});

// ─── OpenResty gateway control ────────────────────────────────────────────────
// Status is read-only (port checks + launchctl/systemctl queries) — no sudo,
// safe to poll. Restart/stop shell out through `netget`'s own sudo path
// (openRestyService.ts runSudoShell) and will fail cleanly with a JSON error
// if this backend process has no passwordless sudo rule for the OpenResty
// binary/launchctl/systemctl commands — same constraint the interactive CLI
// menu already has, not something new introduced by this endpoint.
router.get("/openresty-status", async (req, res) => {
    const result = await runNetgetCommand(["status"]);
    res.status(result.ok ? 200 : 502).json(result);
});

router.post("/openresty-restart", async (req, res) => {
    const result = await runNetgetCommand(["reload", "--json"]);
    res.status(result.ok ? 200 : 502).json(result);
});

router.post("/openresty-stop", async (req, res) => {
    const result = await runNetgetCommand(["stop"]);
    res.status(result.ok ? 200 : 502).json(result);
});

// ─── Main Server frontend mode (dev / local-dist / package-dist) ─────────────
// Same `netget frontend-mode` CLI command the interactive menu already uses —
// this is the HTTP door onto it, not a separate implementation, so the panel
// toggle and the CLI can never drift out of sync with each other.
router.get("/frontend-mode", async (req, res) => {
    const result = await runNetgetCommand(["frontend-mode", "--json"]);
    res.status(result.ok ? 200 : 502).json(result);
});

router.post("/frontend-mode", async (req, res) => {
    const mode = String(req.body?.mode || "").trim();
    if (mode !== "dev" && mode !== "local-dist" && mode !== "package-dist") {
        return res.status(400).json({ ok: false, message: `Invalid mode: "${mode}". Use dev, local-dist, or package-dist.` });
    }
    const result = await runNetgetCommand(["frontend-mode", mode, "--json"]);
    res.status(result.ok ? 200 : 502).json(result);
});

// ─── Per-app frontend mode (dev / dist) ───────────────────────────────────────
// Same generalization pattern as /frontend-mode above, but scoped to a
// registered app instead of netget's own panel — the HTTP door onto
// `netget app-frontend-mode`. Not the route a scaffolded app's own
// FrontendModeLauncher bubble calls (that hits the gateway directly at
// /apps/<name>/__frontend-mode, via apps.lua — see setNginxConfigRoutes.ts);
// this one is for netget's own admin panel to drive the same toggle.
router.get("/apps/:name/frontend-mode", async (req, res) => {
    const name = String(req.params.name || "").trim();
    if (!name) return res.status(400).json({ ok: false, message: "App name is required." });
    const result = await runNetgetCommand(["app-frontend-mode", name, "--json"]);
    res.status(result.ok ? 200 : 502).json(result);
});

router.post("/apps/:name/frontend-mode", async (req, res) => {
    const name = String(req.params.name || "").trim();
    if (!name) return res.status(400).json({ ok: false, message: "App name is required." });
    const mode = String(req.body?.mode || "").trim();
    if (mode !== "dev" && mode !== "dist") {
        return res.status(400).json({ ok: false, message: `Invalid mode: "${mode}". Use dev or dist.` });
    }
    const result = await runNetgetCommand(["app-frontend-mode", name, mode, "--json"]);
    res.status(result.ok ? 200 : 502).json(result);
});

// ─── Semantic Inspector: Explain / Inspect ────────────────────────────────────
// Passthrough to netget's own monad (see kernel/netgetMonadProcess.ts) — the
// browser never talks to the monad's port directly, it goes through this
// same-origin route like every other panel feature. `me.explain`/`me.execute`
// in main.jsx's `mount()` option call these; this.gui's Inspector
// (hasKernelExplain in runtime/inspector.tsx) lights up once they respond.
//
// `path` is expected to be a fully-qualified, ALREADY-PREFIXED kernel path
// (e.g. "users.jabellae.domains.example-com" — see domainStore.ts's
// toDomainRecord(), which computes this per-record as `semanticPath` so a
// GUI node's provenance can point straight at it without the frontend
// needing to know netget's owner/escaping convention itself). Sending the
// bare root namespace (no owner prefix) as x-forwarded-host makes
// namespaceToKernelPrefix() resolve to "" (kernel root) server-side, so the
// path is used as-is instead of getting a second prefix layered on top —
// confirmed by testing (a real per-owner path here would otherwise only
// ever resolve under the "netget" identity, not each domain's real owner).
router.post("/explain", async (req, res) => {
    const path = String(req.body?.path || "").trim();
    if (!path) return res.status(400).json({ ok: false, error: "PATH_REQUIRED" });
    try {
        const origin = await getNetgetMonadOrigin();
        const upstream = await fetch(`${origin}/explain`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-forwarded-host": getGatewayRootNamespace(),
            },
            body: JSON.stringify({ path }),
        });
        const payload = await upstream.json();
        res.status(upstream.status).json(payload);
    } catch (error) {
        res.status(502).json({ ok: false, error: "MONAD_UNREACHABLE", detail: String(error?.message || error) });
    }
});

// The monad answers /inspect (the whole kernel's inspection) only to its own internal callers (monad.ai
// handlers/explainHandler.ts). This route is the panel's way in: it asks for an admin session with gateway:read --
// the same verified bearer /logs asks for, never a header a caller could set -- and then calls the monad server-side
// with the internal token (gateway/internalToken.ts). The token never reaches the browser.
router.post("/inspect", async (req, res) => {
    const authHeader = String(req.header('Authorization') || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
    if (!token) {
        return res.status(401).json({ ok: false, error: 'SESSION_TOKEN_REQUIRED' });
    }
    let session = null;
    try {
        session = await resolveAdminSession(token);
    } catch {
        session = null;
    }
    if (!session) {
        return res.status(401).json({ ok: false, error: 'SESSION_INVALID_OR_EXPIRED' });
    }
    if (!Array.isArray(session.scopes) || !session.scopes.includes('gateway:read')) {
        return res.status(403).json({ ok: false, error: 'CAPABILITY_DENIED', required: 'gateway:read' });
    }
    try {
        const origin = await getNetgetMonadOrigin();
        const upstream = await fetch(`${origin}/inspect`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-forwarded-host": getGatewayRootNamespace(),
                ...internalHeaders(),
            },
            body: JSON.stringify(req.body || {}),
        });
        const payload = await upstream.json();
        res.status(upstream.status).json(payload);
    } catch (error) {
        res.status(502).json({ ok: false, error: "MONAD_UNREACHABLE", detail: String(error?.message || error) });
    }
});

// ─── cleaker TopologyResolver ─────────────────────────────────────────────────
// netget's implementation of cleaker's own TopologyResolver interface
// (modules/cleaker/Typescript/src/topology/resolver.ts) — see
// kernel/topologyResolver.ts for the full explanation. Addressed at
// local.cleaker (added alongside local.netget in setNginxConfigRoutes.ts's
// admin server_name block) so cleaker's resolver has its own name, distinct
// from local.netget's admin/control-plane surface, even though today both
// resolve to this same backend process.
router.get("/cleaker/resolve", async (req, res) => {
    const namespace = String(req.query?.namespace || "").trim();
    if (!namespace) return res.status(400).json({ ok: false, error: "NAMESPACE_REQUIRED" });
    try {
        const endpoint = await resolveSurface({ namespace, selector: req.query?.selector });
        if (!endpoint) return res.status(404).json({ ok: false, error: "NOT_FOUND" });
        res.json({ ok: true, endpoint });
    } catch (error) {
        res.status(500).json({ ok: false, error: "RESOLVE_FAILED", detail: String(error?.message || error) });
    }
});

// ─── this.gui SeedSessionProvider passthrough (dev-mode only) ────────────────
// In production, this.gui's monad client reaches netget's own monad through
// nginx's generic /apps/:name mesh proxy (monad_proxy.lua) — see
// resolveNetgetSeed.js's netgetMonadTransportOrigin(). Vite's dev server
// blindly forwards all of /apps/* here (vite.config.js), so this dev server
// needs its own equivalent of that same generic reverse proxy — unlike
// /explain and /inspect above (fixed request shapes), claim/open/write/read
// each hit a different sub-path with a different method, and the client
// sets its own x-forwarded-host (the claimed namespace, e.g.
// "jabellae.suis-macbook-air.local") — that header must pass through
// unmodified, not be overwritten with getGatewayRootNamespace() like
// /explain and /inspect do for their own fully-qualified paths.
router.all(/^\/apps\/netget(\/.*)?$/, async (req, res) => {
    try {
        const origin = await getNetgetMonadOrigin();
        const tail = req.params[0] || "";
        // The query goes with the path (cleaker.me/apps/netget/?limit=1 asks the monad for one block, not 5000:
        // without it the root read answered ~3 MB). req.params[0] is the path only.
        const at = req.originalUrl.indexOf("?");
        const search = at >= 0 ? req.originalUrl.slice(at) : "";
        const upstream = await fetch(`${origin}${tail}${search}`, {
            method: req.method,
            headers: {
                "content-type": req.headers["content-type"] || "application/json",
                accept: req.headers["accept"] || "application/json",
                "x-forwarded-host": req.headers["x-forwarded-host"] || req.headers["host"] || "",
            },
            body: ["GET", "HEAD"].includes(req.method) ? undefined : JSON.stringify(req.body || {}),
        });
        const payload = await upstream.json().catch(() => ({}));
        res.status(upstream.status).json(payload);
    } catch (error) {
        res.status(502).json({ ok: false, error: "MONAD_UNREACHABLE", detail: String(error?.message || error) });
    }
});

// ─── Internal OpenResty bridge: /me/claim materialization ────────────────────
// Public claim proof verification stays in Lua (`claim_identity.lua`) because
// it already owns nonce freshness and OpenResty-facing response shape. Once the
// proof is verified, Lua delegates the state mutation here through an nginx
// `internal` location. This route is the only place that writes gateway claim
// state: GatewayClaimsManager persists semantic `netget.*` memory first, then
// materializes gateway-claims.json for Lua's hot path.
const IDENTITY_HASH_PATTERN = /^[0-9a-f]{64}$/;
const RAW_ED25519_B64URL_PATTERN = /^[A-Za-z0-9_-]{40,60}$/;

router.post("/__gateway/claim", async (req, res) => {
    const body = req.body || {};
    const identityHash = String(body.identityHash || "").trim();
    const publicKey = String(body.publicKey || "").trim();
    const username = sanitizeOwnerLabel(String(body.username || ""));

    if (!IDENTITY_HASH_PATTERN.test(identityHash)) {
        return res.status(400).json({ success: false, error: "IDENTITY_HASH_INVALID" });
    }
    if (!RAW_ED25519_B64URL_PATTERN.test(publicKey)) {
        return res.status(400).json({ success: false, error: "PUBLIC_KEY_INVALID" });
    }

    try {
        const mgr = new GatewayClaimsManager();
        const snapshot = await mgr.registerIdentity(identityHash, publicKey, username || undefined);
        return res.json({
            success: true,
            isOwner: snapshot.owner === identityHash,
            identityHash,
            gatewayId: snapshot.gatewayId,
            scopes: snapshot.grants?.[identityHash] ?? [],
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: "CLAIM_PERSIST_FAILED",
            message: String(error?.message || error),
        });
    }
});

// ─── Gateway identity ────────────────────────────────────────────────────────
// The ONE answer to GET /gateway-identity (see gatewayIdentityResponse.ts): nginx sends the request here too,
// there is no second implementation behind it. Reads the materialized claims snapshot -- never calls .me at runtime.
router.get("/gateway-identity", (req, res) => {
    const claims = readJson(runtimePath('gateway-claims.json'));
    return res.json(buildGatewayIdentityResponse(
        claims,
        arrivalOf(req.headers, req.protocol),
        { hostname: os.hostname(), ip: localIPv4() },
    ));
});

// ─── Live monad mesh ─────────────────────────────────────────────────────────
// Reads apps.json and scrubs stale entries (mirrors scrub_dead_apps in apps.lua). Public route: anyone gets the
// allow-listed view (gateway/appsProjection.mjs: names, kind, trust, liveness); the full entries (ports, pid, working
// directory, exposure policy) only an admin session with gateway:read, as /domains. Every door gives the same answer.
router.get("/apps", async (req, res) => {
    const registry = readJson(runtimePath('apps.json'));

    if (!registry) {
        return res.json({ apps: [], count: 0, updatedAt: null });
    }

    const nowMs = Date.now();
    const liveApps = Object.values(registry.apps ?? {}).filter(app => {
        const ttl = typeof app.ttlMs === 'number' ? app.ttlMs : 45000;
        const lastSeen = typeof app.lastSeenMs === 'number' ? app.lastSeenMs : 0;
        return lastSeen > 0 && (nowMs - lastSeen) <= ttl;
    });

    const apps = (await mayReadGatewayConfig(req)) ? liveApps : liveApps.map(publicAppView);
    return res.json({
        apps,
        count: apps.length,
        updatedAt: registry.updatedAt ?? null,
    });
});

// Loopback check for the write side below — mirrors apps.lua's own
// is_local_request() exactly: the real TCP peer address (req.socket, never
// a client-settable header like X-Forwarded-For), checked against the
// same three values Lua's ngx.var.remote_addr can report for a genuinely
// local connection. This route's own trust boundary does NOT come from
// nginx vhost routing (unlike GET /apps just above, whose header comment
// already notes it currently relies on that) — a monad self-reporting
// hits this Express port directly, the same way it hits apps.lua directly
// in production, so the check has to live here too.
function isLocalRequest(req) {
    const addr = req.socket?.remoteAddress || '';
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

// ─── Live monad mesh: report (write) ───────────────────────────────────────
// The write half of GET /apps above — apps.lua's report_app() action,
// ported here because it exists ONLY in Lua today (see upsertReportedApp's
// own doc comment for the full reasoning and the exact contract this
// reproduces). Every validation/restriction apps.lua enforces (loopback,
// required fields, server-stamped lastSeenMs/localOnly, trust derived from
// the real gateway claims, TTL scrubbing, atomic write) is preserved here
// — this is not a looser stand-in for the same route.
router.post("/apps/report", (req, res) => {
    if (!isLocalRequest(req)) {
        return res.status(403).json({ success: false, error: "Apps can only report to the local NetGet agent." });
    }
    const result = upsertReportedApp(req.body);
    if (!result.ok) {
        return res.status(400).json({ success: false, error: result.error });
    }
    return res.status(200).json({ success: true, id: result.id, localOnly: true });
});

// ─── Nginx logs ──────────────────────────────────────────────────────────────
// This route used to be unreachable through the real gateway at all — nginx's
// /logs location goes straight to lua/handlers/logs.lua (content_by_lua_file,
// no proxy_pass here), never into Express. It's live now for a second caller:
// monad.ai's pathResolver.ts proxies `logs`/`logs.*` NRP reads here (see
// LOG_SOURCE_URL in netgetMonadProcess.ts) so `me.<namespace>.logs.access` can
// resolve against these same rotating files without copying every line into
// the kernel's permanent memory log — see me/Typescript/typedocs/
// Plurality-Is-Grammar.md for why that distinction matters. This route is
// the ONE real implementation (structured, parsed log entries); logs.lua's
// own copy returns raw unparsed lines and has its own separate (currently
// unsatisfiable — nothing sets that cookie) auth check, not this one.
//
// Never had a per-route auth check before (this file's own header comment:
// "nginx enforces loopback-only... the caller IS the operator") — but this
// route is now also reachable indirectly through monad.ai's HTTP surface
// AND directly against this bootstrap port, not just loopback-only nginx.
// Deliberately does NOT use the X-Netget-Identity/X-Netget-Scopes header
// pattern /domains/metadata below uses: those headers are only genuine
// when nginx's own me_sig.lua verified a signature and forwarded them,
// which is not guaranteed for either of this route's other two callers —
// a caller hitting this port directly, or monad.ai's proxy, could set any
// header value it wants. This instead requires a real admin-session
// bearer token (adminSession.ts) — minted only after a real Ed25519
// signature, verified against the admin's CURRENT, LIVE keychain key
// (never a frozen claim-time snapshot), was checked server-side. See
// adminSession.ts's own header for the full reasoning.
const SERVER_LOG_PATH = process.env.SERVER_LOG_PATH || './server.log';

router.get("/logs", async (req, res) => {
    const authHeader = String(req.header('Authorization') || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
    if (!token) {
        return res.status(401).json({ ok: false, error: 'SESSION_TOKEN_REQUIRED' });
    }
    const session = await resolveAdminSession(token);
    if (!session) {
        return res.status(401).json({ ok: false, error: 'SESSION_INVALID_OR_EXPIRED' });
    }
    if (!session.scopes.includes('gateway:read')) {
        return res.status(403).json({ ok: false, error: 'CAPABILITY_DENIED', required: 'gateway:read' });
    }

    try {
        const logType = req.query.type || 'access';
        const limit = parseInt(req.query.limit) || 100;
        const offset = parseInt(req.query.offset) || 0;

        let targetLogPath, logStructure;
        if (logType === 'access') {
            targetLogPath = firstExistingPath([
                path.join(NGINX_LOGS_PATH, 'netget_access.log'),
                path.join(NGINX_LOGS_PATH, 'access.log'),
            ]);
            logStructure = 'nginx_access';
        } else if (logType === 'error') {
            targetLogPath = firstExistingPath([
                path.join(NGINX_LOGS_PATH, 'netget_error.log'),
                path.join(NGINX_LOGS_PATH, 'error.log'),
            ]);
            logStructure = 'nginx_error';
        } else if (logType === 'server') {
            targetLogPath = SERVER_LOG_PATH;
            logStructure = 'server';
        } else {
            return res.status(400).json({ error: "Invalid log type. Use 'access', 'error', or 'server'." });
        }

        if (!fs.existsSync(targetLogPath)) {
            return res.json({ logs: [], total: 0, offset, limit, logType, message: 'Log file not found.' });
        }

        const stats = fs.statSync(targetLogPath);
        const fileSizeInMB = stats.size / (1024 * 1024);
        let logContent;

        if (fileSizeInMB > 100) {
            const fd = fs.openSync(targetLogPath, 'r');
            const buffer = Buffer.alloc(1024 * 1024);
            fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, stats.size - (1024 * 1024)));
            fs.closeSync(fd);
            logContent = buffer.toString('utf8');
        } else {
            logContent = fs.readFileSync(targetLogPath, 'utf8');
        }

        const lines = logContent.trim().split('\n').filter(l => l.trim());
        const logs = lines
            .map((l, i) => parseLogLine(l, i, logStructure))
            .filter(Boolean)
            .reverse()
            .slice(offset, offset + limit);

        res.json({ logs, total: lines.length, offset, limit, logType, fileSize: `${fileSizeInMB.toFixed(2)} MB`, truncated: fileSizeInMB > 100 });
    } catch (err) {
        res.status(500).json({ error: "Failed to read logs", details: err.message });
    }
});

// ─── Utilities ────────────────────────────────────────────────────────────────
// localIP is live-detected every call (this machine's own NIC never needs
// a stored value); publicIP is NOT re-detected here -- it's whatever
// i_DefaultNetGetX.ts's init-time getPublicIP() call last saved to xConfig
// (same value setNginxConfigRoutes.ts and NetGetX.cli.ts's status display
// already read), empty string if this host was never brought online with a
// public IP (a private-network-only local dev machine, for example).
const IPV4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/;

router.get('/ip-info', async (req, res) => {
    try {
        const interfaces = os.networkInterfaces();
        const localIP = Object.values(interfaces)
            .flat()
            .find(iface => iface && !iface.internal && iface.family === 'IPv4')?.address ?? 'Not available';
        const xConfig = await loadOrCreateXConfig();
        // Some xConfig files on disk carry stale non-IP sentinel strings
        // (e.g. a literal "Not available") from an older writer -- never
        // forward one of those as if it were a real address.
        const storedPublicIP = String(xConfig.publicIP || '');
        const publicIP = IPV4_PATTERN.test(storedPublicIP) ? storedPublicIP : '';
        const d = xConfig.publicIPDetection;
        const publicIPDetection = d && ['detected', 'pending', 'failed'].includes(d.state)
            ? { state: d.state, observedAt: d.observedAt ?? null, checkedAt: d.checkedAt ?? null, source: d.source }
            : undefined;
        res.json({ success: true, localIP, publicIP, ...(publicIPDetection ? { publicIPDetection } : {}) });
    } catch {
        res.status(500).json({ success: false, error: 'Failed to retrieve IP information' });
    }
});

router.get('/port-info', (req, res) => {
    res.json({ success: true, port: process.env.LOCAL_BACKEND_PORT || 3001 });
});

router.get('/healthcheck', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString(), service: 'NetGet Local GUI' });
});

// ─── Gateway capability model (Phase 1 prototype) ──────────────────────────────
// See docs/GatewayCapabilityModel.md. This route is the narrow daemon surface
// decision 4 requires: nginx's me_sig.lua verifies the request's Ed25519
// proof (identity + payload-bound signature) and forwards the *result* —
// verified identity hash and granted scopes — as internal headers. This
// route is where the capability *decision* is made and audited; nginx/Lua
// never decides it. Deliberately narrow: only a domain's `description`, in a
// sidecar file separate from domains.db, so nothing this endpoint writes can
// change what a request to that domain actually resolves to.

function domainMetadataPath() {
    return runtimePath('domain-metadata.json');
}

function auditLogPath() {
    return runtimePath('audit.log');
}

function writeJson(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

// Append-only, one JSON object per line — never overwritten, matching the
// "record the audit event" half of the capability decision.
function appendAuditLog(entry) {
    try {
        const line = JSON.stringify({ ...entry, at: new Date().toISOString() }) + '\n';
        fs.mkdirSync(path.dirname(auditLogPath()), { recursive: true });
        fs.appendFileSync(auditLogPath(), line, 'utf8');
    } catch {
        // Audit logging must never block the actual request outcome.
    }
}

router.post('/domains/metadata', (req, res) => {
    const identity = String(req.header('X-Netget-Identity') || '').trim();
    let scopes;
    try {
        scopes = JSON.parse(req.header('X-Netget-Scopes') || '[]');
    } catch {
        scopes = [];
    }
    if (!Array.isArray(scopes)) scopes = [];

    const body = req.body || {};
    const domain = typeof body.domain === 'string' ? body.domain.trim() : '';
    const description = typeof body.description === 'string' ? body.description : '';
    const auditBase = { action: 'gateway:write:domain-metadata', identity, domain };

    // Identity absent means nginx didn't verify a proof for this request at
    // all (e.g. hit directly, bypassing the /domains/metadata location) —
    // reject rather than silently treat as anonymous-but-capable.
    if (!identity) {
        appendAuditLog({ ...auditBase, outcome: 'denied', reason: 'no verified identity forwarded' });
        return res.status(401).json({ ok: false, error: 'IDENTITY_REQUIRED' });
    }
    if (!domain) {
        return res.status(400).json({ ok: false, error: 'domain is required' });
    }

    // The capability decision: being a verified identity (A — can decrypt/
    // authenticate) is not being granted this write (C). Two different
    // checks, on purpose — this is the boundary the whole model exists to
    // keep from collapsing.
    if (!scopes.includes('gateway:write:domain-metadata')) {
        appendAuditLog({ ...auditBase, outcome: 'denied', reason: 'missing gateway:write:domain-metadata scope', scopes });
        return res.status(403).json({ ok: false, error: 'CAPABILITY_DENIED', required: 'gateway:write:domain-metadata' });
    }

    const metadata = readJson(domainMetadataPath()) || {};
    metadata[domain] = { description, updatedBy: identity, updatedAt: new Date().toISOString() };
    writeJson(domainMetadataPath(), metadata);

    appendAuditLog({ ...auditBase, outcome: 'allowed', description });
    return res.json({ ok: true, domain, description });
});

// ─── Domain routing CRUD (kernel-backed) ───────────────────────────────────
// Replaces the legacy SQLite-backed admin API that used to live entirely in
// lua/handlers/domains.lua. Every mutating domainStore.ts function already
// calls regenerateMap() internally, so domain-map.json — what OpenResty's
// routing hot path actually reads — stays in sync automatically on every
// write. Before this, a "successful" /add-domain could be completely
// invisible to real routing: SQLite and the kernel were two independent
// stores, and nothing regenerated domain-map.json from SQLite. See
// docs/DomainStoreSplitBrain.md. Response shapes here are copied verbatim
// from domains.lua's, so Domains.jsx needed zero changes for this migration.

// Who may read the gateway's full configuration -- a domain's target, certificate and key paths, contact, graph path;
// an app's port, process and policy (GET /apps): an admin
// session with a verified bearer (the same credential /logs asks for), never a header a caller could set. Anyone
// else gets the allow-listed projection (gateway/domainsProjection.mjs, gateway/appsProjection.mjs). The router is not affected: it reads
// domain-map.json, which the store regenerates from the full records.
async function mayReadGatewayConfig(req) {
    const authHeader = String(req.header('Authorization') || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
    if (!token) return false;
    try {
        const session = await resolveAdminSession(token);
        return !!session && Array.isArray(session.scopes) && session.scopes.includes('gateway:read');
    } catch {
        return false;
    }
}

// The domains come from the tree first, the old store for the rest (runtime/domainRead.ts). A tree that cannot be read
// is an error, never an empty list.
async function domainsOr502(res) {
    try {
        return await readDomains();
    } catch (error) {
        res.status(502).json({ error: 'The gateway could not read its domains.', code: 'TREE_UNREADABLE', detail: error instanceof Error ? error.message : String(error) });
        return null;
    }
}

router.get('/domains', async (req, res) => {
    const rows = await domainsOr502(res);
    if (!rows) return;
    const domains = (await mayReadGatewayConfig(req)) ? rows : rows.map(publicDomainView);
    res.json({ success: true, domains, count: domains.length });
});

// The apps declared in the tree (docs/AppsInTheTree.md): the root's own and the ones it approved, with what this machine
// knows about each (is the live release here, which domains point at it). Public, as the tree is; the release folder on
// disk only for a session that may read the gateway's configuration. A tree that cannot be read is an error, never an
// empty list.
router.get('/apps-tree', async (req, res) => {
    let root, view;
    try {
        const reader = await monadTreeReader();
        root = reader.root;
        view = await readAppTree(root, reader.read);
    } catch (error) {
        return res.status(502).json({ error: 'The gateway could not read its apps.', code: 'TREE_UNREADABLE', detail: error instanceof Error ? error.message : String(error) });
    }
    const domains = await readDomains().catch(() => []);
    const out = describeApps(view, sitesDir(getNetgetDataDir()), domains, { withFolders: await mayReadGatewayConfig(req) });
    // On the admin block (localhost/apps/<name>) a door of this installation answers first (src/runtime/appDoors.ts):
    // a root app with the same name is declared, but not reached there. Shown as a conflict, never as published.
    const doors = readDoorReservations(getNetgetDataDir(), getMonadName());
    if (doors.known) {
        for (const app of out.apps) if (app.source === 'root' && doors.names.includes(app.name)) app.adminDoorConflict = true;
    }
    res.json({ success: true, root, ...out, doors });
});

// The users of this gateway's root and their apps (docs/AppsInTheTree.md, step 6): for each user the monad lists to the
// root's address, its own apps (written in its own branch, so signed by its key or an executor under its grant), the
// root's apps it inherits, and what is not served and why. Public, as the tree and the directory already are to the
// root's address. Users with nothing of their own and nothing refused are counted, not listed.
router.get('/apps-users', async (req, res) => {
    let root, read, origin, handles, rootView;
    try {
        ({ root, read } = await monadTreeReader());
        origin = await getNetgetMonadOrigin();
        handles = await readUsersFromMonad(origin, root);
        rootView = await readAppTree(root, read);
    } catch (error) {
        return res.status(502).json({ error: 'The gateway could not read its users or apps.', code: 'TREE_UNREADABLE', detail: error instanceof Error ? error.message : String(error) });
    }
    const sites = sitesDir(getNetgetDataDir());
    const users = [];
    let withoutApps = 0;
    for (const handle of handles) {
        if (!isDnsLabel(handle)) continue;
        try {
            const row = describeUserApps(handle, await readUserApps(root, handle, read, rootView), sites);
            if (row.own.length === 0 && row.notServed.length === 0) { withoutApps += 1; continue; }
            users.push(row);
        } catch (error) {
            users.push({ handle, owner: `${handle}.${root}`, own: [], inherited: [], notServed: [], error: error instanceof Error ? error.message : String(error) });
        }
    }
    const inheritable = rootView.served.filter((a) => a.source === 'root' && a.inherit === true).map((a) => a.name);
    res.json({ success: true, root, users, withoutApps, inheritable });
});

// nginx asks here before it serves anything under /apps/<name> or /sites/<name> (docs/AppsInTheTree.md, step 5): Lua's
// lib/app_tree.lua makes an internal subrequest with the request's Host and its original URI (?u=), and acts on the JSON:
//   { kind: "file", file }            serve that file, relative to sitesDir (an internal location over sitesDir)
//   { kind: "redirect", location }    /apps/<name> -> /apps/<name>/
//   { kind: "refused", name, owner, reason }   the owner declared that name and it is not served: 404 with the reason
//   { kind: "fallback", why }         not an app of the tree: what answered that path before
// Public: it discloses what the tree already does. A tree that cannot be read is a fallback, never an app in its place.
let appRootViewCache = { at: 0, root: "", view: null };
router.get('/__netget/app-resolve', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const uri = String(req.query.u || '');
    const method = String(req.query.m || 'GET');
    if (!uri.startsWith('/')) return res.json({ kind: 'fallback', why: 'no uri' });
    try {
        const { root, read } = await monadTreeReader();
        const now = Date.now();
        if (!appRootViewCache.view || appRootViewCache.root !== root || now - appRootViewCache.at > 2000) {
            appRootViewCache = { at: now, root, view: await readAppTree(root, read) };
        }
        const decision = await decideAppRequest({
            host: String(req.headers.host || ''), uri, method, root, read,
            sites: sitesDir(getNetgetDataDir()), rootView: appRootViewCache.view,
        });
        return res.json(decision);
    } catch (error) {
        // could not decide is never "not mine": nginx answers 503 for the app path, it does not ask anything else
        return res.json({ kind: 'unavailable', why: error instanceof Error ? error.message : 'tree unreadable' });
    }
});

// Which namespace this netget instance's own monad is designated as —
// distinct from gatewayId (the physical host, /gateway-identity) and from
// owner/ownerUsername (who administers this gateway). This is the
// designated context (getGatewayRootNamespace()'s own three-source
// resolution: NETGET_MONAD_NAMESPACE -> xConfig.mainServerName ->
// "local.cleaker") -- see Namespace-Is-Context.md for why a host and a
// namespace must never be conflated.
router.get('/main-server-namespace', async (req, res) => {
    // namespace is the resolved value (falls back to "local.cleaker" when
    // unconfigured). mainServerName is the RAW xConfig value, unresolved --
    // empty when nothing has been set via mainServer.cli.ts. Returning both
    // lets a caller distinguish "explicitly configured" from "using the
    // default," which the resolved value alone can't tell you.
    const xConfig = await loadOrCreateXConfig();
    res.json({
        namespace: getGatewayRootNamespace(),
        mainServerName: String(xConfig.mainServerName || '').trim() || null,
    });
});

// The web app manifest of the door that was asked (GRO-50, option A): named after the namespace that Host stands for,
// never a fixed site. nginx sends /manifest.webmanifest here and, when this backend does not answer, serves the generic
// one the front's build ships (setNginxConfigRoutes.ts; src/gateway/webManifest.mjs says how the name is chosen).
router.get('/manifest.webmanifest', doorManifestHandler({
    readDeclared: async () => {
        const xConfig = await loadOrCreateXConfig();
        return { namespace: getGatewayRootNamespace(), mainServerName: String(xConfig.mainServerName || '').trim() || null };
    },
}));

router.get('/domains/:parent/subdomains', async (req, res) => {
    const parent = req.params.parent;
    const domains = await domainsOr502(res);
    if (!domains) return;
    const full = await mayReadGatewayConfig(req);
    const subdomains = domains
        .filter((d) => d.subdomain === parent && d.domain !== parent)
        .map((d) => (full ? d : publicDomainView(d)));
    res.json({ subdomains });
});

// TRANSITION (docs/DomainsInTheTree.md, step 8): these routes still write the OLD store (users.*.domains), for the
// callers that have not moved yet (the CLI menus, the tests that build routing fixtures through them). The panel no
// longer uses them: it writes signed in the tree and asks /domains/refresh. A name the tree holds always wins over an
// old record (runtime/domainRead.ts), so nothing written here can override the tree.
// What a route may point at is decided in ONE place (runtime/routeTargets.ts) and enforced by the store, so no door
// into the store gets a different answer. The routes here only turn a refusal into a 400 that says why and with what code.
function refusal(res, error) {
    if (error && error.name === 'RouteTargetError') {
        return res.status(400).json({ error: error.message, code: error.code });
    }
    return null;
}

router.post('/add-domain', async (req, res) => {
    const body = req.body || {};
    if (!body.domain) {
        return res.status(400).json({ error: 'domain is required' });
    }
    try {
        await registerDomain(
            body.domain, body.subdomain, body.email, body.sslMode,
            body.sslCertificate, body.sslCertificateKey, body.target,
            body.type, body.projectPath, body.owner,
        );
    } catch (error) {
        return refusal(res, error) || res.status(409).json({ error: 'Domain already exists' });
    }
    res.json({ success: true, domain: body.domain });
});

router.post('/update-domain', async (req, res) => {
    const body = req.body || {};
    if (!body.domain || !body.updatedFields) {
        return res.status(400).json({ error: 'domain and updatedFields are required' });
    }
    const f = body.updatedFields;
    if (!(await getDomainByName(body.domain))) {
        return res.status(404).json({ error: 'Domain not found' });
    }
    // `connections` is the third destination of a door: path prefixes served by the app's own server on another port
    // (docs/DoorConnections.md). It travels on this route, behind the same operator gate, so the panel needs no new
    // location in the router; the rules are the store's (checked there, and again per request in the Lua), not this route's.
    const { connections, ...fields } = f;
    const touchesFields = Object.values(fields).some((v) => v !== undefined);
    try {
        if (touchesFields || connections === undefined) {
            await updateDomain(
                body.domain, f.subdomain, f.email, f.sslMode, f.sslCertificate,
                f.sslCertificateKey, f.target, f.type, f.projectPath, f.owner,
            );
        }
    } catch (error) {
        return refusal(res, error) || res.status(500).json({ error: 'update failed' });
    }
    let declared;
    if (connections !== undefined) {
        try {
            declared = await updateDomainConnections(body.domain, connections);
        } catch (error) {
            // refused as a whole, nothing written: say which entry and why
            return res.status(400).json({ error: error instanceof Error ? error.message : String(error), code: 'CONNECTION_REFUSED' });
        }
    }
    res.json({ success: true, domain: body.domain, ...(declared !== undefined ? { connections: declared } : {}) });
});

// After a signed write the router's table is rebuilt from the tree. Writes nothing to the tree, only domain-map.json;
// an admin session asks for it (it reloads routing). Calls that arrive while one runs share its result.
let refreshing = null;
router.post('/domains/refresh', async (req, res) => {
    if (!(await mayReadGatewayConfig(req))) {
        return res.status(403).json({ error: 'An admin session of this gateway is required.', code: 'ADMIN_REQUIRED' });
    }
    if (!refreshing) {
        refreshing = (async () => {
            const { generateDomainMap } = await import('../../../../runtime/domainMap.ts');
            await generateDomainMap();
            const map = readJson(runtimePath('domain-map.json'));
            return Object.keys(map?.domains ?? {}).length;
        })().finally(() => { refreshing = null; });
    }
    try {
        const count = await refreshing;
        res.json({ success: true, applied: count });
    } catch (error) {
        res.status(502).json({ error: 'The routing table was not rebuilt.', code: 'REFRESH_FAILED', detail: error instanceof Error ? error.message : String(error) });
    }
});

// What each door is doing now: does its destination answer, is it applied to the router, is TLS configured, can it be
// opened. Read-only; not a public route (it probes destinations), so it takes the same session as the writes. A state the
// gateway cannot determine is reported as "unknown", never guessed.
function probeTcp(host, port, timeoutMs = 800) {
    return new Promise((resolve) => {
        const socket = net.connect({ host, port });
        const done = (ok) => { socket.destroy(); resolve(ok); };
        socket.setTimeout(timeoutMs, () => done(false));
        socket.once('connect', () => done(true));
        socket.once('error', () => done(false));
    });
}

function inspectFolder(folder) {
    try {
        const stat = fs.statSync(folder);
        if (!stat.isDirectory()) return { directory: false, index: false };
        return { directory: true, index: fs.existsSync(path.join(folder, 'index.html')) };
    } catch {
        return { directory: false, index: false };
    }
}

router.get('/domains/status', async (req, res) => {
    const rows = await domainsOr502(res);
    if (!rows) return;
    const map = readJson(runtimePath('domain-map.json'));
    const applied = map && map.domains ? new Set(Object.keys(map.domains).map((d) => d.toLowerCase())) : null;
    const registry = readJson(runtimePath('apps.json'));
    const apps = Object.values(registry?.apps ?? {});
    const statuses = await Promise.all(rows.map((row) => describeDomain(row, { applied, apps, probeTcp, inspectFolder })));
    res.json({ success: true, statuses, count: statuses.length, checkedAt: new Date().toISOString() });
});

router.post('/delete-domain', async (req, res) => {
    const body = req.body || {};
    const domain = body.domain;
    if (!domain) {
        return res.status(400).json({ error: 'domain is required' });
    }
    const existing = await getDomainByName(domain);
    if (!existing) {
        return res.status(404).json({ error: 'Domain not found' });
    }
    await deleteDomain(domain);
    res.json({ success: true, domain });
});

// Existence check now goes through the same kernel-backed store as the CRUD
// above (previously its own separate SQLite query in domains.lua) — the
// actual provisioning work is unchanged: shells out to `netget provision-cert`
// (netget.cli.ts -> certbotProvision.ts), same as /openresty-status etc.
// above. Real certbot round-trip — expect tens of seconds, not milliseconds.
router.post('/provision-cert', async (req, res) => {
    const body = req.body || {};
    const domain = typeof body.domain === 'string' ? body.domain.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim() : '';
    if (!domain) {
        return res.status(400).json({ error: 'domain is required and must be a valid hostname' });
    }
    if (!email) {
        return res.status(400).json({ error: 'email is required and must be a valid address' });
    }
    const existing = await readDomain(domain).catch(() => undefined);
    if (!existing) {
        return res.status(404).json({ error: 'Domain not declared in this gateway' });
    }
    const result = await runNetgetCommand(['provision-cert', domain, '--email', email]);
    res.status(result.ok ? 200 : 502).json(result);
});

export default router;
