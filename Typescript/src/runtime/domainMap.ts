import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawnSync } from 'child_process';
import { getNetgetDataDir } from '../utils/netgetPaths.js';
import { isReservedLocalDomain } from '../modules/NetGetX/Domains/reservedDomains.ts';
import { checkDoorConnections, type DoorConnection } from './doorConnections.js';
import { registeredMonadPorts } from './doorConnectionPorts.js';
import { checkRouteTarget } from './routeTargets.js';
import { installationRoots, isValidDomainPattern, appNameOfTarget, type AuthorizedRoot } from './authorizedRoots.js';
import { readDeclaredRequests, type DomainTreeView, type DeclaredDomain } from './domainTree.js';
import { mergeDomains, certOnDisk, monadTreeReader, readTreeFromMonad } from './domainRead.js';
import { readAppTree, releaseFolder, sitesDir, FILE_ENTRIES, type AppTreeView } from './appTree.js';

export interface DomainRoute {
    type: 'proxy' | 'server' | 'static' | 'redirect';
    target?: string;
    protocol?: 'http' | 'https';
    root?: string;
    /** Door connections (runtime/doorConnections.ts), re-checked here; surface_proxy.lua checks them again. */
    connections?: DoorConnection[];
    /** The identity the operator bound this wildcard's app to when declaring it (kernel/domainStore.ts). The router
     *  treats a wildcard `app:` route that does not carry it as unserved. */
    identity?: string;
    ssl: {
        enabled: boolean;
        cert?: string;
        key?: string;
    };
}

export interface DomainMap {
    version: number;
    generatedAt: string;
    node: { hostname: string };
    domains: Record<string, DomainRoute>;
    /**
     * The roots the router may hand names to, and the identity authorized for each (runtime/authorizedRoots.ts). A monad
     * that announces a root is not in here; absent or empty means nothing is authorized, and an address under a root
     * gets the neutral shell. An operator's wildcard route is not here: it is a domain like any other.
     */
    roots?: Record<string, AuthorizedRoot>;
}

export function getDomainMapPath(): string {
    return path.join(getNetgetDataDir(), 'runtime', 'domain-map.json');
}

export function getDomainMapVersionPath(): string {
    return path.join(getNetgetDataDir(), 'runtime', 'domain-map.version');
}

// Compatibility hook kept for older activation flows.
// local.netget is now served directly by netget_app.conf, not by the public/custom routing table.
export async function ensureLocalNetgetSeed(): Promise<void> {
    return;
}

/** The requests the landing recorded, checked against the nodes that declared them. A failure here never stops the map. */
async function readDeclaredFromMonad(served: ReadonlySet<string>): Promise<DeclaredDomain[]> {
    let requests: Record<string, { owner?: unknown; at?: unknown }> = {};
    try { requests = JSON.parse(fs.readFileSync(path.join(getNetgetDataDir(), 'runtime', 'domain-requests.json'), 'utf8')) ?? {}; } catch { return []; }
    try {
        const { root, read } = await monadTreeReader();
        return await readDeclaredRequests(root, read, requests, served);
    } catch { return []; }
}

export function getDomainStatusPath(): string {
    return path.join(getNetgetDataDir(), 'runtime', 'domain-status.json');
}

function readAcmeAttempts(): Record<string, unknown> {
    try { return JSON.parse(fs.readFileSync(path.join(getNetgetDataDir(), 'runtime', 'acme-attempts.json'), 'utf8')) ?? {}; } catch { return {}; }
}

/**
 * What the landing shows for a host (served by the main conf at /.well-known/netget/domain, for the host asked for
 * only): served (from the root, or a node the root approved) with its certificate and ACME attempts; declared and
 * waiting for the root's approval; or not served and why. Public by design: it says nothing the DNS and the tree do not.
 */
