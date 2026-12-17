/* eslint-disable react/prop-types -- plain props from App.jsx; this app declares no prop-types dependency */
// LocalRootPanel.jsx -- root/ on the machine's own door, shown only after the agent-signed standing says owner (or the
// explicit runtimes grant). Three sections, never mixed (gatewayConnect.js, "root/ on the machine's door"):
//   Runtimes locales  -- this installation's monads, each with its root and status (GET /connect/local-runtimes, signed)
//   Usuarios bajo este root -- the selected root's branches (<username>.<root>); a branch is not the installation
//   Crear namespace (solo CLI en este corte) -- the exact command and what it needs; this page runs nothing
import { useState } from 'react';
import { createRootPreview, explainRootBlock } from './gatewayConnect.js';

const box = { position: 'fixed', right: 16, bottom: 16, width: 'min(420px, calc(100vw - 32px))', maxHeight: '70vh', overflow: 'auto', padding: 12, borderRadius: 10, background: 'rgba(16,16,20,0.92)', color: '#eee', font: '13px/1.4 system-ui, sans-serif', zIndex: 50 };
const h = { margin: '10px 0 4px', fontSize: 13, fontWeight: 600 };
const mono = { fontFamily: 'ui-monospace, monospace' };

export default function LocalRootPanel({ root, runtimes, users, onRefresh, busy, host }) {
  const [name, setName] = useState('');
  const [namespace, setNamespace] = useState('');
  const preview = createRootPreview({ name, namespace, localRuntimes: runtimes ? runtimes.localRuntimes : [], derivedAliases: runtimes ? runtimes.derivedAliases : [], host });
  const typed = Boolean(name.trim() || namespace.trim());
  return (
    <section aria-label="root/" data-testid="netget-local-root" style={box}>
      <div style={{ ...mono, fontWeight: 600 }}>{root}/</div>

      <h2 style={h}>Runtimes locales</h2>
      <button type="button" onClick={onRefresh} disabled={busy}>{runtimes ? 'Actualizar' : 'Cargar'} (firma tu .me)</button>
      {runtimes && (runtimes.localRuntimes.length === 0
        ? <p>Esta instalación no tiene runtimes registrados.</p>
        : (
          <ul data-testid="netget-local-runtimes">
            {runtimes.localRuntimes.map((r) => (
              <li key={r.name}><span style={mono}>{r.root}</span> · {r.status} · {r.name}{r.port ? ' :' + r.port : ''}</li>
            ))}
          </ul>
        ))}
      {runtimes && runtimes.derivedAliases.length > 0 && (
        <p style={{ opacity: 0.75 }}>Alias derivados de localhost (no son roots): <span style={mono}>{runtimes.derivedAliases.join(', ')}</span></p>
      )}

      <h2 style={h}>Usuarios bajo este root</h2>
      {users === null ? <p>…</p> : users.length === 0 ? <p>Sin usuarios todavía.</p> : (
        <ul data-testid="netget-root-users">
          {users.map((u) => <li key={u.namespace} style={mono}>{u.namespace}</li>)}
        </ul>
      )}
      <p style={{ opacity: 0.75 }}>Reclamar una rama no concede administración de la instalación.</p>

      <h2 style={h}>Crear namespace (solo CLI en este corte)</h2>
      <label>Namespace (root) <input value={namespace} onChange={(e) => setNamespace(e.target.value)} placeholder="cleaker.me" spellCheck={false} /></label>
      <label> Proceso <input value={name} onChange={(e) => setName(e.target.value)} placeholder="cleaker" spellCheck={false} /></label>
      {typed && preview.blocked && <p role="alert">{explainRootBlock(preview.blocked)}</p>}
      {preview.command && <pre data-testid="netget-create-root-command" style={{ ...mono, whiteSpace: 'pre-wrap', userSelect: 'all' }}>{preview.command}</pre>}
      {preview.warnings.map((w) => <p key={w} role="note">⚠ {w}</p>)}
      <ul>
        {preview.requirements.map((r) => <li key={r}>{r}</li>)}
      </ul>
      <p style={{ opacity: 0.75 }}>Esta página no ejecuta el comando.</p>
    </section>
  );
}
