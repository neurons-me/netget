// domainTree.ts -- the domains this gateway serves, read from the namespace tree (docs/NamespaceNetgetModel.md).
//
//   <root>/netget.domains["x"]        the root's own domains (signed by the root's owner; seeded at install)
//   <root>/netget.hosting["x"]        the root's approval of a domain declared under a node:
//                                       { owner: "<node namespace>", configHash: "<sha256 of the declaration>" }
//   <node>/netget.domains["x"]        the node's declaration (signed by the node's owner)
//
// A node's domain is served only when the root approved THAT declaration: the approval names the node and carries the
// hash of the record it approved, so a declaration changed afterwards (another target, another type) is not served
// until it is approved again. The monad refuses every one of these writes without the right .me signature
// (modules/monad: netget.* needs the node's claim and its owner's signature; netget.hosting exists only at the root).
//
// Precedence, the same whatever order things are read in: the root's own entry for a name wins over an approval for
// that name; an exact name is a different key from a wildcard (the router tries the exact one first). A node never
// declares a wildcard. (The legacy store, users.netget.domains written by this installation's own token before the
// tree, is merged by the caller, domainMap.ts, and loses to the tree for the same name.)
//
// A read that FAILS (the monad unreachable, an error answer) throws: the caller keeps the map it has. A read that finds
// nothing is an answer (no such domain).
import crypto from 'node:crypto';
import { checkRouteTarget } from './routeTargets.js';
import { isValidDomainPattern } from './authorizedRoots.js';
import { registeredMonadPorts } from './doorConnectionPorts.js';

export type DomainSource = 'root' | 'node';

export interface TreeDomain {
  domain: string;
  type: string;
  target?: string;
  /** Where the declaration lives: the root, or a node (approved by the root). */
  source: DomainSource;
  /** The namespace that declared it (the root itself for the root's own entries). */
  owner: string;
  connections?: unknown;
  identity?: string;
}

export interface TreeNotServed {
  domain: string;
  owner?: string;
  reason: 'NOT_DECLARED' | 'CONFIG_CHANGED' | 'INVALID_RECORD' | 'WILDCARD_FROM_NODE' | 'ROOT_DECLARES_IT' | 'REMOVED';
  detail?: string;
}

export interface DomainTreeView {
  served: TreeDomain[];
  notServed: TreeNotServed[];
}

/** Reads one path of one namespace from the gateway's monad: undefined when absent, throws when the read fails. */
export type TreeReader = (namespace: string, path: string) => Promise<unknown>;

export function escapeDomainKey(domain: string): string {
  return domain.toLowerCase().trim().replace(/\./g, '__DOT__');
}

export function unescapeDomainKey(key: string): string {
  return key.replace(/__DOT__/g, '.');
}

/**
 * What an approval binds: the declaration's type and target, nothing else (no cert paths, no email: those are not the
 * owner's to declare). sha256 over JSON of exactly { type, target } in that order, lowercase type, target as written.
 */
