// netget as the SITE of the machine's own door (127.0.0.1, root mode): the namespace's shell (Cleaker in `site` mode) with
// netget's brand and its pages, the same composition as Storybook "Getting Started/Namespace -> 4 · A gateway door".
// The QR.me is the person's (their paths open in their namespace's own tab); netget's pages unfold out of its brand.
//
// Read-only. The pages read what this gateway already answers, same origin, no credentials beyond the page's own:
//   GET /main-server-namespace  -> { namespace, mainServerName }
//   GET /apps-tree              -> { root, apps[], notServed[] }
//   GET /domains                -> { domains[] }
// Nothing here writes: mounting, pointing, changing and disconnecting stay where they were (the owner's LocalRootPanel).
import { useEffect, useState } from 'react';
import { NetgetMachineView } from 'this.gui/react';

export const NETGET_BRAND = { label: 'Netget', icon: 'cable' };

// The site's pages, under /netget (the namespace's own landing stays "/").
export const NETGET_SITE_ROUTE = '/netget';
export const NETGET_SITE_DOCUMENT = {
  GUI: { children: { content: { children: {
    netget: { label: 'Netget', component: 'Netget', route: NETGET_SITE_ROUTE, icon: 'cable' },
    namespaces: { label: 'Namespaces', component: 'NetgetNamespaces', route: `${NETGET_SITE_ROUTE}/namespaces`, icon: 'account_tree' },
  } } } },
};

const getJson = (path, signal) => fetch(path, { cache: 'no-store', credentials: 'same-origin', signal, headers: { accept: 'application/json' } })
  .then((res) => (res.ok ? res.json() : null))
  .catch(() => null);

const list = (v) => (Array.isArray(v) ? v : []);

/** What netget answers, shaped for NetgetMachineView. Exported for tests. */
export function machineFromAnswers({ declared, appsTree, domains, address }) {
  const root = String((appsTree && appsTree.root) || (declared && declared.namespace) || '').trim().toLowerCase();
  const mainServer = (declared && declared.mainServerName) || null;
  const namespaces = root ? [{ name: root, source: 'installation', monad: 'netget', live: Boolean(appsTree && appsTree.success !== false) }] : [];
  const domainRows = list(domains && domains.domains).map((d) => (typeof d === 'string' ? { domain: d } : {
    domain: String(d.domain || d.name || ''),
    type: d.type,
    subdomain: d.subdomain,
    target: d.target,
    tlsConfigured: typeof d.tlsConfigured === 'boolean' ? d.tlsConfigured : undefined,
  })).filter((d) => d.domain);
  const branches = root ? {
    [root]: { apps: list(appsTree && appsTree.apps), notServed: list(appsTree && appsTree.notServed), domains: domainRows },
  } : {};
  return { mainServer, address, namespaces, branches };
}

export function NetgetHome() {
  return (
    <div style={{ padding: '12vh 8vw 0', maxWidth: 680 }} data-gui-node-id="GUI.window.layout.content.netget.home">
      <div style={{ letterSpacing: '0.2em', textTransform: 'uppercase', fontSize: 12, opacity: 0.6 }}>netget</div>
      <h1 style={{ margin: '8px 0 12px' }}>This machine's gateway</h1>
      <p style={{ opacity: 0.75, lineHeight: 1.6 }}>
        netget routes this machine's names to the monads that answer for them: it mounts, points, changes and disconnects.
        Your identity is not here: it is the QR in the corner, in the namespace this gateway serves.
      </p>
    </div>
  );
}

export function NetgetNamespaces() {
  const [machine, setMachine] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    Promise.all([
      getJson('/main-server-namespace', controller.signal),
      getJson('/apps-tree', controller.signal),
      getJson('/domains', controller.signal),
    ]).then(([declared, appsTree, domains]) => {
      clearTimeout(timer);
      setMachine(machineFromAnswers({ declared, appsTree, domains, address: typeof window !== 'undefined' ? window.location.host : '' }));
    });
    return () => { clearTimeout(timer); controller.abort(); };
  }, []);
  if (!machine) return <div style={{ padding: 24, opacity: 0.6 }} data-netget-loading="">Reading this gateway…</div>;
  return (
    <NetgetMachineView
      mainServer={machine.mainServer}
      address={machine.address}
      namespaces={machine.namespaces}
      branchOf={(ns) => machine.branches[ns]}
    />
  );
}

export const NETGET_SITE_PAGES = { Netget: NetgetHome, NetgetNamespaces };
