import React, { StrictMode } from 'react';
import * as ReactDOM from 'react-dom/client';
import { mount } from 'this.gui/runtime';
import { Theme } from 'this.gui';
import 'this.gui/style.css';
import './styles.css';
import App from './App.jsx';
import ComingSoonGate from './components/ComingSoonGate.jsx';
import { sessionFor } from './utils/gateways.js';
// this.gui's PWA kit (vite.config.js aliases this.gui-pwa/): the tab icon is the QR.me drawn in the selected theme's
// colours, again whenever the theme or the mode changes. The installed app's icon is the kit's, kept by the OS at install.
import { followThemeFavicon } from 'this.gui-pwa/favicon-theme.mjs';

// Tab title reflects whichever hostname actually loaded this page
// (127.0.0.1, localhost, local.netget, ...) instead of a fixed
// "local.netget" regardless of origin — index.html's static <title> was a
// placeholder only, this is what actually wins once the app boots.
document.title = window.location.hostname;
followThemeFavicon();

// Bootstraps through mount() (instead of a plain createRoot().render()) so
// this app's chrome participates in the Semantic Inspector graph — see
// packages/GUI/Typescript/npx/template/src/runtime.tsx for the same pattern
// applied to the this.gui CLI template. App.jsx's router/pages are untouched
// component references here; mount() only needs to own the outermost root.
//
// this.gui's own <Theme> already wraps its children in a real MUI
// ThemeProvider + CssBaseline (see gui/Theme/Theme.tsx) — there used to be
// a second, hand-rolled MUI ThemeProvider (CustomThemeProvider, from
// context/ThemeContext.jsx) nested inside it. Nested ThemeProviders don't
// merge, the inner one wins — so every this.gui component's `sx` theme
// tokens (Namespace, Layout, ThemeLauncher, ...) had been resolving
// against that separate hand-rolled theme instead of this.gui's own the
// whole time, silently. CustomThemeProvider's only other export
// (useThemeToggle) had zero consumers anywhere in this app — removed
// outright rather than left half-wired.
// The public sites show a "Coming Soon" curtain until the right code is entered (session/comingSoon.js); elsewhere it is transparent.
const GatedApp = (props) => <ComingSoonGate><App {...props} /></ComingSoonGate>;

const spec = {
  type: StrictMode,
  children: {
    type: Theme,
    props: { 'data-gui-component': 'Theme' },
    children: { type: GatedApp, props: { 'data-gui-component': 'App' } },
  },
};

// Thin `me`-shaped adapter for the Semantic Inspector's Explain feature
// (hasKernelExplain() in this.gui's runtime/inspector.tsx just needs
// .explain/.execute to exist as functions). Not a real .me kernel in the
// browser — netget's own monad (kernel/netgetMonadProcess.ts) holds the
// real state; these two calls go through same-origin passthrough routes
// in localNetget.js, which forward to that monad's /explain and /inspect.
const me = {
  explain: async (path) => {
    const res = await fetch('/explain', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path }),
    });
    const payload = await res.json();
    if (!res.ok || payload?.ok === false) throw new Error(payload?.error || 'Explain failed');
    return payload.explanation;
  },
  execute: async (path, args) => {
    // /inspect is an admin read: it carries this panel's own local admin session (utils/gateways.js).
    let token = null;
    try { token = sessionFor(window.localStorage, { local: true }); } catch { token = null; }
    const res = await fetch('/inspect', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ path, ...args }),
    });
    const payload = await res.json();
    if (!res.ok || payload?.ok === false) throw new Error(payload?.error || 'Inspect failed');
    return payload.inspection;
  },
};

mount(spec, '#root', {
  gui: {},
  React,
  ReactDOM,
  me,
  // inspectorToggleVisible stays false — the LeftBar's own Dev Tools
  // popover (wrench icon, bottom of the rail) already has a Semantic
  // Inspector on/off toggle; a second floating bottom-right button would
  // duplicate it (see mount.ts's own normalizeMountDevtools comment for
  // the confirmed-live bug two live inspector instances caused).
  //
  // The inspector is mounted (so the Dev Tools wrench in either branch can
  // switch it on) but starts OFF. mount.ts only mounts SelectionProvider /
  // RuntimeInspector when devtools is requested, and `inspector: true` asks
  // for that AND for it to start enabled -- which left inspection/hover-select
  // on at every page load. `enabled: true` requests the mount; the explicit
  // `inspector: false` / `adminView: false` set the initial state, and an
  // explicit false also wins over a preference stored by an earlier toggle.
  devtools: { enabled: true, inspector: false, adminView: false, inspectorToggleVisible: false },
});
