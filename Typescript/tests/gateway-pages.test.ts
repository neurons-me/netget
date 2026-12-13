import assert from 'node:assert/strict';
import fs from 'node:fs';

// The two Lua-rendered templates are the same minimal page with cleaker.js (one tree). None loads a second copy of the GUI
// (this.gui.umd.js + React).
const pages = {
  'src/htmls/GatewayStatus.html': ['{{STATE}}', '{{HOST}}', '{{TARGET}}', '{{PUBLIC_IP}}', '{{MAIN_SERVER}}', '{{DEV_SERVER_BUTTON}}'],
  'assets/namespace-surface/no-monad.html': ['{{HOST}}', '{{ROOTSPACE}}', '{{HINT}}', '{{ERROR}}', '{{HOST_JSON}}'],
};
for (const [file, placeholders] of Object.entries(pages)) {
  const html = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  assert.match(html, /<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/this\.gui@\d+\.\d+\.\d+\/dist\/cleaker\.js" integrity="sha384-[A-Za-z0-9+/=]+" crossorigin="anonymous"/, `${file}: cleaker.js, pinned with SRI`);
  assert.doesNotMatch(html, /this\.gui\.umd\.js|vendor\/react|ns-assets|unpkg\.com/, `${file}: no second copy of the GUI`);
  for (const p of placeholders) assert.ok(html.includes(p), `${file}: keeps ${p} (filled by the Lua renderer)`);
  if (!placeholders.length) assert.doesNotMatch(html, /\{\{[A-Z_]+\}\}/, `${file}: static, no placeholder`);
}
// The page the default server answers an unknown host with is the gateway's entry point as a .GUI page (2026-12-13):
// GUI.Address + the person's QR (GUI.CleakerMark), from the gateway's OWN GUI on the same origin -- React and
// this.gui.umd.js once each, no cleaker.js beside it, no CDN. Static: no placeholders, and the plain message is in the
// HTML itself, so the page reads the same if the GUI never comes up.
{
  const file = 'assets/gateway-pages/unknown-host.html';
  const html = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const count = (re: RegExp) => (html.match(re) ?? []).length;
  assert.equal(count(/<script src="\/vendor\/react\/react\.production\.min\.js"><\/script>/g), 1, `${file}: React from this origin, once`);
  assert.equal(count(/<script src="\/vendor\/react-dom\/react-dom\.production\.min\.js"><\/script>/g), 1, `${file}: ReactDOM from this origin, once`);
  assert.equal(count(/<script src="\/ns-assets\/this\.gui\.umd\.js"><\/script>/g), 1, `${file}: the gateway's own GUI, once`);
  assert.doesNotMatch(html, /cleaker\.js|cdn\.jsdelivr|unpkg\.com|https?:\/\/[^"']*\.js/, `${file}: no second copy, nothing from another origin`);
  assert.match(html, /GUI\.Address/, `${file}: where you are`);
  assert.match(html, /GUI\.CleakerMark/, `${file}: the person's QR`);
  assert.match(html, /reaches this gateway/, `${file}: the plain message without the GUI`);
  assert.match(html, /\/\.well-known\/netget\/domain/, `${file}: asks the gateway what it received and knows`);
  assert.match(html, /signAndWrite\('netget\.domains\.'/, `${file}: claiming is the person's own signed write`);
  assert.match(html, /signAndWrite\('netget\.hosting\.'/, `${file}: approving is the root's signed write`);
  assert.doesNotMatch(html, /\{\{[A-Z_]+\}\}/, `${file}: static, no placeholder`);
}
console.log('gateway-pages: ok');