function writeDomainStatus(root: string, tree: DomainTreeView, declared: DeclaredDomain[], certs: (d: string) => boolean): void {
    const acme = readAcmeAttempts() as Record<string, any>;
    const domains: Record<string, unknown> = {};
    for (const n of tree.notServed) domains[n.domain] = { state: 'not-served', owner: n.owner ?? null, reason: n.reason };
    // A declaration waiting for approval; when the tree also refused it (it changed after its approval), the reason stays.
    for (const d of declared) {
        const refused = tree.notServed.find((n) => n.domain === d.domain);
        domains[d.domain] = { state: 'declared', owner: d.owner, record: d.record, configHash: d.configHash, requestedAt: d.requestedAt ?? null, ...(refused ? { reason: refused.reason } : {}) };
    }
    for (const d of tree.served) {
        const a = acme[d.domain];
        domains[d.domain] = {
            state: 'served', source: d.source, owner: d.owner, type: d.type, cert: certs(d.domain),
            ...(a ? { acme: { failures: a.failures ?? 0, lastAt: a.lastAt ?? null, lastError: a.lastError ?? null } } : {}),
        };
    }
    const transport = String(process.env.NETGET_PUBLIC_MONAD_ORIGIN || '').trim() || null;
    const file = getDomainStatusPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ root, transport, updatedAt: Date.now(), domains }, null, 2));
    fs.renameSync(tmp, file);
}

export interface GenerateDomainMapOptions {
    /** Where the tree comes from (tests). Default: this gateway's monad. */
    readTree?: () => Promise<DomainTreeView>;
    /** The legacy store's rows (tests). Default: kernel/domainStore.ts getDomains(). */
    readLegacy?: () => Promise<any[]>;
    /** Write a map with no domains even when the current one has some. */
    allowEmpty?: boolean;
    /** The landing's checked requests (tests). Default: runtime/domain-requests.json checked against the monad. */
    readDeclared?: (served: ReadonlySet<string>) => Promise<DeclaredDomain[]>;
    /** The root namespace for the status (tests). Default: this gateway's root. */
    root?: string;
    /** The apps declared in the tree (tests). Default: this gateway's monad (appTree.ts). */
    readApps?: () => Promise<AppTreeView>;
    /** Where file apps' releases are on this machine (tests). Default: appTree.ts sitesDir(). */
    sitesDir?: string;
}

/** The tree's apps; a failed read is reported and treated as "no declared apps", never as a reason to drop the map. */
async function readAppsFromMonad(): Promise<AppTreeView> {
    const { root, read } = await monadTreeReader();
    return readAppTree(root, read);
}

