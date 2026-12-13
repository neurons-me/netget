// domainAcme.ts -- certificates for the domains of the tree, and nothing else.
//
// There is no "issue a certificate for X" door: the only thing that leads to an ACME request is a domain the tree
// serves (domainTree.ts: the root's own entry, or a node's declaration the root approved), so nothing without the
// right .me signatures ever makes this gateway ask Let's Encrypt for anything. The proof that the domain reaches this
// gateway IS the ACME HTTP-01 challenge (certbot's webroot, the :80 /.well-known/acme-challenge/ location).
//
// Let's Encrypt limits failed validations, and a domain whose DNS does not point here yet fails every time. So each
// domain keeps its attempts (runtime/acme-attempts.json): after a failure it waits (1 h, then 6 h, then 24 h) before
// the next one. A wildcard is not asked for here (HTTP-01 cannot prove it; it is the operator's DNS-01 setup).
import fs from 'node:fs';
import path from 'node:path';
import type { TreeDomain } from './domainTree.js';

export interface AcmeAttempt { lastAt: number; failures: number; lastError?: string; issuedAt?: number }
export type AcmeAttempts = Record<string, AcmeAttempt>;

export interface AcmeDeps {
  /** True when this machine already holds a usable certificate for the domain. */
  hasCert: (domain: string) => boolean;
  /** Ask the CA for it (HTTP-01 over the webroot). */
  provision: (domain: string) => Promise<{ ok: boolean; message: string }>;
  /** Where the attempts are kept. */
  attemptsPath: string;
  now?: () => number;
}

const BACKOFF_MS = [60 * 60 * 1000, 6 * 60 * 60 * 1000, 24 * 60 * 60 * 1000];

export function backoffFor(failures: number): number {
  if (failures <= 0) return 0;
  return BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1];
}

function readAttempts(file: string): AcmeAttempts {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) ?? {}; } catch { return {}; }
}

function writeAttempts(file: string, attempts: AcmeAttempts): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(attempts, null, 2));
  fs.renameSync(tmp, file);
}

export interface AcmeRunResult { requested: string[]; issued: string[]; failed: string[]; waiting: string[]; skipped: string[] }

/** One pass: for each served domain of the tree with no certificate, ask once (unless it is still waiting out a failure). */
export async function provisionTreeCerts(served: readonly TreeDomain[], deps: AcmeDeps): Promise<AcmeRunResult> {
  const now = deps.now ?? Date.now;
  const attempts = readAttempts(deps.attemptsPath);
  const out: AcmeRunResult = { requested: [], issued: [], failed: [], waiting: [], skipped: [] };
  for (const d of served) {
    const domain = d.domain.toLowerCase();
    if (domain.startsWith('*.')) { out.skipped.push(domain); continue; }
    if (deps.hasCert(domain)) continue;
    const previous = attempts[domain];
    if (previous && previous.failures > 0 && now() - previous.lastAt < backoffFor(previous.failures)) { out.waiting.push(domain); continue; }
    out.requested.push(domain);
    let result: { ok: boolean; message: string };
    try { result = await deps.provision(domain); } catch (e) { result = { ok: false, message: e instanceof Error ? e.message : String(e) }; }
    if (result.ok) {
      attempts[domain] = { lastAt: now(), failures: 0, issuedAt: now() };
      out.issued.push(domain);
    } else {
      attempts[domain] = { lastAt: now(), failures: (previous?.failures ?? 0) + 1, lastError: result.message.slice(0, 500) };
      out.failed.push(domain);
    }
    writeAttempts(deps.attemptsPath, attempts);
  }
  return out;
}
