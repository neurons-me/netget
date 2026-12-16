/* Educational app-overlay fixtures for the docs. No gateway, storage, signing or network access.
   Custom elements survive the shared .me gui-doc renderer's raw HTML blocks and work without its CDN scripts. */
(function () {
  'use strict';
  if (!window.customElements || customElements.get('netget-app-demo')) return;

  function ownRecord(state) {
    switch (state) {
      case 'removed': return null;
      case 'own': return { entry: 'static', release: 'a1' };
      case 'invalid': return { entry: 'static' };
      case 'missing': return { entry: 'static', release: 'gone' };
      default: return undefined;
    }
  }

  // Deliberately limited to one file-app name. This is a teaching model, not the runtime validator/resolver.
  function select(inherit, state, handle) {
    if (state === 'invalid') return { kind: 'refused', owner: handle + '.localhost', reason: 'Own declaration has no release. Root stays covered.' };
    if (state === 'missing') return { kind: 'refused', owner: handle + '.localhost', reason: 'Own release is absent. Do not substitute root files.' };
    if (state === 'own') return { kind: 'own', owner: handle + '.localhost', release: 'a1', reason: 'Valid own file app covers the root app.' };
    if (inherit) return { kind: 'inherited', owner: 'localhost', release: 'w1', reason: state === 'removed' ? 'null removes the override; inheritance returns.' : 'No own record; root opted into inheritance.' };
    return { kind: 'absent', owner: null, reason: 'No own app, and root inheritance is off.' };
  }

  const styles = `
    :host{display:block;margin:1.25rem 0;color:var(--mui-palette-text-primary,inherit);font:inherit;--line:var(--mui-palette-divider,rgba(127,127,127,.35));--accent:var(--mui-palette-primary-main,#2684a8)}
    *{box-sizing:border-box}.demo{border:1px solid var(--line);border-radius:16px;overflow:hidden;background:var(--mui-palette-background-paper,transparent)}
    .head{padding:18px 20px;border-bottom:1px solid var(--line)}.eyebrow{font-size:.7rem;font-weight:700;letter-spacing:.1em;text-transform:uppercase;opacity:.72}.head h3{margin:6px 0;font-size:1.15rem}.head p,.hint{margin:0;font-size:.83rem;line-height:1.5;opacity:.8}
    .controls{display:flex;flex-wrap:wrap;gap:14px;padding:18px 20px;align-items:end}.field{display:flex;flex-direction:column;gap:6px;font-size:.84rem;flex:1;min-width:190px}.check{display:flex;gap:8px;align-items:center;font-size:.85rem;min-height:40px}
    input,select,button{font:inherit;color:inherit}select,button{background:var(--mui-palette-background-default,transparent);border:1px solid var(--line);border-radius:8px;padding:9px 10px}select{width:100%}select option{background:var(--mui-palette-background-paper,#fff);color:var(--mui-palette-text-primary,#171717)}button{cursor:pointer}input{accent-color:var(--accent)}:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
    .flow{display:grid;grid-template-columns:1fr auto 1fr auto 1.1fr;gap:10px;padding:0 20px 18px;align-items:stretch}.node{border:1px solid var(--line);border-radius:10px;padding:12px;min-width:0}.node strong{display:block;font-size:.9rem;margin:5px 0}.node small{font-size:.76rem;opacity:.78}.arrow{align-self:center;font-size:1.2rem;opacity:.65}.chosen{border-color:var(--accent);border-width:2px}.node code{font-size:.77rem;overflow-wrap:anywhere}
    .out{margin:0 20px 18px;border-left:3px solid var(--accent);padding:10px 12px;background:rgba(127,127,127,.06);font-size:.86rem;line-height:1.55}.out strong{display:block}pre{margin:0;padding:16px 20px;max-height:330px;overflow:auto;background:rgba(127,127,127,.06);font:12px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre}.json{border-top:1px solid var(--line)}details summary{padding:12px 20px;cursor:pointer;font-size:.83rem}.foot{padding:12px 20px;border-top:1px solid var(--line)}
    .table-wrap{overflow:auto;padding:0 20px 18px}table{border-collapse:collapse;width:100%;font-size:.82rem}th,td{text-align:left;vertical-align:top;padding:10px;border-bottom:1px solid var(--line)}th{font-weight:650}td code{white-space:nowrap;font-size:.77rem}.world-note{padding:0 20px 16px;font-size:.86rem;line-height:1.5}.table-wrap~details pre{max-height:400px}
    @media(max-width:600px){.flow{grid-template-columns:1fr}.arrow{justify-self:center;transform:rotate(90deg);line-height:1}.controls,.head{padding:14px}.flow{padding:0 14px 14px}.out{margin:0 14px 14px}.table-wrap{padding:0 10px 14px}.field{min-width:0;flex-basis:100%}th,td{padding:8px 5px}}
  `;

  const worlds = [
    { title: '01 · Inherit, override, refuse', inherit: true, users: { u1: 'none', u2: 'own', u3: 'invalid' }, note: 'The invalid u3 record still covers wiki. It must not reveal root wiki.' },
    { title: '02 · Remove an override', inherit: true, users: { u1: 'none', u2: 'removed', u3: 'invalid' }, note: 'Only u2 changed: null restores its inherited wiki. u1 and u3 stay the same.' },
    { title: '03 · Root stops inheritance', inherit: false, users: { u1: 'none', u2: 'own', u3: 'invalid' }, note: 'u1 loses inheritance. u2 keeps its own app. u3 remains refused, not replaced.' }
  ];

  function element(tag, text, parent, attrs) {
    const e = document.createElement(tag);
    if (text !== undefined) e.textContent = text;
    Object.entries(attrs || {}).forEach(([k, v]) => e.setAttribute(k, v));
    if (parent) parent.appendChild(e);
    return e;
  }

  class NetgetAppDemo extends HTMLElement {
    connectedCallback() {
      if (this.shadowRoot) return;
      const root = this.attachShadow({ mode: 'open' });
      element('style', styles, root);
      const frame = element('section', undefined, root, { class: 'demo', 'aria-label': this.getAttribute('mode') === 'worlds' ? 'Miniature app universes' : 'App overlay explorer' });
      const head = element('div', undefined, frame, { class: 'head' });
      element('div', 'Interactive illustration · no live gateway', head, { class: 'eyebrow' });
      if (this.getAttribute('mode') === 'worlds') this.worlds(frame, head);
      else this.overlay(frame, head);
      element('p', 'Browser-only teaching fixtures. No credentials, private data or production state are accessed.', element('div', undefined, frame, { class: 'foot' }), { class: 'hint' });
    }

    overlay(frame, head) {
      element('h3', 'Which wiki does Ana see?', head);
      element('p', 'One change in the tree, one explicit selection and reason.', head);
      const controls = element('div', undefined, frame, { class: 'controls' });
      const label = element('label', 'Ana’s wiki record', controls, { class: 'field' });
      const state = element('select', undefined, label, { 'aria-label': 'Ana wiki record' });
      [['none', 'No own record'], ['own', 'Own release a1'], ['invalid', 'Invalid: no release'], ['removed', 'Removed: null'], ['missing', 'Own release missing on disk']].forEach(([v, t]) => element('option', t, state, { value: v }));
      const inheritLabel = element('label', undefined, controls, { class: 'check' });
      const inherit = element('input', undefined, inheritLabel, { type: 'checkbox', 'aria-label': 'Root wiki is inheritable' });
      inherit.checked = true;
      element('span', 'Root wiki: inherit', inheritLabel);
      const reset = element('button', 'Reset', controls, { type: 'button' });
      const flow = element('div', undefined, frame, { class: 'flow' });
      const out = element('div', undefined, frame, { class: 'out', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
      const details = element('details', undefined, frame, { class: 'json' });
      element('summary', 'Inspect the illustrative records', details);
      const json = element('pre', undefined, details);
      const update = () => {
        const answer = select(inherit.checked, state.value, 'ana');
        flow.replaceChildren();
        const rootNode = element('div', undefined, flow, { class: 'node' + (answer.kind === 'inherited' ? ' chosen' : '') });
        element('small', 'ROOT', rootNode); element('strong', 'localhost', rootNode); element('code', 'wiki · w1 · inherit: ' + inherit.checked, rootNode);
        element('span', '→', flow, { class: 'arrow', 'aria-hidden': 'true' });
        const userNode = element('div', undefined, flow, { class: 'node' + (answer.kind === 'own' ? ' chosen' : '') });
        element('small', 'USER BRANCH', userNode); element('strong', 'ana.localhost', userNode); element('code', state.options[state.selectedIndex].text, userNode);
        element('span', '→', flow, { class: 'arrow', 'aria-hidden': 'true' });
        const result = element('div', undefined, flow, { class: 'node chosen' });
        element('small', 'SELECTION', result); element('strong', answer.kind, result); element('code', answer.owner || 'No inherited app', result);
        out.replaceChildren();
        element('strong', 'ana.localhost/apps/wiki/ → ' + answer.kind, out);
        element('span', answer.reason, out);
        const records = { 'localhost/netget.apps.wiki': { entry: 'static', release: 'w1', inherit: inherit.checked }, 'ana.localhost/netget.apps.wiki': ownRecord(state.value) === undefined ? '(absent)' : ownRecord(state.value) };
        json.textContent = JSON.stringify(records, null, 2);
      };
      state.addEventListener('change', update);
      inherit.addEventListener('change', update);
      reset.addEventListener('click', () => { state.value = 'none'; inherit.checked = true; update(); });
      update();
    }

    worlds(frame, head) {
      element('h3', 'A universe is a tree plus expectations', head);
      element('p', 'Three explicit fixtures, one app name, three independent users.', head);
      const controls = element('div', undefined, frame, { class: 'controls' });
      const label = element('label', 'Choose a miniature world', controls, { class: 'field' });
      const picker = element('select', undefined, label, { 'aria-label': 'Miniature world' });
      worlds.forEach((w, i) => element('option', w.title, picker, { value: String(i) }));
      const note = element('p', undefined, frame, { class: 'world-note', role: 'status', 'aria-live': 'polite' });
      const wrap = element('div', undefined, frame, { class: 'table-wrap' });
      const table = element('table', undefined, wrap);
      const header = element('tr', undefined, element('thead', undefined, table));
      ['Request', 'Selection', 'Owner'].forEach(t => element('th', t, header, { scope: 'col' }));
      const body = element('tbody', undefined, table);
      const details = element('details', undefined, frame, { class: 'json' });
      element('summary', 'Inspect this world', details);
      const json = element('pre', undefined, details);
      const update = () => {
        const w = worlds[Number(picker.value)];
        note.textContent = w.note;
        body.replaceChildren();
        const rows = [['localhost/apps/wiki/', 'root', 'localhost'], ...Object.entries(w.users).map(([u, state]) => { const s = select(w.inherit, state, u); return [u + '.localhost/apps/wiki/', s.kind, s.owner || '—']; })];
        rows.forEach(row => { const tr = element('tr', undefined, body); row.forEach((value, i) => { const cell = element('td', undefined, tr); element(i === 0 ? 'code' : 'span', value, cell); }); });
        const users = {};
        Object.entries(w.users).forEach(([u, state]) => { users[u] = state === 'none' ? {} : { wiki: ownRecord(state) }; });
        json.textContent = JSON.stringify({ root: 'localhost', root_apps: { wiki: { entry: 'static', release: 'w1', inherit: w.inherit } }, users }, null, 2);
      };
      picker.addEventListener('change', update);
      update();
    }
  }
  customElements.define('netget-app-demo', NetgetAppDemo);
})();
