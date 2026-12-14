// domainRead.ts -- the one way to read this gateway's domains while two stores exist (docs/DomainsInTheTree.md).
//
// The tree (domainTree.ts) comes first: what the root declares, and what a node declares with the root's approval.
// The legacy kernel store (users.<owner>.domains, kernel/domainStore.ts) answers only for names the tree does not
// have, so a domain moved to the tree is never shadowed by its old record. Certificates are a fact of this machine,
// not of the tree: a tree domain's paths come from disk.
//
// The generator (domainMap.ts) and every reader (CLI menus, panel, deploy) use this, so they all see the same list.
import fs from 'node:fs';
import path from 'node:path';
import { readDomainTree, escapeDomainKey, type DomainTreeView } from './domainTree.js';
import { letsEncryptLiveRoot } from './letsEncryptPaths.js';
import type { DomainRecord } from '../kernel/domainStore.js';
import type { DoorConnection } from './doorConnections.js';

/** Where a record came from: the root's own entry, a node's approved declaration, or the legacy store. */
export type DomainReadSource = 'root' | 'node' | 'legacy';

/** A legacy record's shape (kernel/domainStore.ts), plus where it came from. A tree record fills type, target,
 *  owner, connections, identity and, from disk, the certificate; the other fields are legacy-only. */
export type ReadDomain = DomainRecord & { source: DomainReadSource };

/** The certificate a domain has on this machine (Let's Encrypt layout, letsEncryptPaths.ts). */
export function certOnDisk(domain: string): { cert: string; key: string } | null {
  const live = path.join(letsEncryptLiveRoot(), domain);
  const cert = path.join(live, 'fullchain.pem');
  const key = path.join(live, 'privkey.pem');
  return fs.existsSync(cert) && fs.existsSync(key) ? { cert, key } : null;
}

/**
 * The tree's served domains, then the legacy rows for names the tree lacks. Pure: the caller reads both sides.
 * A legacy row keeps all its fields; a tree row gets its certificate from `certOf`.
 */
export function mergeDomains(
  tree: DomainTreeView,
  legacy: ReadonlyArray<Record<string, any>>,
  certOf: (domain: string) => { cert: string; key: string } | null = certOnDisk,
): ReadDomain[] {
  // Every name the tree speaks for -- served, or not served for a reason (removed, changed, invalid) -- is the tree's:
  // an old record of the same name never comes back through the fallback.
  const fromTree = new Set([...tree.served, ...tree.notServed].map((d) => d.domain.toLowerCase()));
  const out: ReadDomain[] = tree.served.map((d) => {
    const disk = certOf(d.domain);
    return {
      domain: d.domain,
      type: d.type,
      ...(d.target !== undefined ? { target: d.target } : {}),
      owner: d.owner,
      ...(Array.isArray(d.connections) ? { connections: d.connections as DoorConnection[] } : {}),
      ...(d.identity ? { identity: d.identity } : {}),
      ...(disk ? { sslCertificate: disk.cert, sslCertificateKey: disk.key } : {}),
      semanticPath: `${d.owner}.netget.domains.${escapeDomainKey(d.domain)}`,
      source: d.source,
    };
  });
  for (const row of legacy) {
    if (!row?.domain || fromTree.has(String(row.domain).toLowerCase())) continue;
    out.push({ ...(row as DomainRecord), domain: String(row.domain), source: 'legacy' });
  }
  return out;
}

/** The tree reader for this gateway's monad (the machine's own credential: it reads, it never writes). */
export async function monadTreeReader() {
  const { getNetgetMonadOrigin, getGatewayRootNamespace } = await import('../kernel/netgetMonadProcess.js');
  const { readFromMonad } = await import('../kernel/monadHttpClient.js');
  const origin = await getNetgetMonadOrigin();
  return {
    root: getGatewayRootNamespace(),
    read: async (namespace: string, p: string) => (await readFromMonad(origin, namespace, p)).value,
  };
}

/** The tree as this gateway's monad holds it. Throws when the read fails (never an empty answer for a failure). */
export async function readTreeFromMonad(): Promise<DomainTreeView> {
  const { root, read } = await monadTreeReader();
  return readDomainTree(root, read);
}

export interface ReadDomainsOptions {
  readTree?: () => Promise<DomainTreeView>;
  readLegacy?: () => Promise<ReadonlyArray<Record<string, any>>>;
  certOf?: (domain: string) => { cert: string; key: string } | null;
}

async function legacyRows(): Promise<ReadonlyArray<Record<string, any>>> {
  return (await import('../kernel/domainStore.js')).getDomains() as Promise<any[]>;
}

/** Every domain of this gateway: tree first, legacy for the rest. */
export async function readDomains(options: ReadDomainsOptions = {}): Promise<ReadDomain[]> {
  const [tree, legacy] = await Promise.all([
    (options.readTree ?? readTreeFromMonad)(),
    (options.readLegacy ?? legacyRows)(),
  ]);
  return mergeDomains(tree, legacy, options.certOf);
}

/** One domain by name (case-insensitive), from the same merged view. */
export async function readDomain(domain: string, options: ReadDomainsOptions = {}): Promise<ReadDomain | undefined> {
  const wanted = String(domain || '').trim().toLowerCase();
  if (!wanted) return undefined;
  return (await readDomains(options)).find((d) => d.domain.toLowerCase() === wanted);
}
