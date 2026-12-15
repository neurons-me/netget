// appAddress.ts -- which app an address names (docs/AppsInTheTree.md, "Root apps, user apps, inheritance").
//
//   <root>/apps/<name>/<rest>            an app of the root (the host owner's)
//   <root>/sites/<name>/<rest>           a site of the root
//   <handle>.<root>/apps/<name>/<rest>   an app of the user <handle>, a branch of <root>
//   <handle>.<root>/apps                 the list of what that user sees
//
// The grammar only; nothing here reads the tree or the disk. A user is ONE label under the root (`<handle>.<root>`),
// never an app and never another root: `fulltrailer.localhost` is the user `fulltrailer`. A nested name
// (`a.b.localhost`) is not resolved: no inheritance between levels is implied (docs/NamedSpaces.md).
//
// The port is transport (NRP v0.3.0 rule 1): it is dropped before anything is decided, so `sui.localhost:8099/apps/x`
// and `sui.localhost/apps/x` are the same app. An IP literal names the machine, not a space: it is not resolved here,
// and the caller keeps its own meaning for it (the registry of processes behind `/apps/<name>`).
import { APP_NAME } from './appTree.js';

export type AppKind = 'apps' | 'sites';

export interface AppAddress {
  /** The root namespace the address sits under. */
  root: string;
  /** The user's handle, or null when the address is the root itself. */
  handle: string | null;
  /** Who the address belongs to: `<handle>.<root>`, or `<root>`. */
  owner: string;
  kind: AppKind;
  /** The app or site, or null for the listing (`/apps`, `/apps/`). */
  name: string | null;
  /** The path inside the app, always starting with `/` (`/` when there is none). Null for the listing. */
  rest: string | null;
}

export type AppAddressRefusal =
  | 'MACHINE_ADDRESS'   // an IP literal: the machine, not a space
  | 'NOT_UNDER_ROOT'    // the host is not the root nor under it
  | 'NESTED_NAME'       // a.b.<root>: more than one label under the root
  | 'INVALID_HANDLE'    // the label under the root is not a DNS label
  | 'NOT_AN_APP_PATH'   // the path is not /apps/... or /sites/...
  | 'INVALID_APP_NAME'  // the segment after /apps/ is not an app name
  | 'UNSAFE_PATH';      // dot segments, encoded separators, empty segments

export type AppAddressResult = { ok: true; address: AppAddress } | { ok: false; reason: AppAddressRefusal };

/** Same label shape cleaker uses for a namespace label (src/namespace/expression.ts). */
const DNS_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** The host without its port, lowercased, without a trailing dot. `[::1]:80` -> `::1`. */
export function hostWithoutPort(host: string): string {
  let h = String(host ?? '').trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(1, end) : h;
  }
  if ((h.match(/:/g) ?? []).length === 1) h = h.replace(/:\d*$/, '');
  return h.replace(/\.$/, '');
}

function isIpLiteral(host: string): boolean {
  return IPV4.test(host) || host.includes(':');
}

/** Splits the path into segments, refusing anything whose meaning could change on the way to a file or a server. */
function safeSegments(pathname: string): string[] | null {
  const raw = String(pathname ?? '').split(/[?#]/)[0];
  if (!raw.startsWith('/')) return null;
  if (/%2f|%5c|%00/i.test(raw) || raw.includes('\\')) return null;
  const parts = raw.slice(1).split('/');
  // a trailing slash leaves one empty segment at the end; any other empty segment is `//`
  const body = parts.at(-1) === '' ? parts.slice(0, -1) : parts;
  const out: string[] = [];
  for (const part of body) {
    let decoded: string;
    try { decoded = decodeURIComponent(part); } catch { return null; }
    if (decoded === '' || decoded === '.' || decoded === '..') return null;
    out.push(decoded);
  }
  return out;
}

/**
 * The app an address names, or why it names none. `root` is the root namespace this gateway serves (e.g. `localhost`).
 * Pure: reads nothing.
 */
export function resolveAppAddress(host: string, pathname: string, root: string): AppAddressResult {
  const h = hostWithoutPort(host);
  const r = hostWithoutPort(root);
  if (isIpLiteral(h)) return { ok: false, reason: 'MACHINE_ADDRESS' };

  let handle: string | null;
  if (h === r) handle = null;
  else if (r && h.endsWith(`.${r}`)) {
    const label = h.slice(0, -(r.length + 1));
    if (label.includes('.')) return { ok: false, reason: 'NESTED_NAME' };
    if (!DNS_LABEL.test(label)) return { ok: false, reason: 'INVALID_HANDLE' };
    handle = label;
  } else return { ok: false, reason: 'NOT_UNDER_ROOT' };

  const segments = safeSegments(pathname);
  if (segments === null) return { ok: false, reason: 'UNSAFE_PATH' };
  const [first, name, ...rest] = segments;
  if (first !== 'apps' && first !== 'sites') return { ok: false, reason: 'NOT_AN_APP_PATH' };

  const base = { root: r, handle, owner: handle ? `${handle}.${r}` : r, kind: first as AppKind };
  if (name === undefined) return { ok: true, address: { ...base, name: null, rest: null } };
  if (!APP_NAME.test(name)) return { ok: false, reason: 'INVALID_APP_NAME' };

  const trailing = String(pathname).split(/[?#]/)[0].endsWith('/') && rest.length > 0 ? '/' : '';
  return { ok: true, address: { ...base, name, rest: `/${rest.join('/')}${trailing}` } };
}
