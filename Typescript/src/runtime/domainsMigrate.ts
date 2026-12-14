// domainsMigrate.ts -- `netget domains-migrate`: moves the old domain records into the root's tree.
//
// Sources: the old kernel store (users.<owner>.domains, the default) or a pre-.me sqlite file (--from-sqlite).
// Without --apply it only plans and prints: what would be written, what the tree already holds the same, what it holds
// differently (a conflict, never overwritten), what belongs to another owner (that owner signs it in their own node),
// and what has no routing type. With --apply each planned record is written signed by the ROOT's owner
// (signedTreeWrite.ts), then the root is read back and every record compared before anything is reported as moved.
// The old store is not touched here; retiring it is a separate step (docs/DomainsInTheTree.md).
import { planDomainMigration, applyDomainMigration, type LegacyRow, type MigrationPlan, type MigrationResult } from './domainMigration.js';
import { signedTreeWrite, type TreeSigner } from './signedTreeWrite.js';

export interface DomainsMigrateOptions {
  root: string;
  readLegacy: () => Promise<LegacyRow[]>;
  readRootDomains: () => Promise<Record<string, unknown>>;
  /** Only with apply: the root owner's signer, asked for after the plan is shown. */
  signer?: () => Promise<TreeSigner>;
  /** Where the signed writes go (the gateway's monad). */
  origin?: string;
  apply?: boolean;
  write?: typeof signedTreeWrite;
}

export interface DomainsMigrateReport {
  plan: MigrationPlan;
  applied?: MigrationResult;
}

export async function runDomainsMigrate(options: DomainsMigrateOptions): Promise<DomainsMigrateReport> {
  const [legacy, rootDomains] = await Promise.all([options.readLegacy(), options.readRootDomains()]);
  const plan = planDomainMigration(options.root, legacy, rootDomains ?? {});
  if (!options.apply || plan.events.length === 0) return { plan };
  if (!options.signer || !options.origin) throw new Error('Applying needs the root owner and the monad origin.');
  const signer = await options.signer();
  if (signer.namespace !== options.root.toLowerCase()) {
    throw new Error(`The records belong to ${options.root}; the signer writes to ${signer.namespace}.`);
  }
  const write = options.write ?? signedTreeWrite;
  const applied = await applyDomainMigration(plan, async (events) => {
    for (const e of events) {
      const r = await write(options.origin!, signer, e.path, e.data);
      if (!r.ok) return { ok: false, error: `${e.path}: ${r.status} ${JSON.stringify(r.body?.error ?? r.body ?? null)}` };
    }
    return { ok: true };
  }, options.readRootDomains);
  return { plan, applied };
}

/** The plan as lines for the terminal. */
export function describeMigrationPlan(plan: MigrationPlan): string[] {
  const lines: string[] = [];
  const domainOf = (p: string) => p.replace(/^netget\.domains\./, '').replace(/__DOT__/g, '.');
  lines.push(`To write (${plan.events.length}):`);
  for (const e of plan.events) lines.push(`  + ${domainOf(e.path)}  ${e.data.type}${e.data.target ? ` -> ${e.data.target}` : ''}`);
  lines.push(`Already in the tree, same (${plan.same.length}): ${plan.same.join(', ') || '-'}`);
  lines.push(`Conflicts, not overwritten (${plan.conflicts.length}):`);
  for (const c of plan.conflicts) lines.push(`  ! ${c.domain}  tree: ${JSON.stringify(c.inTree)}  old: ${JSON.stringify(c.legacy)}`);
  lines.push(`Another owner signs these in their own node (${plan.needsOwner.length}):`);
  for (const n of plan.needsOwner) lines.push(`  ~ ${n.domain}  (${n.owner})`);
  lines.push(`Skipped (${plan.skipped.length}):`);
  for (const s of plan.skipped) lines.push(`  - ${s.domain}  ${s.reason}`);
  return lines;
}