// Projects the domains this gateway serves into a minimal JSON routing table for OpenResty: the tree (domainTree.ts:
// the root's own domains and the ones it approved), then, during the transition, the legacy store for names the tree
// does not have. A read that fails throws BEFORE anything is written, so the router keeps the map it has; a tree that
// answers with nothing at all, while the current map has domains, is not applied unless asked (allowEmpty): that is far
// more often a lost index than an operator who removed everything. A tree that says why a domain is not served is applied.
// Uses atomic write (tmp → rename) so Lua never reads a partially-written file.
// Bumps the version file after the JSON is in place — this is what triggers hot-reload.
export async function generateDomainMap(options: GenerateDomainMapOptions = {}): Promise<string> {
    const tree = await (options.readTree ?? readTreeFromMonad)();
    const legacy = await (options.readLegacy ?? (async () => (await import('../kernel/domainStore.js')).getDomains()))();
    for (const n of tree.notServed) console.warn(`[domain-map] ${n.domain}: not served (${n.reason}${n.detail ? `: ${n.detail}` : ''})`);
    const fromTree = new Set(tree.served.map((d) => d.domain));
    try {
        const declared = await (options.readDeclared ?? readDeclaredFromMonad)(fromTree);
        const root = options.root ?? (await import('../kernel/netgetMonadProcess.js')).getGatewayRootNamespace();
        writeDomainStatus(root, tree, declared, (d) => certOnDisk(d) !== null);
    } catch (e) {
        console.warn(`[domain-map] domain status not written: ${e instanceof Error ? e.message : String(e)}`);
    }
    const rows: any[] = mergeDomains(tree, legacy);
    const domains: Record<string, DomainRoute> = {};

    // Apps declared in the tree (appTree.ts, docs/AppsInTheTree.md). A domain pointing at `app:<name>` of a FILE app
    // is served from that app's live release on this machine; a process app keeps resolving live through the registry.
    let apps: AppTreeView = { served: [], notServed: [] };
    try {
        apps = await (options.readApps ?? readAppsFromMonad)();
    } catch (e) {
        console.warn(`[domain-map] apps not read from the tree: ${e instanceof Error ? e.message : String(e)}`);
    }
    for (const n of apps.notServed) console.warn(`[domain-map] app ${n.name}: not served (${n.reason}${n.detail ? `: ${n.detail}` : ''})`);
    const fileApps = new Map(apps.served.filter((a) => FILE_ENTRIES.includes(a.entry)).map((a) => [a.name, a]));
    const sites = options.sitesDir ?? sitesDir(getNetgetDataDir());

    for (let row of rows) {
        if (!row.domain) continue;

        const key = row.domain.toLowerCase();
        if (isReservedLocalDomain(key)) continue;
        if (!row.type) continue;
        // `*` is valid only as `*.<name>`: anything else is not a route (a pattern the router could read two ways).
        if (!isValidDomainPattern(key)) {
            console.warn(`[domain-map] ${key}: not projected (a wildcard is only valid as *.<name>)`);
            continue;
        }

        // `app:<name>` of a file app declared in the tree -> its release folder, or not served when this machine lacks it.
        const fileApp = (row.type === 'server' || row.type === 'proxy') ? fileApps.get(String(appNameOfTarget(row.target) ?? '').toLowerCase()) : undefined;
        if (fileApp) {
            const folder = releaseFolder(fileApp, sites);
            if (!folder) {
                console.warn(`[domain-map] ${key}: not projected (app ${fileApp.name} release ${fileApp.release} is not on this machine under ${sites})`);
                continue;
            }
            row = { ...row, type: 'static', target: folder };
        }

        const type: DomainRoute['type'] =
            row.type === 'static' ? 'static'
            : row.type === 'server' ? 'server'
            : row.type === 'redirect' ? 'redirect'
            : 'proxy';

        const ssl: DomainRoute['ssl'] =
            (row.sslCertificate && row.sslCertificateKey)
                ? { enabled: true, cert: row.sslCertificate, key: row.sslCertificateKey }
                : { enabled: false };

        const route: DomainRoute = { type, ssl };

        // The projection is the last gate before the router: what the store refuses on the way in is refused here too
        // (a record edited by hand, written by an older version). A route that fails is not projected, so the router
        // never sees a destination the gateway itself would not have accepted.
        {
            const registeredPorts = registeredMonadPorts();
            const wanted = type === 'static' ? row.target : row.target ?? '';
            const checked = checkRouteTarget(type, wanted, { registeredPorts });
            if (checked.ok === false && !(row.type === 'main_server')) {
                console.warn(`[domain-map] ${key}: not projected (${checked.code}: ${checked.reason})`);
                continue;
            }
        }

        if (type === 'static') {
            if (!row.target) continue;
            route.root = row.target ?? undefined;
        } else if (type === 'redirect') {
            if (!row.target) continue;
            route.target = row.target;
        } else if (type === 'server') {
            if (!row.target) continue;
            route.target = row.target ?? undefined;
            route.protocol = 'http';
        } else {
            if (row.target) route.target = row.target;
            route.protocol = 'http';
        }

        // A static folder has nothing to carve out of; a dynamic route may carry connections. A list that fails any
        // rule is not projected at all (a partial list would silently change which path goes where).
        if (type !== 'static' && type !== 'redirect' && Array.isArray(row.connections) && row.connections.length > 0) {
            const checked = checkDoorConnections(row.connections, registeredMonadPorts());
            if (checked.ok) route.connections = checked.connections;
        }

        // A wildcard route to an app is served only from the identity it was bound to at declaration. A record with no
        // identity (written by hand, or by a version that did not bind) is projected as such and the router refuses it,
        // never serving "whoever is registered under that name".
        if (key.startsWith('*.') && row.identity && appNameOfTarget(row.target)) route.identity = row.identity;

        domains[key] = route;
    }

    const outPathCheck = getDomainMapPath();
    // Only when the tree says nothing at all (no domain served, none refused with a reason): a tree that names a domain
    // and says why it is no longer served (CONFIG_CHANGED, ...) is an answer, and taking that domain away is the point.
    const treeSaysNothing = tree.served.length === 0 && tree.notServed.length === 0;
    if (!options.allowEmpty && treeSaysNothing && Object.keys(domains).length === 0 && fs.existsSync(outPathCheck)) {
        try {
            const current = JSON.parse(fs.readFileSync(outPathCheck, 'utf8'));
            if (current?.domains && Object.keys(current.domains).length > 0) {
                console.warn('[domain-map] the new map would have no domains: the current one is kept');
                return outPathCheck;
            }
        } catch { /* an unreadable current map is replaced */ }
    }

    const map: DomainMap = {
        version: 1,
        generatedAt: new Date().toISOString(),
        node: { hostname: os.hostname() },
        domains,
        roots: await installationRoots(),
    };

    const outPath = getDomainMapPath();
    const tmpPath = outPath + '.tmp';
    const runtimeDir = path.dirname(outPath);
    fs.mkdirSync(runtimeDir, { recursive: true });

    const content = JSON.stringify(map, null, 2);
    try {
        // Atomic write: JSON is fully in place before version file is bumped.
        fs.writeFileSync(tmpPath, content, 'utf8');
    } catch (error: any) {
        if (error?.code !== 'EACCES') throw error;
        // The runtime dir may be owned by another user (e.g. www-data, from
        // the OpenResty worker writing apps.json there first). Self-heal by
        // reclaiming ownership for the current user, then retry once.
        reclaimRuntimeDirOwnership(runtimeDir);
        fs.writeFileSync(tmpPath, content, 'utf8');
    }
    fs.renameSync(tmpPath, outPath);

    // Version bump signals Lua workers to hot-reload.
    fs.writeFileSync(getDomainMapVersionPath(), String(Date.now()), 'utf8');

    return outPath;
}

