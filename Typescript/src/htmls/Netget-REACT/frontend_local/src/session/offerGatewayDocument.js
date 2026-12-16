// Where the gateway branch (/netget) is drawn, and where it is only a pointer.
//
// The machine's own origin (docs/MachineAndNamespace.md) -- 127.0.0.1 on this Mac (root mode), the declared main server
// name on a VM (netget.site) -- is the gateway's own door. On a namespace's origin (localhost, cleaker.me, a handle),
// /netget stays as a POINTER: it says where the machine's door is and leads there (machinePanelAddress), and never draws
// gateway code in that origin -- admin code does not share an origin, or its storage, with the surface where a person
// signs in (GRO-50).
//
// The panel itself (NETGET_DOCUMENT and offerGatewayDocument) is gone for now: the machine's door shows the namespace's
// bare landing (the QR alone). What it offers next hangs from the person's connected .me tree.

const clean = (p) => {
  const s = String(p == null ? '' : p);
  return s.length > 1 ? s.replace(/\/+$/, '') || '/' : s || '/';
};

/** Routes that belong to the /netget pointer (the gateway branch). The panel's own routes (/home, /domains, /logs, …) are gone. */
export const GATEWAY_BRANCH_ROUTES = Object.freeze(['/netget']);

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
