// What ONE entry composes, from the context that was resolved. Pure: no React, no window, no network.
//
// The page used to pick between two apps by the hostname (providerBoot.js frontendRole: a namespace's own hosts got the bare
// Namespace landing, every other host got the Cleaker shell with netget's document). Now every door mounts the SAME entry
// (`<Cleaker>`). What it renders depends on where you are in the tree:
//
//   * the root (a namespace's own door) is the namespace itself: the same shell as Storybook example 1, with only
//     the GUI document. The address contributes which namespace and where it is reached (resolveEntry).
//   * a gateway door (netget.site, localhost, …) is netget's app: the same `<Cleaker>` with NETGET_DOCUMENT and
//     its pages on top of the GUI document, and how that door presents itself (rail icons left out, the node its
//     position label points at). The panel itself is drawn only on the machine's own origin (root mode, or the declared
//     main server's door): on a namespace's origin (localhost, cleaker.me, a handle) /netget is a POINTER that leads there
//     (offerGatewayDocument.js servesPanel / atPanelPointer / machinePanelAddress; GRO-50).
//
// What netget OFFERS on a gateway door is declared once, in NETGET_DOCUMENT. What a person can USE is decided by the
// shell from the SELECTED link and the permissions it grants: Domains and Logs declare `requires: { capability }`
// (gateway:admin, gateway:logs), resolved for the selected gateway with the session through the selected link
// (session/gatewayCapabilities.js). The gateway still authorizes every request.
//
//   namespace  a namespace's own door (cleaker.me, www, a handle): the monad handed this page its namespace.
//   gateway    any other door (netget.site, localhost, whatever nginx serves statically).
//   host       local.host: this machine's own dashboard, a different surface that is not a composition of this app.
import { frontendRole, rootNamespaceOf, mainServerDoor, isMachineHost } from './providerBoot.js';
import { GATEWAY_ADMIN, GATEWAY_LOGS } from './gatewayCapabilities.js';

export const ENTRY_KINDS = Object.freeze(['namespace', 'gateway', 'host']);

const lower = (value) => String(value || '').trim().toLowerCase();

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
  // Root mode (docs/MachineAndNamespace.md): the machine's own address enters netget's app, like the main server's door
  // ("/" is /netget), in the namespace this machine declares it answers as (else none: the address only). The document is
  // offered without the owner check -- reaching loopback is the access; each part keeps its own `requires`, and the
  // gateway still authorizes every request it receives.
  if (isMachineHost(host)) {
    const declaredNamespace = lower(declared && declared.namespace);
    const p = String(pathname || '').replace(/\/+$/, '');
    return {
      kind: 'gateway',
      rootMode: true,
      namespace: declaredNamespace || lower(host),
      namespaceSource: declaredNamespace ? 'declared' : 'address',
      isMainServerDoor: false,
      canonicalPath: p === '/netget' ? '/' : null,
      semanticPath: '/netget',
      hideBarItems: ['users', 'blockchain', 'url', 'dashboard'],
      brand: 'netget',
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
    // Dashboard and URL are not in the rail for now. The main server's own door is netget's app, not the namespace, so its
    // directory views (Users, Blockchain) are not this app's navigation either. Icons only: the pages and routes remain.
    hideBarItems: door.isMainServerDoor ? ['users', 'blockchain', 'url', 'dashboard'] : ['url', 'dashboard'],
    // Any other door is netget's app (case 2): the app's brand, apart from the person's QR.
    brand: 'netget',
  };
}

/** Whether resolving this door needs the gateway's declaration (/main-server-namespace): a namespace door was already told. */
export function needsDeclaration({ host, boot }) {
  return frontendRole({ host, boot }) === 'gateway';
}

// ── the document ───────────────────────────────────────────────────────────────────────────────────────────────────
// Same routes the standalone shell served, so links and bookmarks hold. `needs`: the layer behind this door the page cannot work without;
// when it is off the shell shows the layers panel in its place and dims the sidebar link. `requires`: what the selected link must grant
// before the part is offered (the same declaration on the link and on the page behind its route).
const ADMIN = { capability: GATEWAY_ADMIN };
const LOGS = { capability: GATEWAY_LOGS };

const LEFT = {
  dashboard: { label: 'Dashboard', to: '/home', icon: 'dashboard', placement: 'end' },
  domains: { label: 'Domains', to: '/domains', icon: 'language', requires: ADMIN, placement: 'end' },
  logs: { label: 'Logs', to: '/logs', icon: 'article', requires: LOGS, placement: 'end' },
  machine: { label: 'Machine', to: '/machine', icon: 'memory', placement: 'end' },
  // No Monad item: the GUI's left bar dropped the monad orb (GUI a13ef0da). The /monad page stays, reached by its route.
};

const CONTENT = {
  dashboard: { label: 'Dashboard', component: 'NetgetDashboard', route: '/home', needs: 'backend', note: 'Gateway status (REST: /gateway-identity, /apps).' },
  domains: { label: 'Domains', component: 'NetgetDomains', route: '/domains', needs: 'both', requires: ADMIN, note: 'Domain routing CRUD (REST, stored through the monad).' },
  logs: { label: 'Logs', component: 'NetgetLogs', route: '/logs', needs: 'backend', requires: LOGS, note: 'Nginx log viewer (REST).' },
  machine: { label: 'Machine', component: 'NetgetMachine', route: '/machine', needs: 'monad', note: "This machine: CPU, memory, storage and live requests, as its own monad reports them (self-reported)." },
  monad: { label: 'Monad', component: 'NetgetMonad', route: '/monad', needs: 'monad', note: "This netget's own monad: the surface it reports." },
  // The server answers /apps with this page to a browser and with the registry (JSON) to a program.
  apps: { label: 'Apps', component: 'NetgetDashboard', route: '/apps', needs: 'backend', note: 'The apps registered on this host (same view as the dashboard).' },
  terms: { label: 'Terms', component: 'NetgetTerms', route: '/terms-and-conditions' },
  privacy: { label: 'Privacy', component: 'NetgetPrivacy', route: '/privacy-policy' },
};

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

// One object, created once: the shell memoizes on the document it is given, so a new object per render would recompose (and
// re-register) forever.
export const NETGET_DOCUMENT = deepFreeze({
  GUI: { children: { bars: { children: { left: { children: LEFT } } }, content: { children: CONTENT } } },
});
