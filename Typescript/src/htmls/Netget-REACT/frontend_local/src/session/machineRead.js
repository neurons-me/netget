// machineRead.js -- what this gateway answers about its machine, read honestly. No React: plain functions, so the same
// reading can later feed the temporary .me projection of the machine (netget.machine.*) instead of a component.
//
// Rules (2026-12-18 review):
//   * every fact keeps its provenance: which read, who answered, how it went, when;
//   * a failed read is `unreachable` / `not known`, never an empty list; `empty` only from a valid read that listed none;
//   * nothing is inferred from an unrelated answer: /apps-tree answering says the gateway read its tree, not that a monad
//     is alive, and none of these reads names the monad behind a namespace;
//   * an HTML page with 200 is never data.
// Read-only: three GETs this gateway already answers, same origin.

export const MACHINE_SOURCES = Object.freeze({
  declared: '/main-server-namespace',
  appsTree: '/apps-tree',
  domains: '/domains',
});

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const lower = (v) => str(v).toLowerCase();

// The shape each source must have to count as an answer (anything else is `invalid`).
const VALID = {
  declared: (v) => isObj(v) && (v.namespace == null || typeof v.namespace === 'string') && (v.mainServerName == null || typeof v.mainServerName === 'string'),
  appsTree: (v) => isObj(v) && v.success !== false && Array.isArray(v.apps),
  domains: (v) => isObj(v) && v.success !== false && Array.isArray(v.domains),
};

/**
 * One GET, classified. Never throws.
 * @returns {Promise<{ source: string, readState: 'ok'|'unreachable'|'http-error'|'not-json'|'invalid', status?: number, observedAt: string, value?: any }>}
 */
export async function readSource(key, { fetchImpl = globalThis.fetch, signal, now = () => new Date() } = {}) {
  const path = MACHINE_SOURCES[key];
  const base = { key, source: `GET ${path}`, authority: 'this gateway' };
  let res;
  try {
    res = await fetchImpl(path, { cache: 'no-store', credentials: 'same-origin', signal, headers: { accept: 'application/json' } });
  } catch {
    return { ...base, readState: 'unreachable', observedAt: now().toISOString() };
  }
  const observedAt = now().toISOString();
  const status = res.status;
  const type = String((res.headers && res.headers.get && res.headers.get('content-type')) || '');
  if (!res.ok) return { ...base, readState: 'http-error', status, observedAt };
  if (!/\bjson\b/i.test(type)) return { ...base, readState: 'not-json', status, observedAt };
  let value;
  try { value = await res.json(); } catch { return { ...base, readState: 'not-json', status, observedAt }; }
  if (!VALID[key](value)) return { ...base, readState: 'invalid', status, observedAt };
  return { ...base, readState: 'ok', status, observedAt, value };
}

export async function readMachine(opts = {}) {
  const [declared, appsTree, domains] = await Promise.all(['declared', 'appsTree', 'domains'].map((k) => readSource(k, opts)));
  return { declared, appsTree, domains };
}

const why = (r) => (r.readState === 'unreachable' ? 'the gateway did not answer'
  : r.readState === 'http-error' ? `the gateway refused (${r.status})`
  : r.readState === 'not-json' ? 'the gateway answered with a page, not data'
  : r.readState === 'invalid' ? 'the answer had an unexpected shape' : '');

const domainRow = (d) => (typeof d === 'string' ? { domain: d } : {
  domain: str(d && (d.domain || d.name)),
  type: d && d.type,
  subdomain: d && d.subdomain,
  target: d && d.target,
  tlsConfigured: d && typeof d.tlsConfigured === 'boolean' ? d.tlsConfigured : undefined,
});

/**
 * The reads, as what they establish. Pure.
 * @returns {{ mainServer: string|null, mainServerUnknown: boolean, namespaces: object[], namespacesUnknown?: string,
 *   coverage: string, branches: Record<string, object>, sources: object[] }}
 */
export function machineFromReads({ declared, appsTree, domains }) {
  const d = declared.readState === 'ok' ? declared.value : null;
  const t = appsTree.readState === 'ok' ? appsTree.value : null;
  const m = domains.readState === 'ok' ? domains.value : null;

  const declaredRoot = lower(d && d.namespace);
  const treeRoot = lower(t && t.root);
  const root = declaredRoot || treeRoot;

  // The namespace this gateway serves as its own: `declared` only when the gateway declared it. Which monad answers for it
  // and whether that monad is alive are NOT in these reads: left out (the signed runtimes read is where they come from).
  const namespaces = root ? [{
    name: root,
    source: 'installation',
    states: declaredRoot === root ? ['declared'] : ['unknown'],
  }] : [];

  const branches = {};
  if (root) {
    branches[root] = {
      // the apps are only this tree's when the tree is this root's
      ...(t && (!treeRoot || treeRoot === root)
        ? { apps: t.apps, notServed: Array.isArray(t.notServed) ? t.notServed : [] }
        : { error: t ? `the tree read is of ${treeRoot}, not ${root}` : why(appsTree) }),
      ...(m ? { domains: m.domains.map(domainRow).filter((x) => x.domain) } : { domainsUnknown: why(domains) }),
    };
  }

  const established = {
    declared: d ? `namespace ${declaredRoot || '(none)'} · main server ${str(d.mainServerName) || '(none)'}` : undefined,
    appsTree: t ? `root ${treeRoot || '(none)'} · ${t.apps.length} app(s)${t.apps.length === 0 ? ' (empty)' : ''}` : undefined,
    domains: m ? `${m.domains.length} domain(s)${m.domains.length === 0 ? ' (empty)' : ''}` : undefined,
  };
  const sources = [declared, appsTree, domains].map((r) => ({
    source: r.source,
    authority: r.authority,
    readState: r.readState,
    ...(r.status ? { status: r.status } : {}),
    observedAt: r.observedAt,
    ...(established[r.key] ? { established: established[r.key] } : {}),
  }));

  return {
    mainServer: d ? (str(d.mainServerName) || null) : null,
    mainServerUnknown: !d,
    namespaces,
    ...(root ? {} : { namespacesUnknown: why(declared) || why(appsTree) || 'the gateway declared no namespace' }),
    // what this list covers: these reads only know the gateway's own root
    coverage: "Only this gateway's own root: other namespaces and their monads are not read here yet.",
    branches,
    sources,
  };
}
