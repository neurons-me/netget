/**
 * localRuntimes.ts -- the monads THIS installation runs, read from its own CLI registry (monad.ai's MONADS_HOME,
 * ~/.monad/monads/<name>/monad.json): one record per process, each with the root it was started with. Nothing else.
 *
 * What this is NOT (Sui, 2026-12-16):
 *   * not /.mesh/monads: that index mixes this registry with kernel entries and remote announces (known is not hosted);
 *   * not a list of namespaces to create: a root is a process with a frozen root, created only by the CLI in this cut
 *     (`monads start <name> --namespace <ns>`); HTTP orders stay closed (monad-control-orders.md D10a);
 *   * not doors: a domain that only points at this machine (netget.site) is a door, never a root, unless a record here
 *     was started with it as its root;
 *   * the machine's hostname names (test-host, test-host.local) are DERIVED aliases of localhost
 *     (monad kernel/self.ts computeSelf): reported as such, never as roots and never as something to create.
 *
 * Pure apart from reading that directory; status comes from the record and whether its pid is alive (no port probes).
 * Served only through the owner-authorized projection (Auth/connectLocalRuntimes.ts).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const LOCAL_REGISTRY_SOURCE = 'local-registry';
export const MACHINE_ROOT = 'localhost';

export type LocalRuntimeStatus = 'running' | 'starting' | 'paused' | 'stopped' | 'dead';

export type LocalRuntime = Readonly<{
  source: typeof LOCAL_REGISTRY_SOURCE;
  /** The record's name (the directory under MONADS_HOME). */
  name: string;
  /** The root it was started with (ME_NAMESPACE); loopback spellings are localhost. */
  root: string;
  status: LocalRuntimeStatus;
  /** Whether its recorded pid is alive now. Not a health check. */
  pidAlive: boolean;
  port: number | null;
  /** Loopback only, never the record's own endpoint (which may carry another host). */
  endpoint: string | null;
}>;

export type DerivedAliases = Readonly<{ of: typeof MACHINE_ROOT; names: readonly string[]; creatable: false }>;

export function monadsHome(env: Record<string, string | undefined> = process.env): string {
  return path.resolve(env.MONADS_HOME || path.join(os.homedir(), '.monad', 'monads'));
}

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|::1|\[::1\])$/;

/** A recorded root as a name: lowercase, no scheme, no port, no path; loopback -> localhost. '' when there is none. */
export function rootName(value: unknown): string {
  const raw = String(value ?? '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split('/')[0].replace(/:\d+$/, '');
  if (!raw) return '';
  return LOOPBACK.test(raw) ? MACHINE_ROOT : raw;
}

/** The names monad derives from the machine's hostname while its root is localhost (kernel/self.ts computeSelf). */
export function derivedMachineAliases(hostname: string = os.hostname()): string[] {
  const h = rootName(hostname);
  if (!h || h === MACHINE_ROOT) return [];
  const names = h.includes('.') ? [h] : [h, h + '.local'];
  return [...new Set(names.filter((n) => n && n !== MACHINE_ROOT))];
}

function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

function statusOf(recorded: unknown, alive: boolean): LocalRuntimeStatus {
  const s = String(recorded || '');
  if (!alive) return s === 'paused' || s === 'stopped' ? s : 'dead';
  return s === 'starting' || s === 'paused' || s === 'stopped' ? (s as LocalRuntimeStatus) : 'running';
}

/** The registry's records as local runtimes, sorted by name. A missing home or an unreadable record is skipped. */
export function readLocalRuntimes(options: { home?: string; pidAlive?: (pid: number) => boolean } = {}): LocalRuntime[] {
  const home = options.home ?? monadsHome();
  const alive = options.pidAlive ?? defaultPidAlive;
  let dirs: fs.Dirent[] = [];
  try { dirs = fs.readdirSync(home, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { return []; }
  const out: LocalRuntime[] = [];
  for (const dir of dirs) {
    let record: Record<string, unknown> | null = null;
    try { record = JSON.parse(fs.readFileSync(path.join(home, dir.name, 'monad.json'), 'utf8')); } catch { record = null; }
    if (!record || typeof record !== 'object') continue;
    const root = rootName(record.namespace || record.identity);
    if (!root) continue;
    const port = Number(record.port);
    const validPort = Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
    const pidAlive = alive(Number(record.pid));
    out.push(Object.freeze({
      source: LOCAL_REGISTRY_SOURCE,
      name: String(record.name || dir.name),
      root,
      status: statusOf(record.status, pidAlive),
      pidAlive,
      port: validPort,
      endpoint: validPort ? `http://127.0.0.1:${validPort}` : null,
    }));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** The whole projection: this installation's runtimes, and the machine's derived aliases labelled as such. */
export function localRuntimesProjection(options: { home?: string; hostname?: string; pidAlive?: (pid: number) => boolean } = {}) {
  const localRuntimes = readLocalRuntimes(options);
  const derivedAliases: DerivedAliases = Object.freeze({ of: MACHINE_ROOT, names: Object.freeze(derivedMachineAliases(options.hostname)), creatable: false });
  return Object.freeze({ source: LOCAL_REGISTRY_SOURCE, localRuntimes, derivedAliases });
}
