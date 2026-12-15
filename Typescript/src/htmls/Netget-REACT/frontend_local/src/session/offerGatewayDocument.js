// Whether netget's document (the gateway branch at /netget) should be offered.
//
// The visitor sees the namespace itself (Storybook example 1). The panel (NETGET_DOCUMENT: Dashboard, Domains, Logs, …)
// lives only on the MACHINE's own origin (docs/MachineAndNamespace.md): 127.0.0.1 on this Mac (root mode), the declared
// main server name on a VM (netget.site, for its owner: the existing gateway:admin check -- signed /check-auth
// isOwner/isAdmin, or a stored admin session). On a namespace's origin (localhost, cleaker.me, a handle), /netget stays,
// as a POINTER: it says where the panel is and leads there (machinePanelAddress), and never draws the panel in that
// origin -- admin code does not share an origin, or its storage, with the surface where a person signs in (GRO-50).
import { GATEWAY_ADMIN } from './gatewayCapabilities.js';

const clean = (p) => {
  const s = String(p == null ? '' : p);
  return s.length > 1 ? s.replace(/\/+$/, '') || '/' : s || '/';
};

/** Routes that belong to the /netget pointer (the gateway branch), plus /netget itself. */
export const GATEWAY_BRANCH_ROUTES = Object.freeze([
  '/netget',
  '/home',
  '/domains',
  '/logs',
  '/monad',
  '/machine',
  '/apps',
  '/terms-and-conditions',
  '/privacy-policy',
]);

/**
 * Is this the /netget pointer?
 * The main server's door (netget.site) enters there, whatever the address bar shows
 * ("/" on that door is /netget). On any other door, only the gateway branch's paths count.
 */
export function atGatewayPointer({ entry, pathname }) {
  if (entry && (entry.isMainServerDoor || entry.rootMode)) return true;
  const path = clean(pathname);
  return GATEWAY_BRANCH_ROUTES.some((route) => path === route || path.startsWith(`${route}/`));
}

/** Is this door the machine's own panel origin (root mode, or the declared main server's door)? Only there is the panel drawn. */
export function servesPanel(entry) {
  return Boolean(entry && (entry.rootMode || entry.isMainServerDoor));
}

/** On a namespace's origin, at the gateway branch: the pointer to the machine's panel, not the panel. */
export function atPanelPointer({ entry, pathname }) {
  return !servesPanel(entry) && atGatewayPointer({ entry, pathname });
}

const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const isLoopbackName = (h) => h === 'localhost' || h.endsWith('.localhost');

/**
 * Where the pointer leads: the machine's panel. Derived from what the gateway declares (/main-server-namespace), never a
 * fixed name: the main server name when one is declared (a VM: https://netget.site/), else the machine's own address on
 * the scheme and port this page came over (this Mac: http://127.0.0.1/netget, which root mode answers as "/"). The
 * machine's address is only offered from a loopback name (localhost): from anywhere else it would point at the
 * visitor's own machine. null when there is nowhere to point.
 *
 * @param {{ declared?: { mainServerName?: string|null }|null, host?: string, protocol?: string, port?: string }} input
 * @returns {string|null}
 */
export function machinePanelAddress({ declared, host, protocol, port }) {
  const main = String((declared && declared.mainServerName) || '').trim().toLowerCase();
  if (main && HOST_NAME.test(main)) return `https://${main}/`;
  const h = String(host || '').trim().toLowerCase();
  if (!isLoopbackName(h)) return null;
  const scheme = protocol === 'https:' ? 'https:' : 'http:';
  const p = /^\d{1,5}$/.test(String(port || '')) ? `:${port}` : '';
  return `${scheme}//127.0.0.1${p}/netget`;
}

/**
 * Should the shell be given NETGET_DOCUMENT?
 * Fail closed: not at the pointer, not the machine's panel origin, or the existing admin check does not pass, or it throws.
 *
 * @param {{ session: object|null, entry: object, pathname: string, resolvers: object, scope?: string, signal?: AbortSignal }} input
 * @returns {Promise<boolean>}
 */
export async function offerGatewayDocument({ session, entry, pathname, resolvers, scope, signal }) {
  if (!atGatewayPointer({ entry, pathname })) return false;
  // A namespace's origin only points at the panel (atPanelPointer): the document is never offered there, to anyone.
  if (!servesPanel(entry)) return false;
  // Root mode: being on the machine is the access (docs/MachineAndNamespace.md). Offering a document grants nothing:
  // parts keep their `requires`, the gateway authorizes every request.
  if (entry && entry.rootMode) return true;
  const resolve = resolvers && resolvers[GATEWAY_ADMIN];
  if (typeof resolve !== 'function') return false;
  try {
    return Boolean(await resolve({
      session: session || { authenticated: false, me: null },
      scope,
      signal,
    }));
  } catch {
    return false;
  }
}
