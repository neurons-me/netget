import assert from 'node:assert/strict';

// ONE entry for every door. The page mounts the same shell (`<Cleaker>`) at cleaker.me, at www and handles, at
// netget.site, at localhost and at 127.0.0.1, in namespace mode and with nothing over it: the first encounter is the
// namespace's bare landing (Storybook "Getting Started/Namespace -> 1 · Namespace only"), the QR.me alone. This test pins:
//
//   * namespace / transport come from what the monad (boot) or the gateway (/main-server-namespace) declared;
//     the address bar is only a draft when nothing declared them
//   * the door never decides access: resolveEntry only says which namespace and where the entrance is
//   * 127.0.0.1 (root mode) IS the gateway's own namespace: no brand, no rail policy, the namespace's root
//   * the panel (NETGET_DOCUMENT, offerGatewayDocument, Home/Domains/Logs) is gone; /netget on a namespace's origin is
//     still the pointer to the machine's own door (GRO-50)
//
// (frontendRole itself is unchanged and covered by frontend-provider-boot.test.ts; the capability resolvers the next
// step will need are covered by gateway-capabilities.test.ts.)
const entryModule = await import('../src/htmls/Netget-REACT/frontend_local/src/session/entryContext.js');
const { resolveEntry, needsDeclaration, ENTRY_KINDS } = entryModule;

const namespaceBoot = { namespace: 'cleaker.me', modules: [] };
const bothBoot = { namespace: 'cleaker.me', modules: ['netget/gateway'] };
const handleBoot = { namespace: 'jabellae.cleaker.me', rootNamespace: 'cleaker.me', modules: ['netget/gateway'], handle: 'jabellae' };
const declaredMain = { namespace: 'cleaker.me', mainServerName: 'netget.site' };

assert.deepEqual([...ENTRY_KINDS].sort(), ['gateway', 'host', 'namespace']);

// ── the namespace's own doors: cleaker.me, www, a handle ───────────────────────────────────────────────────────────
for (const [host, boot] of [['cleaker.me', bothBoot], ['www.cleaker.me', bothBoot], ['cleaker.me', namespaceBoot], ['jabellae.cleaker.me', handleBoot]] as const) {
  const e = resolveEntry({ host, boot, declared: declaredMain, pathname: '/' });
  assert.equal(e.kind, 'namespace', `${host}: a namespace door`);
  assert.equal(e.namespace, 'cleaker.me', `${host}: the link goes to the ROOT namespace, never to the address bar or a handle`);
  assert.equal(e.namespaceSource, 'declared', `${host}: the monad said so`);
  assert.equal(e.isMainServerDoor, false, `${host}: not the main server's door`);
  assert.equal(e.canonicalPath, null);
  assert.equal(e.semanticPath, '/');
  assert.equal(e.brand, null, `${host}: the page IS the namespace, so no app brand (netget's) over it`);
  assert.equal('hideBarItems' in e, false, `${host}: the namespace door does not carry netget rail policy`);
  assert.equal(needsDeclaration({ host, boot }), false, `${host}: nothing to wait for, the monad already declared the namespace`);
}

// ── the gateway's doors: netget.site (declared main server), localhost, anything nginx serves statically ──────────────
{
  const e = resolveEntry({ host: 'netget.site', boot: null, declared: declaredMain, pathname: '/' });
  assert.equal(e.kind, 'gateway');
  assert.equal(e.isMainServerDoor, true);
  assert.equal(e.namespace, 'cleaker.me', 'the main server door links to the DECLARED namespace');
  assert.equal(e.namespaceSource, 'declared');
  assert.equal(e.semanticPath, '/netget');
  assert.deepEqual(e.hideBarItems, ['users', 'blockchain', 'url', 'dashboard']);
  assert.equal(e.brand, null, 'netget.site: no app is drawn over the namespace any more, so no app brand');
  assert.equal(needsDeclaration({ host: 'netget.site', boot: null }), true, 'nginx-served: it must ask the gateway which door this is');
  assert.equal(resolveEntry({ host: 'netget.site', boot: null, declared: declaredMain, pathname: '/netget' }).canonicalPath, '/', 'an old /netget link moves to /');
}
for (const declared of [null, { namespace: 'localhost', mainServerName: null }]) {
  const e = resolveEntry({ host: 'localhost', boot: null, declared, pathname: '/' });
  assert.equal(e.kind, 'gateway');
  assert.equal(e.isMainServerDoor, false);
  assert.equal(e.namespace, 'localhost', 'no declaration: the host is a draft of the namespace');
  assert.equal(e.namespaceSource, 'address', '...and the shell says so (it signs and claims nothing meanwhile)');
  assert.equal(e.semanticPath, '/');
  assert.deepEqual(e.hideBarItems, ['url', 'dashboard']);
}

