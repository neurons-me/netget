// migrateLegacyDomains.ts -- reads the pre-.me sqlite `domains` table, so its rows can move to the tree.
//
// Only a reader now. The migration itself is runtime/domainsMigrate.ts (`netget domains-migrate --from-sqlite`): it
// plans what the root's tree lacks, writes it signed by the root's owner, and reads it back. Nothing goes to the old
// kernel store (users.netget.domains) any more: that store is being retired (docs/DomainsInTheTree.md).
import { spawnSync } from 'child_process';
import type { LegacyRow } from '../../../runtime/domainMigration.js';

interface LegacyDomainRow {
  domain: string;
  subdomain?: string | null;
  email?: string | null;
  sslMode?: string | null;
  sslCertificate?: string | null;
  sslCertificateKey?: string | null;
  target?: string | null;
  type?: string | null;
  projectPath?: string | null;
  owner?: string | null;
}

// Shells out to the sqlite3 CLI (-json) rather than depending on the
// sqlite3 npm package, which requires a native build and isn't even a
// declared dependency of this package (utils_sqlite3.ts imports it anyway —
// that module has apparently never been importable outside whatever
// deployment happened to have it globally present). The CLI binary is
// already a hard requirement for anyone running the legacy store at all.
export function readSqliteDomains(sqlitePath: string): LegacyDomainRow[] {
  const query =
    'SELECT domain, subdomain, email, sslMode, sslCertificate, sslCertificateKey, target, type, projectPath, owner FROM domains;';
  const r = spawnSync('sqlite3', ['-json', sqlitePath, query], { encoding: 'utf8' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(r.stderr || `sqlite3 exited with code ${r.status}`);
  const trimmed = r.stdout.trim();
  if (!trimmed) return [];
  return JSON.parse(trimmed) as LegacyDomainRow[];
}

// Legacy rows sometimes store `target` as a bare port number ("8181")
// instead of "host:port" — found live on netget.site across 26 domains.
// setNginxConfigFile.ts's proxy_pass construction does `"http://" ..
// target`, so a bare port produces `http://8181` (tries to resolve a host
// literally named "8181"), a 502 for every request to that domain — cert
// and routing can both otherwise be perfectly correct and it won't matter.
// Normalized here so every future migration gets this for free, not just
// a one-off fix on this VM.
export function normalizeTarget(target: string | null | undefined): string | null | undefined {
  if (target && /^\d+$/.test(target)) return `127.0.0.1:${target}`;
  return target;
}

/** The sqlite rows as the migration plans them: name, type, target (a bare port becomes 127.0.0.1:<port>), owner. */
export function readSqliteLegacyRows(sqlitePath: string): LegacyRow[] {
  return readSqliteDomains(sqlitePath)
    .filter((row) => String(row.domain || '').trim())
    .map((row) => ({
      domain: String(row.domain).trim(),
      ...(row.type ? { type: String(row.type) } : {}),
      ...(row.target ? { target: String(normalizeTarget(row.target)) } : {}),
      ...(row.owner ? { owner: String(row.owner) } : {}),
    }));
}
