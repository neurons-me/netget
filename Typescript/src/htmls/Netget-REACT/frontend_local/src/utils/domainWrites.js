// domainWrites.js -- the panel writes domains the way the landing does: signed by whoever is signed in, in their own
// node of the tree (docs/DomainsInTheTree.md). The gateway's server holds no key and writes no domain.
//
//   signed in as the root itself   -> <root>.netget.domains[x]: served as soon as the routing table is rebuilt;
//   signed in as a node of the root -> <node>.netget.domains[x]: a declaration, served once the root approves it;
//   anyone else                     -> refused here (the monad would refuse it too).
//
// A removal is the record written as null (the tree reads it as REMOVED). After a write the gateway is asked to rebuild
// its routing table from the tree (POST /domains/refresh), which writes nothing to the tree.

import { checkDoorConnections } from '../../../../../runtime/doorConnections.ts';
import { checkRouteTarget } from '../../../../../runtime/routeTargets.ts';

/**
 * The destination check the tree applies when it reads the record (runtime/routeTargets.ts): a record that fails it is
 * not served at all, so it is refused here, before signing. Ports of registered monads are checked by the gateway.
 */
export function checkRoute(type, target) {
    const checked = checkRouteTarget(type, target ?? '');
    if (checked.ok) return { ok: true, type: checked.type, target: checked.target };
    return { ok: false, message: checked.reason, code: checked.code };
}

/**
 * The same check the gateway applies to a door's connections (runtime/doorConnections.ts), before anything is signed:
 * a list the generator would drop is refused here, with the entry and the reason. Ports of registered monads are
 * checked again by the gateway, which knows them.
 */
export function checkConnections(connections) {
    const checked = checkDoorConnections(connections ?? []);
    if (checked.ok) return { ok: true, connections: checked.connections };
    const which = checked.index !== undefined ? `línea ${checked.index + 1}: ` : '';
    return { ok: false, message: `${which}${checked.reason}` };
}

export function domainKey(domain) {
    return String(domain || '').trim().toLowerCase().replace(/\./g, '__DOT__');
}

/**
 * Who would sign a write for `rootNamespace`, from the session context (this.gui SeedSessionProvider). A session is
 * always `<user>.<root>` (resolveNetgetSeed.js); whether that identity also holds the root is the monad's to say, on
 * the write itself: the panel tries the root first and, refused, declares in the session's own node.
 */
export function domainWriter(seedCtx, rootNamespace) {
    const root = String(rootNamespace || '').trim().toLowerCase();
    const session = seedCtx && seedCtx.authenticated ? seedCtx.session : null;
    if (!session || typeof session.signAndWrite !== 'function') {
        return { ok: false, reason: 'SIGN_IN', message: 'Inicia sesión con tu .me para escribir dominios.' };
    }
    if (!root) return { ok: false, reason: 'NO_ROOT', message: 'No se sabe el namespace de este gateway.' };
    const namespace = String(seedCtx.semanticNamespace || '').trim().toLowerCase();
    if (namespace === root || namespace.endsWith(`.${root}`)) return { ok: true, root, namespace, session };
    return { ok: false, reason: 'FOREIGN', message: `Tu sesión es de ${namespace || 'otro namespace'}; los dominios de este gateway se escriben desde ${root} o un nodo suyo.` };
}

/** The record the tree holds for a door: what an owner declares, nothing of the machine. */
export function domainRecord({ type, target, connections, identity }) {
    const record = { type: String(type || '').trim().toLowerCase() };
    if (target !== undefined && target !== null && String(target).trim()) record.target = String(target).trim();
    if (Array.isArray(connections) && connections.length) record.connections = connections;
    if (identity) record.identity = String(identity);
    return record;
}

// The monad's answer when the signing key does not hold the namespace written to.
function refusedHere(error) {
    const code = String(error?.code || error?.payload?.error || error?.payload?.code || '');
    return error?.status === 403 || /FORBIDDEN|NOT_OWNER|PROOF_INVALID/.test(code);
}

/**
 * Writes `value` (a record, or null for a removal) at netget.domains[domain]. Into the root when the signing identity
 * holds it (served once the routing table is rebuilt); otherwise into the session's own node (a declaration the root
 * approves). Answers where it went: { where: 'root' | 'node', namespace }.
 */
async function signedDomainWrite(writer, domain, value) {
    const expression = `netget.domains.${domainKey(domain)}`;
    try {
        await writer.session.signAndWrite(expression, value, { namespace: writer.root });
        return { where: 'root', namespace: writer.root };
    } catch (error) {
        if (!refusedHere(error) || writer.namespace === writer.root) throw error;
    }
    await writer.session.signAndWrite(expression, value);
    return { where: 'node', namespace: writer.namespace };
}

export function writeDomain(writer, domain, record) {
    return signedDomainWrite(writer, domain, record);
}

export function removeDomain(writer, domain) {
    return signedDomainWrite(writer, domain, null);
}

/** Asks the gateway to rebuild its routing table from the tree. `request` is the page's gateway fetch. */
export async function refreshRouting(request) {
    const res = await request('/domains/refresh', { method: 'POST', headers: { Accept: 'application/json' } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `${res.status}`);
    return data;
}
