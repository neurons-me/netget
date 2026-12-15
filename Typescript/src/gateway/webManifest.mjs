// The web app manifest of a door (GRO-50, manifest option A).
//
// A door is installable as an app, and the app is named after what the door IS, never after a fixed site. nginx sends
// /manifest.webmanifest here (setNginxConfigRoutes.ts) with the Host it was asked for:
//
//   * the MACHINE's own address (127.0.0.1, ::1, any IP literal) and the declared main server name are the machine,
//     which opens the panel: the app carries the machine's name (netget.main.server.name, e.g. netget.site on the VM),
//     or "netget" when none is declared. Never the declared namespace: 127.0.0.1 must not install a second "localhost".
//   * any other name is a namespace, named by its host (rule 1: the host names, the port is transport): "localhost" is
//     localhost, "ana.localhost" is ana.localhost, "cleaker.me" is cleaker.me.
//
// When this backend is down, nginx answers with the generic manifest the front's build ships
// (PWA_MANIFEST_FALLBACK_PATH), so installing the app never breaks on a dead backend.
//
// The icons are this.gui's PWA kit's (public/pwa/: the QR.me, light-blue #90caf9 modules on a dark #161618 slab over a
// #121214 background). The colours follow the icon: the splash screen (background_color) is the icon's own background, so
// the app opens dark with the dark icon on it, and the window's title bar (theme_color) is the same dark tone. The build
// of frontend_local passes these same values to the kit, so the static fallback and this manifest differ only in the name.
// Pure apart from the handler, which only reads what it is given.

export const PWA_THEME_COLOR = '#121214';
export const PWA_BACKGROUND_COLOR = '#121214';
/** The machine's app name when it declares no main server name. */
export const PWA_MACHINE_DEFAULT_NAME = 'netget';
/** The name of the generic manifest (no namespace known): what an install shows when the backend did not answer. */
export const PWA_FALLBACK_NAME = 'namespace';
/** Where the front's build puts the generic manifest, and where nginx's fallback reads it. */
export const PWA_MANIFEST_FALLBACK_PATH = '/pwa/manifest.fallback.webmanifest';
export const PWA_MANIFEST_CONTENT_TYPE = 'application/manifest+json; charset=utf-8';

export const PWA_ICONS = Object.freeze([
  Object.freeze({ src: '/pwa/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }),
  Object.freeze({ src: '/pwa/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }),
  Object.freeze({ src: '/pwa/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }),
  Object.freeze({ src: '/pwa/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }),
]);

const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** The Host header without its port: "localhost:8080" -> "localhost", "[::1]:80" -> "::1". */
export function hostOf(value) {
  const h = lower(String(value == null ? '' : value).split(',')[0]);
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']') > 0 ? h.indexOf(']') : undefined);
  const colons = (h.match(/:/g) || []).length;
  return colons === 1 ? h.slice(0, h.indexOf(':')) : h;
}

/** An IP literal is the machine's address, not a name: 127.0.0.1, ::1, a LAN or public IP the block answers on. */
export function isMachineAddress(host) {
  const h = hostOf(host);
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || (h.includes(':') && /^[0-9a-f:.]+$/.test(h));
}

/**
 * What a door's manifest is named after.
 *   machine  the machine's address or its main server name: the main server name, else "netget";
 *   address  a namespace's host: the host itself;
 *   declared a malformed Host: the namespace this machine declares, else the generic name (fallback).
 * @param {{ host: string, declaredNamespace?: string|null, mainServerName?: string|null }} input
 * @returns {{ name: string, source: 'machine'|'address'|'declared'|'fallback' }}
 */
export function manifestNamespaceFor({ host, declaredNamespace, mainServerName }) {
  const h = hostOf(host);
  const declared = lower(declaredNamespace);
  const main = lower(mainServerName);
  const usable = (n) => !!n && HOSTNAME.test(n);
  if (isMachineAddress(h) || (usable(main) && h === main)) {
    return { name: usable(main) ? main : PWA_MACHINE_DEFAULT_NAME, source: 'machine' };
  }
  if (usable(h)) return { name: h, source: 'address' };
  return usable(declared) ? { name: declared, source: 'declared' } : { name: PWA_FALLBACK_NAME, source: 'fallback' };
}

/** The manifest itself. Same shape as this.gui's kit (core.mjs buildWebManifest), named after the door. */
export function buildDoorManifest({ name: given, source } = {}) {
  const name = lower(given) || PWA_FALLBACK_NAME;
  return {
    id: '/',
    name,
    short_name: name,
    description: source === 'machine' ? 'The machine ' + name + ' (netget panel).'
      : name === PWA_FALLBACK_NAME ? 'A namespace on this machine.' : 'The namespace ' + name + '.',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    theme_color: PWA_THEME_COLOR,
    background_color: PWA_BACKGROUND_COLOR,
    icons: PWA_ICONS.map((i) => ({ ...i })),
    launch_handler: { client_mode: 'navigate-existing' },
  };
}

/**
 * GET /manifest.webmanifest. readDeclared() -> { namespace, mainServerName } (what /main-server-namespace answers).
 * Works as an Express handler and as a plain node:http one. A failure to read the declaration is a 503, so nginx
 * serves the generic manifest instead of a manifest named after a guess.
 */
export function doorManifestHandler({ readDeclared }) {
  return async (req, res) => {
    let declared;
    try {
      declared = await readDeclared();
    } catch {
      res.statusCode = 503;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ error: 'The gateway could not read which namespace it answers as.', code: 'NAMESPACE_UNREADABLE' }));
      return;
    }
    // nginx passes the Host it was asked for (proxy_set_header Host $host). X-Forwarded-Host is not read: it is a header anyone can send.
    const { name, source } = manifestNamespaceFor({
      host: req.headers && req.headers.host,
      declaredNamespace: declared && declared.namespace,
      mainServerName: declared && declared.mainServerName,
    });
    res.statusCode = 200;
    res.setHeader('Content-Type', PWA_MANIFEST_CONTENT_TYPE);
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Vary', 'Host');
    res.setHeader('X-NetGet-Manifest-Namespace-Source', source);
    res.end(JSON.stringify(buildDoorManifest({ name, source }), null, 2) + '\n');
  };
}