// Make the runtime dir shareable between the CLI user and the OpenResty
// worker user (e.g. www-data), which may have created it first while writing
// apps.json on a fresh install. Rather than transferring ownership (which
// could lock www-data out of apps.json), put the dir in the current user's
// group, make it group-writable, and set the setgid bit so new files
// (apps.json, domain-map.json, etc.) inherit that group regardless of which
// process creates them. Best-effort: requires passwordless-capable sudo
// (the same install/repair flow already needs sudo for OpenResty itself).
function reclaimRuntimeDirOwnership(runtimeDir: string): void {
    const gid = process.getgid?.();
    if (gid == null) return;
    spawnSync('sudo', ['chgrp', '-R', String(gid), runtimeDir], { stdio: 'ignore' });
    spawnSync('sudo', ['chmod', '-R', 'g+rwX', runtimeDir], { stdio: 'ignore' });
    spawnSync('sudo', ['chmod', 'g+s', runtimeDir], { stdio: 'ignore' });
}

// Signals OpenResty (or nginx) to gracefully reload workers.
// Only needed when nginx.conf itself changes (e.g. first gateway activation).
// Subsequent domain-map changes are picked up automatically by the Lua timer.
export function reloadNginx(): void {
    for (const bin of ['openresty', 'nginx']) {
        const r = spawnSync(bin, ['-s', 'reload'], { encoding: 'utf8' });
        if (!r.error && r.status === 0) return;
    }
}

export interface SyncDomainsOptions {
    /** Ask the CA for a domain's certificate (HTTP-01 over the webroot). Omitted: no ACME (only the map and the status). */
    provision?: (domain: string) => Promise<{ ok: boolean; message: string }>;
    /** True when this machine already holds a usable certificate. Default: the certificate files exist on disk. */
    hasCert?: (domain: string) => boolean;
    now?: () => number;
    /** Overrides for tests (see GenerateDomainMapOptions). */
    readTree?: () => Promise<DomainTreeView>;
    readLegacy?: () => Promise<any[]>;
}

/**
 * One pass of the gateway over the tree: read it once; ask for the certificates the served domains lack (domainAcme.ts:
 * only served domains, with backoff after a failure); then write the routing table and the landing's status. This is
 * the only way anything here reaches the CA, and `netget domains-sync` is this function.
 */
export async function syncDomainsFromTree(options: SyncDomainsOptions = {}) {
    const tree = await (options.readTree ?? readTreeFromMonad)();
    let acme: unknown = 'skipped';
    if (options.provision) {
        const { provisionTreeCerts } = await import('./domainAcme.js');
        acme = await provisionTreeCerts(tree.served, {
            hasCert: options.hasCert ?? ((d) => certOnDisk(d) !== null),
            provision: options.provision,
            attemptsPath: path.join(getNetgetDataDir(), 'runtime', 'acme-attempts.json'),
            ...(options.now ? { now: options.now } : {}),
        });
    }
    await generateDomainMap({ readTree: async () => tree, ...(options.readLegacy ? { readLegacy: options.readLegacy } : {}) });
    return { tree, acme };
}
