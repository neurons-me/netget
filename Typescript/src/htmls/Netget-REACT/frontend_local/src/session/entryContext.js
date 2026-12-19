// What ONE entry composes, from the context that was resolved. Pure: no React, no window, no network.
//
// Every door mounts the SAME entry: the this.gui shell (`<Cleaker>`) in namespace mode, with no app document over it.
// The first encounter is the namespace's own landing (Storybook "Getting Started/Namespace -> 1 · Namespace only"): the
// QR.me alone. The address contributes which namespace this page links to and where it is reached (resolveEntry):
//
//   namespace  a namespace's own door (cleaker.me, www, a handle): the monad handed this page its namespace.
//   gateway    any other door: the machine's own address (127.0.0.1, root mode: the page IS the gateway's namespace),
//              the declared main server (netget.site), localhost, whatever nginx serves statically.
//   host       local.host: this machine's own dashboard, a different surface that is not a composition of this app.
//
// The panel (NETGET_DOCUMENT: Dashboard, Domains, Logs, …) is gone for now. What netget offers next hangs from the
// person's tree once they connect their .me; the capability resolvers it will need stay in gatewayCapabilities.js.
// On a namespace's origin (localhost, cleaker.me, a handle) /netget is still a POINTER to the machine's own door
// (offerGatewayDocument.js atPanelPointer / machinePanelAddress; GRO-50).
import { frontendRole, rootNamespaceOf, mainServerDoor, isMachineHost } from './providerBoot.js';

export const ENTRY_KINDS = Object.freeze(['namespace', 'gateway', 'host']);

const lower = (value) => String(value || '').trim().toLowerCase();

/** The namespace the machine's own door (127.0.0.1) shows when the gateway declares none: a default, never the signer by
 * itself -- the person may edit the QR.me address, and whichever namespace is set signs (session/gatewayConnect.js). */
export const DEFAULT_MACHINE_NAMESPACE = 'localhost';

/**
 * @param {{ host: string, boot: object|null, declared: object|null, pathname: string }} input
 *   `boot`: what the monad that served the page said (window.__MONAD_NAMESPACE_PROVIDER_BOOT__), or null.
 *   `declared`: what the gateway says (/main-server-namespace), or null when it did not answer.
 */
export function resolveEntry({ host, boot, declared, pathname }) {
  const role = frontendRole({ host, boot });
  if (role === 'host') return { kind: 'host' };
  if (role === 'cleaker') {
    // The monad said which namespace this page links to: its root (a handle's own namespace is never composed from the
    // handle: that made jabellae.jabellae.cleaker.me). With no monad at all (local.cleaker) the address is only a draft.
    const root = rootNamespaceOf(boot);
    return {
      kind: 'namespace',
      namespace: root || lower(host),
      namespaceSource: root ? 'declared' : 'address',
      isMainServerDoor: false,
      canonicalPath: null,
      semanticPath: '/',
      // The page IS the namespace (rule 1): its own interface, no app's brand over it. netget is one of its routes (/netget).
      brand: null,
    };
  }
  // Root mode (docs/MachineAndNamespace.md): the machine's own address. The page IS the gateway's own namespace -- the one
  // this machine declares it answers as, else `localhost` (netget's default for this door; editable on the QR.me) -- and
  // is netget's site (App.jsx: Cleaker `site` + netget's brand and pages under /netget); arriving at "/" enters /netget.
  if (isMachineHost(host)) {
    const declaredNamespace = lower(declared && declared.namespace);
    const p = String(pathname || '').replace(/\/+$/, '');
    return {
      kind: 'gateway',
      rootMode: true,
      namespace: declaredNamespace || DEFAULT_MACHINE_NAMESPACE,
      // The default is netget's own rule for this door, so the shell takes it as the namespace (with 'address' it would
      // fall back to the IP literal and then to its built-in root). The person may still edit it on the QR.me.
      namespaceSource: 'declared',
      isMainServerDoor: false,
      // netget is this door's site: arriving at the machine's address ("/") enters its home, /netget
      canonicalPath: p === '' ? '/netget' : null,
      semanticPath: '/',
      brand: null,
    };
  }
  const door = mainServerDoor({ host, declared, pathname });
  return {
    kind: 'gateway',
    namespace: door.namespace,
    namespaceSource: door.isMainServerDoor ? 'declared' : 'address',
    isMainServerDoor: door.isMainServerDoor,
    canonicalPath: door.canonicalPath,
    // Where the position label points inside the namespace. Only what a door DECLARES counts: the main server's door is
    // the namespace's `netget` node; everywhere else the label is the namespace's root.
    semanticPath: door.isMainServerDoor ? '/netget' : '/',
    // Dashboard and URL are not in the rail for now. The main server's own door enters at the namespace's netget node, so
    // its directory views (Users, Blockchain) are left out of the rail there too. Icons only: the pages and routes remain.
    hideBarItems: door.isMainServerDoor ? ['users', 'blockchain', 'url', 'dashboard'] : ['url', 'dashboard'],
    // No app is drawn over the namespace any more (the panel is gone), so no app brand either.
    brand: null,
  };
}

/** Whether resolving this door needs the gateway's declaration (/main-server-namespace): a namespace door was already told. */
export function needsDeclaration({ host, boot }) {
  return frontendRole({ host, boot }) === 'gateway';
}
