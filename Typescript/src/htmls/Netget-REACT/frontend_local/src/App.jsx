import { useEffect, useState } from 'react';
import { LauncherPopoverProvider } from 'this.gui';
import { SeedSessionProvider, HostSurface, Cleaker, Me } from 'this.gui/react';
import { resolveNetgetSeedFromCredentials, netgetMonadTransportOrigin } from './session/resolveNetgetSeed.js';
import { readProviderBoot, frontendRole, isMachineHost } from './session/providerBoot.js';
import { resolveEntry, needsDeclaration } from './session/entryContext.js';
import { atPanelPointer } from './session/offerGatewayDocument.js';
import GatewayPointer from './session/GatewayPointer.jsx';
import { useLocalClaim } from './session/useLocalClaim.js';
import LocalRootPanel from './session/LocalRootPanel.jsx';
import { NETGET_BRAND, NETGET_SITE_DOCUMENT, NETGET_SITE_PAGES } from './session/netgetSite.jsx';

// ONE entry for every door: the this.gui shell (Cleaker) in namespace mode, and nothing else -- no app document, no
// pages, no brand. The first encounter is the namespace's own landing (Storybook "Getting Started/Namespace ->
// 1 · Namespace only"): the QR.me alone; pressing it opens the Username, the gear opens QR.Position and .themes.
// On 127.0.0.1 (root mode) the page IS the gateway's own namespace (entryContext.js).
//
// The panel (Dashboard, Domains, Logs, …) is gone for now. Whatever netget offers next is a node of the person's tree,
// reached by connecting their .me -- not a second app drawn over the namespace.
//
// The address bar does not pick an app: it contributes CONTEXT. Which namespace this page links to, and where it is
// reached, is what the monad that served the page said (a namespace's own door) or what the gateway declares
// (/main-server-namespace); only when neither did, the hostname is a draft of it (see session/entryContext.js).
const HOST_NAME = typeof window !== 'undefined' ? window.location.hostname : '';
const PROVIDER_BOOT = readProviderBoot();

// What the gateway says about itself. null when it did not answer (then the address bar's host is the namespace, as
// before). A bounded wait: the page must not hang on a refused or slow route.
function readDeclaredMainServer(signal) {
  return fetch('/main-server-namespace', { cache: 'no-store', credentials: 'same-origin', signal })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
}

// The address-bar path, including pushState/replaceState (the shell's links do not fire popstate).
function usePagePath() {
  const [path, setPath] = useState(() => (typeof window === 'undefined' ? '/' : window.location.pathname));
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const sync = () => setPath(window.location.pathname);
    const { pushState, replaceState } = window.history;
    // Deferred: the shell may replace the URL while it renders, and this state belongs to another component (EntryApp).
    const later = () => queueMicrotask(sync);
    window.history.pushState = function pushStatePatched(...args) { const result = pushState.apply(this, args); later(); return result; };
    window.history.replaceState = function replaceStatePatched(...args) { const result = replaceState.apply(this, args); later(); return result; };
    window.addEventListener('popstate', sync);
    return () => {
      window.history.pushState = pushState;
      window.history.replaceState = replaceState;
      window.removeEventListener('popstate', sync);
    };
  }, []);
  return path;
}

const resolveHere = (declared) => resolveEntry({ host: HOST_NAME, boot: PROVIDER_BOOT, declared, pathname: window.location.pathname });

// The machine's own door: 127.0.0.1 (root mode), or localhost when netget itself served it (no monad's boot). Only there
// does the QR.me claim the gateway / ask the standing (session/useLocalClaim.js); every other door is untouched.
const isLocalMachineDoor = (entry) => Boolean(entry && entry.kind === 'gateway' && (isMachineHost(HOST_NAME) || HOST_NAME === 'localhost'));
const ENV = typeof import.meta !== 'undefined' && import.meta.env ? import.meta.env : {};

function EntryApp() {
  const pathname = usePagePath();
  // A namespace door was already told its namespace by the monad: nothing to ask. Any other door asks the gateway which door
  // it is. undefined = still asking; otherwise the resolved entry.
  const asks = needsDeclaration({ host: HOST_NAME, boot: PROVIDER_BOOT });
  const [entry, setEntry] = useState(() => (asks ? undefined : resolveHere(null)));
  // What the gateway declared (/main-server-namespace), kept for the /netget pointer. undefined: not asked (a namespace door).
  const [declaredHere, setDeclaredHere] = useState(undefined);
  useEffect(() => {
    if (!asks) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    let cancelled = false;
    readDeclaredMainServer(controller.signal).then((declared) => {
      clearTimeout(timer);
      if (cancelled) return;
      const resolved = resolveHere(declared);
      setDeclaredHere(declared);
      // Before Cleaker mounts: an old link to "/netget" on the machine's own door is "/" (the namespace's root).
      if (resolved.canonicalPath) {
        window.history.replaceState(window.history.state, '', `${resolved.canonicalPath}${window.location.search}${window.location.hash}`);
      }
      setEntry(resolved);
    });
    return () => { cancelled = true; clearTimeout(timer); controller.abort(); };
  }, [asks]);
  const local = useLocalClaim({ entry, enabled: isLocalMachineDoor(entry), transportOrigin: netgetMonadTransportOrigin(), env: ENV });
  if (entry === undefined) return null;
  // A namespace's origin at /netget: the pointer to the machine's own door, never a panel in this origin (GRO-50).
  if (atPanelPointer({ entry, pathname })) {
    return <GatewayPointer namespace={entry.namespace || HOST_NAME} declared={declaredHere} />;
  }
  return (
    <LauncherPopoverProvider>
      <Me>
        <Cleaker
          namespace={entry.namespace || HOST_NAME}
          namespaceSource={entry.namespaceSource}
          transport={netgetMonadTransportOrigin()}
          resolveSeedFromCredentials={resolveNetgetSeedFromCredentials}
          hideBarItems={entry.hideBarItems}
          semanticPath={entry.semanticPath}
          // the machine's own door: netget is the site over the gateway's namespace (its brand and pages, /netget)
          {...(entry.rootMode ? { site: true, brand: NETGET_BRAND, document: NETGET_SITE_DOCUMENT, pages: NETGET_SITE_PAGES } : {})}
          {...(local.enabled ? { identityConnect: local.identityConnect, onNamespaceChange: local.onNamespaceChange, standing: local.standing } : {})}
        />
        {local.enabled && local.owner && (
          <LocalRootPanel root={local.root} runtimes={local.runtimes} users={local.users} onRefresh={local.refreshRuntimes} busy={local.busy} host={HOST_NAME} />
        )}
      </Me>
    </LauncherPopoverProvider>
  );
}

// One composed entry for every door. The only other surface is local.host: this machine's own hardware/activity dashboard
// (HostSurface -- CPU/RAM/storage gauges, self-reported, not verified by the mesh, plus a live request feed), pointed at
// netget's own monad. It is a different surface, not a different composition of this app.
const ROLE = frontendRole({ host: HOST_NAME, boot: PROVIDER_BOOT });

const App = () => (
  ROLE === 'host' ? (
    <SeedSessionProvider
      transportOrigin={netgetMonadTransportOrigin()}
      resolveSeedFromCredentials={resolveNetgetSeedFromCredentials}
      sessionBackend="cleaker"
    >
      <LauncherPopoverProvider>
        <HostSurface endpoint={netgetMonadTransportOrigin()} />
      </LauncherPopoverProvider>
    </SeedSessionProvider>
  ) : (
    <EntryApp />
  )
);

export default App;