// ── root mode: the machine's own address (docs/MachineAndNamespace.md) ─────────────────────────────────────────────────────
{
  for (const host of ['127.0.0.1', '::1', '[::1]']) {
    const e = resolveEntry({ host, boot: null, declared: null, pathname: '/' });
    assert.equal(e.kind, 'gateway', `${host}: the gateway's own door`);
    assert.equal(e.rootMode, true, `${host}: root mode`);
    assert.equal(e.isMainServerDoor, false, 'root mode is not the public main-server door');
    assert.equal(e.semanticPath, '/', `${host}: the page IS the gateway's namespace: its root`);
    assert.equal(e.brand, null, `${host}: no brand, so the bare landing (the QR alone) starts`);
    assert.equal('hideBarItems' in e, false, `${host}: no rail policy over the namespace's own landing`);
    assert.equal(e.canonicalPath, '/netget', `${host}: arriving at the machine's address enters netget's site (/netget)`);
  }
  const named = resolveEntry({ host: '127.0.0.1', boot: null, declared: { namespace: 'Cleaker.me', mainServerName: 'netget.site' }, pathname: '/netget' });
  assert.equal(named.namespace, 'cleaker.me', 'root mode works in the namespace this machine declares');
  assert.equal(named.namespaceSource, 'declared');
  assert.equal(named.canonicalPath, null, '/netget on root mode is netget\'s own home: left where it is');
  assert.equal(resolveEntry({ host: '127.0.0.1', boot: null, declared: null, pathname: '/netget/namespaces' }).canonicalPath, null, 'a deep link stays');
  const bare = resolveEntry({ host: '127.0.0.1', boot: null, declared: null, pathname: '/' });
  assert.equal(bare.namespaceSource, 'declared', "no declaration: netget's default (localhost) is this door's namespace, editable on the QR.me");
  assert.equal(bare.namespace, 'localhost', 'no declaration: the machine door defaults to localhost (never the IP literal)');
  assert.equal(entryModule.DEFAULT_MACHINE_NAMESPACE, 'localhost');
  for (const host of ['::1', '[::1]']) assert.equal(resolveEntry({ host, boot: null, declared: null, pathname: '/' }).namespace, 'localhost', `${host}: same default`);
  // localhost is a name: never root mode
  assert.equal(resolveEntry({ host: 'localhost', boot: null, declared: null, pathname: '/' }).rootMode, undefined, 'localhost is a namespace door, not root mode');
}

// ── the separate host surface is not a composition of this app ─────────────────────────────────────────────────────────
assert.equal(resolveEntry({ host: 'local.host', boot: null, declared: null, pathname: '/' }).kind, 'host');

// ── a door never decides the namespace by itself ───────────────────────────────────────────────────────────────────────
{
  const viaBoot = resolveEntry({ host: 'cleaker.me', boot: bothBoot, declared: null, pathname: '/' });
  const viaBootAndDeclared = resolveEntry({ host: 'cleaker.me', boot: bothBoot, declared: declaredMain, pathname: '/' });
  assert.deepEqual(viaBoot, viaBootAndDeclared, 'what the gateway declares does not change what the monad already said');
}