export function domainConfigHash(record: { type?: unknown; target?: unknown }): string {
  const canonical = JSON.stringify({ type: String(record.type ?? '').trim().toLowerCase(), target: String(record.target ?? '').trim() });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function asBranch(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The same check every other way in applies (routeTargets.ts): a record that fails it is not a route. */
function checkedRecord(domain: string, value: unknown): { ok: true; type: string; target?: string; connections?: unknown; identity?: string } | { ok: false; detail: string } {
  const record = asBranch(value);
  const type = String(record.type ?? '').trim().toLowerCase();
  if (!type) return { ok: false, detail: 'no type' };
  if (!isValidDomainPattern(domain)) return { ok: false, detail: 'not a domain pattern' };
  const checked = checkRouteTarget(type, record.target ?? '', { registeredPorts: registeredMonadPorts() });
  if (checked.ok === false) return { ok: false, detail: `${checked.code}: ${checked.reason}` };
  return {
    ok: true,
    type: checked.type,
    ...(checked.target ? { target: checked.target } : {}),
    ...(record.connections !== undefined ? { connections: record.connections } : {}),
    ...(typeof record.identity === 'string' && record.identity ? { identity: record.identity } : {}),
  };
}

export async function readDomainTree(root: string, read: TreeReader): Promise<DomainTreeView> {
  const served = new Map<string, TreeDomain>();
  const notServed: TreeNotServed[] = [];

  // 1. The root's own domains.
  const rootDomains = asBranch(await read(root, 'netget/domains'));
  for (const [key, value] of Object.entries(rootDomains)) {
    const domain = unescapeDomainKey(key);
    // A record the root wrote as null is a removal: not served, and still the tree's answer for that name.
    if (value === null || value === undefined) { notServed.push({ domain, owner: root, reason: 'REMOVED' }); continue; }
    const checked = checkedRecord(domain, value);
    if (checked.ok === false) { notServed.push({ domain, owner: root, reason: 'INVALID_RECORD', detail: checked.detail }); continue; }
    served.set(domain, { domain, source: 'root', owner: root, ...checked });
  }

  // 2. What the root approved, each read from the node that declared it.
  const approvals = asBranch(await read(root, 'netget/hosting'));
  for (const key of Object.keys(approvals).sort()) {
    const domain = unescapeDomainKey(key);
    if (approvals[key] === null || approvals[key] === undefined) continue; // an approval the root withdrew
    const approval = asBranch(approvals[key]);
    const owner = String(approval.owner ?? '').trim().toLowerCase();
    if (served.has(domain)) { notServed.push({ domain, owner, reason: 'ROOT_DECLARES_IT' }); continue; }
    if (domain.startsWith('*.')) { notServed.push({ domain, owner, reason: 'WILDCARD_FROM_NODE' }); continue; }
    if (!owner) { notServed.push({ domain, reason: 'NOT_DECLARED', detail: 'the approval names no owner' }); continue; }
    const declared = await read(owner, `netget/domains/${escapeDomainKey(domain)}`);
    if (declared === undefined || declared === null) { notServed.push({ domain, owner, reason: 'NOT_DECLARED' }); continue; }
    if (domainConfigHash(asBranch(declared)) !== String(approval.configHash ?? '')) {
      notServed.push({ domain, owner, reason: 'CONFIG_CHANGED' });
      continue;
    }
    const checked = checkedRecord(domain, declared);
    if (checked.ok === false) { notServed.push({ domain, owner, reason: 'INVALID_RECORD', detail: checked.detail }); continue; }
    served.set(domain, { domain, source: 'node', owner, ...checked });
  }

  return { served: [...served.values()].sort((a, b) => a.domain.localeCompare(b.domain)), notServed };
}

/** A host someone declared in their node and asked this gateway to serve (runtime/domain-requests.json, recorded by the
 *  landing): only a hint. It is listed only if that node, under this root, really holds a declaration for the host. */
export interface DeclaredDomain {
  domain: string;
  owner: string;
  record: { type: string; target?: string };
  /** What the root signs to approve exactly this declaration (domainConfigHash). */
  configHash: string;
  requestedAt?: number;
}

export async function readDeclaredRequests(root: string, read: TreeReader, requests: Record<string, { owner?: unknown; at?: unknown }>, served: ReadonlySet<string>): Promise<DeclaredDomain[]> {
  const out: DeclaredDomain[] = [];
  const suffix = `.${root.toLowerCase()}`;
  for (const [rawDomain, request] of Object.entries(requests ?? {})) {
    const domain = rawDomain.toLowerCase();
    const owner = String(request?.owner ?? '').trim().toLowerCase();
    if (served.has(domain) || domain.startsWith('*.') || !owner.endsWith(suffix)) continue;
    let declared: unknown;
    try { declared = await read(owner, `netget/domains/${escapeDomainKey(domain)}`); } catch { continue; }
    const record = asBranch(declared);
    const type = String(record.type ?? '').trim().toLowerCase();
    if (!type) continue;
    const target = typeof record.target === 'string' && record.target ? record.target : undefined;
    out.push({ domain, owner, record: { type, ...(target ? { target } : {}) }, configHash: domainConfigHash(record), ...(typeof request?.at === 'number' ? { requestedAt: request.at } : {}) });
  }
  return out.sort((a, b) => a.domain.localeCompare(b.domain));
}
