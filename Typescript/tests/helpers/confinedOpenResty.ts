// confinedOpenResty.ts -- every disposable OpenResty a test starts writes ONLY inside its own prefix.
//
// Why: nginx writes to its compiled-in default error log (Homebrew: /opt/homebrew/var/log/nginx/error.log) before it has
// read the configuration -- every `-t`, every `-s stop`/`-s quit` ("signal process started") -- and an `http {}` without
// an `access_log` logs every request to the compiled-in default access log. The tests used to pass `-p <prefix>` only,
// so they appended to the machine's real OpenResty logs (found 2026-12-04: lines from `-s stop` and the query-canon
// test's requests in the real error.log/access.log). The server itself was never touched; its logs were.
//
// confinedArgs(prefix, confPath, ...rest) returns the arguments for ANY openresty invocation (-t, start, -s ...):
//   -p <prefix> -c <confPath> -e <prefix>/logs/error.log ...rest
// and, before returning, confines the configuration:
//   - an `access_log <prefix>/logs/access.log;` is put at the top of every `http {` (idempotent, marked);
//   - every `access_log`, `error_log` and `pid` in the configuration and in every file it includes must be `off` or a
//     path inside the prefix (relative paths are inside by definition); `syslog:` and any absolute path elsewhere refuse;
//   - an `include` of a .conf outside the prefix refuses (a read-only `mime.types` include is allowed).
// A refusal throws before nginx is started, so a configuration that would write outside the prefix never runs.
import fs from 'node:fs';
import path from 'node:path';

const MARK = '# confined-by-test-helper';

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(real(parent), path.basename(p));
  }
}

function insidePrefix(prefix: string, value: string): boolean {
  const resolved = path.isAbsolute(value) ? value : path.join(prefix, value);
  const rp = real(prefix);
  const rv = real(resolved);
  return rv === rp || rv.startsWith(rp + path.sep);
}

function stripComments(text: string): string {
  return text.split('\n').map((line) => {
    const i = line.indexOf('#');
    return i >= 0 ? line.slice(0, i) : line;
  }).join('\n');
}

function filesOf(confPath: string, prefix: string, seen = new Set<string>()): string[] {
  const abs = path.resolve(confPath);
  if (seen.has(abs) || !fs.existsSync(abs)) return [];
  seen.add(abs);
  const out = [abs];
  const text = stripComments(fs.readFileSync(abs, 'utf8'));
  for (const m of text.matchAll(/(?:^|[;{}\s])include\s+([^;]+);/g)) {
    const pattern = m[1].trim().replace(/^['"]|['"]$/g, '');
    const full = path.isAbsolute(pattern) ? pattern : path.join(prefix, pattern);
    if (/mime\.types$/.test(full)) continue;
    if (!insidePrefix(prefix, path.dirname(full))) {
      throw new Error(`REFUSING TO START: ${abs} includes ${pattern}, outside the disposable prefix ${prefix}`);
    }
    const dir = path.dirname(full);
    const base = path.basename(full);
    if (base.includes('*')) {
      const re = new RegExp('^' + base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir).filter((n) => re.test(n)).sort()) out.push(...filesOf(path.join(dir, f), prefix, seen));
    } else {
      out.push(...filesOf(full, prefix, seen));
    }
  }
  return out;
}

export function assertConfined(prefix: string, confPath: string): void {
  for (const file of filesOf(confPath, prefix)) {
    const text = stripComments(fs.readFileSync(file, 'utf8'));
    for (const m of text.matchAll(/(?:^|[;{}\s])(access_log|error_log|pid)\s+([^\s;]+)/g)) {
      const [, directive, value] = m;
      if (value === 'off') continue;
      if (/^(syslog|memory|stderr):/.test(value)) {
        throw new Error(`REFUSING TO START: ${file}: ${directive} ${value} is not a file inside the prefix`);
      }
      if (!insidePrefix(prefix, value)) {
        throw new Error(`REFUSING TO START: ${file}: ${directive} ${value} is outside the disposable prefix ${prefix}`);
      }
    }
  }
}

export function confineConf(prefix: string, confPath: string): void {
  fs.mkdirSync(path.join(prefix, 'logs'), { recursive: true });
  const text = fs.readFileSync(confPath, 'utf8');
  if (!text.includes(MARK)) {
    const accessLog = path.join(prefix, 'logs', 'access.log');
    const next = text.replace(/(^|\n)(\s*)http\s*\{/g, (all, lead, indent) => `${lead}${indent}http {\n${indent}  access_log ${accessLog}; ${MARK}\n${indent}`);
    if (next !== text) fs.writeFileSync(confPath, next);
  }
  assertConfined(prefix, confPath);
}

/** Arguments for any openresty invocation against a disposable prefix (see the header). */
export function confinedArgs(prefix: string, confPath: string, ...rest: string[]): string[] {
  confineConf(prefix, confPath);
  return ['-p', prefix, '-c', confPath, '-e', path.join(prefix, 'logs', 'error.log'), ...rest];
}