// ── no document: the panel is gone ───────────────────────────────────────────────────────────────────────────────────
assert.equal('NETGET_DOCUMENT' in entryModule, false, 'there is no netget document any more');
assert.equal(typeof (entryModule as any).netgetDocumentFor, 'undefined', 'there is no document picker on resolveEntry');
for (const [host, boot] of [['localhost', null], ['127.0.0.1', null], ['netget.site', null], ['cleaker.me', bothBoot]] as const) {
  assert.equal('document' in resolveEntry({ host, boot, declared: null, pathname: '/' }), false, `${host}: the resolved entry carries no document`);
}

// ── App.jsx composes ONE entry: no second app chosen by the hostname ───────────────────────────────────────────────────
import fs from 'node:fs';
import path from 'node:path';
const app = fs.readFileSync(path.resolve('src/htmls/Netget-REACT/frontend_local/src/App.jsx'), 'utf8');
assert.equal((app.match(/<Cleaker\b/g) || []).length, 1, 'one shell, mounted once');
assert.ok(!/<Namespace\b/.test(app), 'the shell is <Cleaker>, not a second landing');
assert.ok(!/ROLE\s*===\s*['"](cleaker|gateway)['"]/.test(app), 'no branch between a "cleaker" app and a "gateway" app');
assert.ok(/resolveEntry\(/.test(app), 'the one entry is resolved, then mounted');
for (const gone of ['NETGET_DOCUMENT', 'NETGET_PAGES', 'offerDocument', 'offerGatewayDocument(', 'GATEWAY_RESOLVERS', 'DoorRouter', 'lazyPage', 'brand=', 'site=', 'document=', 'pages=']) {
  assert.ok(!app.includes(gone), `App.jsx: no ${gone} (the old panel is gone)`);
}
// 2026-12-18: netget is the SITE of the machine's own door only (Cleaker `site` + its brand + read-only pages), the
// composition of Storybook "Namespace -> 4 · A gateway door". Every other door keeps the namespace alone.
assert.ok(/entry\.rootMode\s*\?\s*\{\s*site:\s*true,\s*brand:\s*NETGET_BRAND,\s*document:\s*NETGET_SITE_DOCUMENT,\s*pages:\s*NETGET_SITE_PAGES\s*\}\s*:\s*\{\}/.test(app),
  'netget\'s site is spread on the shell only when entry.rootMode');
for (const page of ['Home', 'Logs', 'Domains', 'Monad', 'Machine', 'Terms', 'Privacy']) {
  assert.ok(!new RegExp(`pages/${page}`).test(app), `${page}: not part of the app`);
}
assert.ok(/atPanelPointer\(/.test(app) && /<GatewayPointer\b/.test(app), 'a namespace origin at /netget renders the pointer to the machine');

// The /netget pointer: drawn on a namespace's origin, leading to the machine's own door
import * as pointerModule from '../src/htmls/Netget-REACT/frontend_local/src/session/offerGatewayDocument.js';
import { atGatewayPointer, atPanelPointer, servesPanel, machinePanelAddress, GATEWAY_BRANCH_ROUTES } from '../src/htmls/Netget-REACT/frontend_local/src/session/offerGatewayDocument.js';
{
  const root = { kind: 'gateway', rootMode: true };
  assert.equal(atGatewayPointer({ entry: root, pathname: '/' }), true, 'root mode enters at the /netget pointer');
  assert.equal(atPanelPointer({ entry: root, pathname: '/' }), false, 'root mode is the machine itself, never the pointer');
  assert.equal('offerGatewayDocument' in pointerModule, false, 'nothing offers a document any more');
  assert.deepEqual([...GATEWAY_BRANCH_ROUTES], ['/netget'], "the gateway branch is /netget alone: the panel's routes are gone");
}

const nsEntry = resolveEntry({ host: 'cleaker.me', boot: bothBoot, declared: declaredMain, pathname: '/' });
const handleEntry = resolveEntry({ host: 'jabellae.cleaker.me', boot: handleBoot, declared: declaredMain, pathname: '/' });
const mainEntry = resolveEntry({ host: 'netget.site', boot: null, declared: declaredMain, pathname: '/' });
assert.equal(atGatewayPointer({ entry: nsEntry, pathname: '/' }), false, 'the namespace root is not the /netget pointer');
assert.equal(atGatewayPointer({ entry: handleEntry, pathname: '/' }), false, 'a handle root is not the /netget pointer');
assert.equal(atGatewayPointer({ entry: handleEntry, pathname: '/netget' }), true, 'a handle at /netget is the pointer');
// GRO-50: the pointer LEADS to the machine's panel; the panel is drawn only on the machine's own origin.
const localEntry = resolveEntry({ host: 'localhost', boot: null, declared: { namespace: 'localhost', mainServerName: null }, pathname: '/netget' });
const machineEntry = resolveEntry({ host: '127.0.0.1', boot: null, declared: { namespace: 'localhost', mainServerName: null }, pathname: '/netget' });
assert.equal(servesPanel(machineEntry), true, '127.0.0.1 (root mode) is the machine panel origin');
assert.equal(servesPanel(mainEntry), true, "netget.site (the declared main server's door) is the machine panel origin");
assert.equal(servesPanel(localEntry), false, 'localhost is a namespace origin, not the panel');
assert.equal(servesPanel(nsEntry) || servesPanel(handleEntry), false, 'cleaker.me and its handles are namespace origins');
assert.equal(atPanelPointer({ entry: localEntry, pathname: '/netget' }), true, 'localhost/netget is the pointer to the machine panel');
assert.equal(atPanelPointer({ entry: localEntry, pathname: '/netget/x' }), true, 'the whole /netget branch points at the machine on localhost');
assert.equal(atPanelPointer({ entry: localEntry, pathname: '/domains' }), false, '/domains is not a gateway route any more');
assert.equal(atPanelPointer({ entry: localEntry, pathname: '/' }), false, 'localhost/ is the namespace itself');
assert.equal(atPanelPointer({ entry: handleEntry, pathname: '/netget' }), true, 'a handle /netget points at the machine panel');
assert.equal(atPanelPointer({ entry: machineEntry, pathname: '/netget' }), false, '127.0.0.1/netget is the machine\'s own door, not a pointer');
assert.equal(atPanelPointer({ entry: mainEntry, pathname: '/' }), false, 'netget.site is the machine\'s own door, not a pointer');
// Where it leads: derived from what the gateway declares, never a fixed name.
assert.equal(machinePanelAddress({ declared: { namespace: 'localhost', mainServerName: null }, host: 'localhost', protocol: 'http:', port: '' }), 'http://127.0.0.1/netget', 'Mac: the machine address');
assert.equal(machinePanelAddress({ declared: null, host: 'localhost', protocol: 'http:', port: '18080' }), 'http://127.0.0.1:18080/netget', 'same scheme and port as the page');
assert.equal(machinePanelAddress({ declared: declaredMain, host: 'cleaker.me', protocol: 'https:', port: '' }), 'https://netget.site/', 'VM: the declared main server name');
assert.equal(machinePanelAddress({ declared: { mainServerName: 'Other.Example' }, host: 'localhost', protocol: 'http:', port: '' }), 'https://other.example/', 'a declared main server name wins, whatever it is');
assert.equal(machinePanelAddress({ declared: null, host: 'cleaker.me', protocol: 'https:', port: '' }), null, 'no declaration on a public name: no link to the visitor\'s own 127.0.0.1');
assert.equal(machinePanelAddress({ declared: { mainServerName: 'bad name/x' }, host: 'localhost', protocol: 'http:', port: '' }), 'http://127.0.0.1/netget', 'a malformed declared name is not linked');
assert.equal(atGatewayPointer({ entry: nsEntry, pathname: '/domains' }), false, 'Domains is gone from the gateway branch');
assert.equal(atGatewayPointer({ entry: mainEntry, pathname: '/' }), true, 'netget.site enters at /netget, including at /');

console.log('entry-composition: ok');
