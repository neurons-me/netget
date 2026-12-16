/**
 * app-algebra.mutations.ts -- do the apps tests catch real bugs? Plants one bug at a time and runs the fast tests
 * (app-algebra, app-resolve) on a COPY of the sources in a temp dir (node_modules linked): the checkout is never
 * edited. Not part of `npm test`: `npm run test:apps:mutations`.
 *
 *   1. baseline: the unmutated copy must pass, or nothing below means anything
 *   2. each mutant: the anchor must exist exactly once; the run is classified
 *        LAW        a named law failed (LAW FAILED: ...)            -> caught
 *        ASSERTION  another assertion of the tests failed            -> caught
 *        COMPILE    the mutant does not load (syntax, import, type)  -> not a detection: an invalid mutant
 *        ENV        anything else (timeout, crash, environment)      -> not a detection
 *        MISSED     the tests pass with the bug in place
 *   Exit 1 unless every mutant is LAW or ASSERTION.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// [what the bug is, file, exact text, the bug]
const MUTANTS: Array<[string, string, string, string]> = [
  ["invalid user record no longer covers", "src/runtime/appTree.ts", "    claimed.add(name);\n    const checked = checkAppRecord(name, value);", "    const checked = checkAppRecord(name, value);\n    if (checked.ok) claimed.add(name);"],
  ["root app passed down without inherit", "src/runtime/appTree.ts", "    if (app.source !== 'root' || app.inherit !== true) continue;", "    if (app.source !== 'root') continue;"],
  ["user inherit flag passed down", "src/runtime/appTree.ts", "    const { inherit: _ignored, ...record } = checked; // a user's app does not pass anything down", "    const record = checked;"],
  ["approval ignores the owner", "src/runtime/appTree.ts", "      if (approvedFor !== owner) {", "      if (false && approvedFor !== owner) {"],
  ["approval ignores the config hash", "src/runtime/appTree.ts", "      if (String(approval.configHash ?? '') !== appConfigHash(asBranch(value))) {", "      if (false) {"],
  ["root host also serves node apps", "src/runtime/appTree.ts", "    served: rootView.served.filter((a) => a.source === 'root'),", "    served: rootView.served,"],
  ["symlinks followed out of the release", "src/runtime/appResolve.ts", "    if (fs.realpathSync(file) !== path.join(fs.realpathSync(base), path.relative(base, file))) return null;", "    if (false) return null;"],
  ["POST served as a file", "src/runtime/appResolve.ts", "  if (method !== 'GET' && method !== 'HEAD') return { kind: 'fallback', why: 'method' };", "  if (method === 'DELETE') return { kind: 'fallback', why: 'method' };"],
  ["port kept in the host", "src/runtime/appAddress.ts", "  if ((h.match(/:/g) ?? []).length === 1) h = h.replace(/:\\d*$/, '');", "  if (false) h = h.replace(/:\\d*$/, '');"],
  ["redirect drops to a double slash", "src/runtime/appResolve.ts", "    return { kind: 'redirect', location: `${plain}/${query}` };", "    return { kind: 'redirect', location: `${plain}//${query}` };"],
  ["validation accepts a release with ..", "src/runtime/appTree.ts", "if (release !== undefined && (!RELEASE.test(release) || release.includes('..'))) return { ok: false, detail: 'release: letters, digits, dot, hyphen, underscore' };", "if (release !== undefined && !RELEASE.test(release)) return { ok: false, detail: 'release: letters, digits, dot, hyphen, underscore' };"],
  ["validation lets a non-boolean inherit through", "src/runtime/appTree.ts", "  if (r.inherit !== undefined && typeof r.inherit !== 'boolean') return { ok: false, detail: 'inherit is true or false' };\n", ""],
  ["approval hash binds the release too", "src/runtime/appTree.ts", "update(JSON.stringify({ entry: String(record.entry ?? '').trim().toLowerCase() }))", "update(JSON.stringify({ entry: String(record.entry ?? '').trim().toLowerCase(), release: (record as any).release }))"],
  ["an unreadable tree becomes a fallback", "src/runtime/appResolve.ts", "    return { kind: 'unavailable', why: error instanceof Error ? error.message : String(error) };", "    return { kind: 'fallback', why: 'tree unreadable' };"],
  ["a symlinked release folder is served", "src/runtime/appTree.ts", "  return physicallyBelow(sites, index) ? { kind: 'here', folder } : { kind: 'not-contained' };", "  return { kind: 'here', folder };"],
  ["an inner symlink is followed", "src/runtime/appResolve.ts", "    if (fs.realpathSync(file) !== path.join(fs.realpathSync(base), path.relative(base, file))) return null;", "    if (!fs.realpathSync(file).startsWith(fs.realpathSync(base))) return null;"],
];

const TESTS = ['tests/app-algebra.test.ts', 'tests/app-resolve.test.ts'];
const here = process.cwd();
const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-mutations-'));
for (const f of ['src', 'tests', 'package.json', 'tsconfig.json', 'tsconfig.lib.json']) {
  if (fs.existsSync(path.join(here, f))) fs.cpSync(path.join(here, f), path.join(copy, f), { recursive: true });
}
fs.symlinkSync(path.join(here, 'node_modules'), path.join(copy, 'node_modules'));
const tsx = path.join(here, 'node_modules', '.bin', 'tsx');

type Verdict = 'LAW' | 'ASSERTION' | 'COMPILE' | 'ENV' | 'MISSED' | 'PASS';
function run(): { verdict: Verdict; detail: string } {
  for (const t of TESTS) {
    const p = spawnSync(tsx, [t], { cwd: copy, encoding: 'utf8', timeout: 300_000, env: { ...process.env, MONAD_NETGET_DISABLED: '1', NETGET_DATA_DIR: path.join(copy, '.data') } });
    if (p.status === 0) continue;
    const out = `${p.stdout}\n${p.stderr}`;
    const law = out.split('\n').find((l) => l.startsWith('LAW FAILED'));
    if (law) return { verdict: 'LAW', detail: law.replace('LAW FAILED: ', '') };
    if (/AssertionError/.test(out)) return { verdict: 'ASSERTION', detail: `${t}: ${(out.match(/AssertionError[^\n]*\n?[^\n]*/) ?? [''])[0].replace(/\s+/g, ' ').slice(0, 140)}` };
    if (/SyntaxError|TransformError|ERR_MODULE_NOT_FOUND|Cannot find module|is not a function|is not defined|ReferenceError/.test(out)) return { verdict: 'COMPILE', detail: `${t}: ${(out.match(/(SyntaxError|TransformError|ERR_MODULE_NOT_FOUND|ReferenceError|TypeError)[^\n]*/) ?? [''])[0].slice(0, 140)}` };
    return { verdict: 'ENV', detail: `${t}: exit ${p.status} ${p.signal ?? ''}` };
  }
  return { verdict: 'PASS', detail: '' };
}

let bad = 0;
try {
  const base = run();
  if (base.verdict !== 'PASS') { console.log(`BASELINE FAILED (${base.verdict}): ${base.detail} -- no mutant result would mean anything`); process.exit(1); }
  console.log(`baseline: the unmutated copy passes (${TESTS.join(', ')})`);
  for (const [title, file, from, to] of MUTANTS) {
    const target = path.join(copy, file);
    const src = fs.readFileSync(target, 'utf8');
    if (src.split(from).length !== 2) { console.log(`INVALID  ${title}: anchor not found exactly once`); bad++; continue; }
    fs.writeFileSync(target, src.replace(from, to));
    const { verdict, detail } = run();
    fs.writeFileSync(target, src);
    const caught = verdict === 'LAW' || verdict === 'ASSERTION';
    if (!caught) bad++;
    console.log(`${(caught ? 'CAUGHT' : verdict === 'PASS' ? 'MISSED' : verdict).padEnd(9)}${title}${detail ? `  <- ${verdict === 'LAW' ? 'law ' : ''}${detail}` : ''}`);
  }
} finally {
  fs.rmSync(copy, { recursive: true, force: true });
}
console.log(`${MUTANTS.length - bad}/${MUTANTS.length} caught by a law or an assertion; the checkout was not touched`);
if (bad) process.exit(1);
