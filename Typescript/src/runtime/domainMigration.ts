// domainMigration.ts -- from the legacy store (users.netget.domains, written by this installation's own token) to the
// root's own netget.domains in the tree (domainTree.ts), signed by the root's owner.
//
// The plan is computed from what both sides hold, so running it again changes nothing (idempotent): a record the root
// already holds as-is is "same", one it holds differently is a "conflict" (never overwritten here: the operator
// decides), and only the missing ones become events. The events are applied by the caller's `commit` -- a signed
// POST /api/v1/commit as the root's owner, from wherever that key lives -- then the root is READ BACK and every planned
// record compared field by field before anything is reported as migrated. The legacy store is not touched: removing it
// is a separate, explicit step, after the generator has served from the tree.
//
// What moves is only what an owner declares: type, target, and a door's connections/identity. Certificate paths, the
// ACME email and nginx text stay out of the tree (the generator reads certificates from disk).
// A legacy record owned by someone other than the installation (users.<x>.domains) belongs in <x>'s node, signed by
// <x>: it is listed as needing that owner, never written by the root.
import { escapeDomainKey, unescapeDomainKey } from './domainTree.js';

export interface LegacyRow { domain: string; type?: string; target?: string; owner?: string; connections?: unknown; identity?: string }
export interface TreeRecord { type: string; target?: string; connections?: unknown; identity?: string }

export interface MigrationPlan {
  events: Array<{ namespace: string; path: string; data: TreeRecord }>;
  same: string[];
  conflicts: Array<{ domain: string; inTree: unknown; legacy: TreeRecord }>;
  needsOwner: Array<{ domain: string; owner: string }>;
  skipped: Array<{ domain: string; reason: string }>;
}

const INSTALLATION_OWNER = 'netget';

function recordOf(row: LegacyRow): TreeRecord | null {
  const type = String(row.type || '').trim().toLowerCase();
  if (!type || type === 'main_server') return null;
  return {
    type,
    ...(row.target ? { target: String(row.target) } : {}),
    ...(Array.isArray(row.connections) && row.connections.length ? { connections: row.connections } : {}),
    ...(row.identity ? { identity: row.identity } : {}),
  };
}

function sameRecord(a: unknown, b: TreeRecord): boolean {
  if (!a || typeof a !== 'object') return false;
  const x = a as Record<string, unknown>;
  return String(x.type ?? '') === b.type
    && String(x.target ?? '') === String(b.target ?? '')
    && JSON.stringify(x.connections ?? null) === JSON.stringify(b.connections ?? null)
    && String(x.identity ?? '') === String(b.identity ?? '');
}

/** rootDomains: what <root>/netget.domains holds now (keys escaped, as the tree stores them). */
export function planDomainMigration(root: string, legacy: readonly LegacyRow[], rootDomains: Record<string, unknown>): MigrationPlan {
  const plan: MigrationPlan = { events: [], same: [], conflicts: [], needsOwner: [], skipped: [] };
  const inTree = new Map(Object.entries(rootDomains ?? {}).map(([k, v]) => [unescapeDomainKey(k), v]));
  for (const row of [...legacy].sort((a, b) => a.domain.localeCompare(b.domain))) {
    const domain = String(row.domain || '').toLowerCase().trim();
    if (!domain) continue;
    const owner = String(row.owner || INSTALLATION_OWNER).toLowerCase();
    if (owner !== INSTALLATION_OWNER) { plan.needsOwner.push({ domain, owner }); continue; }
    const record = recordOf(row);
    if (!record) { plan.skipped.push({ domain, reason: 'no routing type' }); continue; }
    const current = inTree.get(domain);
    if (current === undefined) plan.events.push({ namespace: root, path: `netget.domains.${escapeDomainKey(domain)}`, data: record });
    else if (sameRecord(current, record)) plan.same.push(domain);
    else plan.conflicts.push({ domain, inTree: current, legacy: record });
  }
  return plan;
}

export interface MigrationResult { ok: boolean; written: string[]; verified: string[]; missing: string[]; plan: MigrationPlan; error?: string }

/** Applies the plan's events with the caller's signed commit, then verifies them by reading the root back. */
export async function applyDomainMigration(
  plan: MigrationPlan,
  commit: (events: MigrationPlan['events']) => Promise<{ ok: boolean; error?: string }>,
  readRootDomains: () => Promise<Record<string, unknown>>,
): Promise<MigrationResult> {
  const written = plan.events.map((e) => unescapeDomainKey(e.path.slice('netget.domains.'.length)));
  if (!plan.events.length) return { ok: true, written: [], verified: [], missing: [], plan };
  const committed = await commit(plan.events);
  if (!committed.ok) return { ok: false, written: [], verified: [], missing: written, plan, error: committed.error || 'commit refused' };
  const after = new Map(Object.entries(await readRootDomains()).map(([k, v]) => [unescapeDomainKey(k), v]));
  const verified: string[] = [];
  const missing: string[] = [];
  for (const e of plan.events) {
    const domain = unescapeDomainKey(e.path.slice('netget.domains.'.length));
    (sameRecord(after.get(domain), e.data) ? verified : missing).push(domain);
  }
  return { ok: missing.length === 0, written, verified, missing, plan };
}
