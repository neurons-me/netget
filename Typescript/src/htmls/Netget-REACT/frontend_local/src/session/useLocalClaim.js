// useLocalClaim.js -- the QR.me's claim and standing on the machine's own door (127.0.0.1), driving gatewayConnect.js.
// The page never signs in: the identity agent (its own origin, identityAgentUrl) signs each step, in a window that must
// open inside a click -- so every agent step starts synchronously from one (onConnect, standing.action, a button).
//
//   no owner yet -> install code (netget claim printed it) -> prepareClaim (network only) -> "Sign the claim" (agent)
//                   -> commitClaim -> "Check my standing" (agent) -> askStanding
//   an owner     -> the QR's connect (agent) -> askStanding
// Then, only for the owner (or the explicit runtimes grant): root/ (LocalRootPanel.jsx).
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { requestOperation } from 'this.gui/react';
import {
  askLocalRuntimes, askStanding, claimRoot, commitClaim, connectStep, doorLine, explainClaimError, localClaimNamespace,
  mayReadRuntimes, prepareClaim, usersUnderRoot,
} from './gatewayConnect.js';
import { identityAgentUrl, localClaimTransports } from './localClaimTransports.js';

const RUNTIME_ERRORS = {
  NOT_INSTALLATION_AUTHORITY: 'This .me is not the installation\'s owner and holds no runtimes grant.',
  ME_PROOF_REQUIRED: 'The gateway did not receive a signed request.',
};

function say(error) {
  const msg = String((error && error.message) || error || '');
  if (msg === 'AGENT_ORIGIN_INVALID') return 'The identity agent is not configured (VITE_IDENTITY_AGENT_ORIGIN): it must be another origin than this page.';
  if (msg.startsWith('identity agent: ')) return 'The identity agent did not answer (' + msg.slice('identity agent: '.length) + ').';
  if (msg.startsWith('RUNTIMES_REFUSED:')) { const c = msg.slice('RUNTIMES_REFUSED:'.length); return RUNTIME_ERRORS[c] || 'The gateway refused: ' + c; }
  return explainClaimError(error) || msg || 'Something went wrong.';
}

/**
 * @param {{ entry: object, enabled: boolean, transportOrigin: string, env?: object }} input
 *   enabled: only on the machine's own door; elsewhere nothing is asked and nothing is returned.
 */
export function useLocalClaim({ entry, enabled, transportOrigin, env = {} }) {
  const root = claimRoot(entry);
  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1';
  const [config] = useState(() => {
    try {
      return { agentUrl: identityAgentUrl({ env, win: typeof window !== 'undefined' ? window : null, pageOrigin: origin }), error: null };
    } catch (error) { return { agentUrl: null, error }; }
  });
  const transports = useMemo(() => localClaimTransports({
    origin, fetchImpl: (...a) => fetch(...a), agentUrl: config.agentUrl, requestOperation,
  }), [origin, config.agentUrl]);

  const [step, setStep] = useState(null); // null (asking) | 'claim' | 'check-auth'
  const [signer, setSigner] = useState(null);
  const [setupCode, setSetupCode] = useState('');
  const [prepared, setPrepared] = useState(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState(config.error ? say(config.error) : null);
  const [standing, setStanding] = useState(null); // askStanding's answer
  const [runtimes, setRuntimes] = useState(null);
  const [users, setUsers] = useState(null);
  const signerRef = useRef(null);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    transports.gatewayIdentity()
      .then((g) => { if (!cancelled) setStep(connectStep(g)); })
      .catch(() => { if (!cancelled) setStep('check-auth'); });
    return () => { cancelled = true; };
  }, [enabled, transports]);

  const onNamespaceChange = useCallback((ctx) => {
    let next = null;
    try { next = ctx && ctx.identity ? localClaimNamespace(ctx.identity, root) : null; } catch { next = null; }
    if (next === signerRef.current) return;
    signerRef.current = next;
    setSigner(next);
    setPrepared(null);
    setStanding(null);
    setRuntimes(null);
    setError(config.error ? say(config.error) : null);
  }, [root, config.error]);

  const run = useCallback((label, start, done) => {
    // start() is called synchronously: an agent window opens inside the click that called run().
    setBusy(true); setError(null); setProgress(label);
    let pending;
    try { pending = start(); } catch (e) { pending = Promise.reject(e); }
    Promise.resolve(pending).then(done, (e) => setError(say(e))).finally(() => { setBusy(false); setProgress(null); });
  }, []);

  const checkStanding = useCallback((who) => {
    if (!config.agentUrl) { setError(say(config.error)); return; }
    run('Approve in your .me agent\'s window…', () => askStanding({ signer: who, origin, transports, root }), (answer) => setStanding(answer));
  }, [config, origin, transports, root, run]);

  const identityConnect = useMemo(() => (enabled ? {
    busy,
    label: step === 'claim' ? 'Claim this gateway with your .me' : 'Connect with your .me',
    onConnect: (ctx) => {
      let who;
      try { who = localClaimNamespace(ctx && ctx.identity, root); } catch (e) { setError(say(e)); return; }
      signerRef.current = who; setSigner(who);
      if (step === 'check-auth') checkStanding(who);
      else setError(null); // claim: the install code comes first (under the QR)
    },
  } : undefined), [enabled, busy, step, root, checkStanding]);

  const prepare = useCallback(() => {
    if (!signer) { setError('Type your username on the QR first (for example ana).'); return; }
    run('Checking the install code…', () => prepareClaim({ username: signer, setupCode, origin, transports, root }), (p) => {
      if (p.owned) { setStep('check-auth'); setPrepared(null); return; }
      setPrepared(p);
    });
  }, [signer, setupCode, origin, transports, root, run]);

  const signClaim = useCallback(() => {
    if (!config.agentUrl) { setError(say(config.error)); return; }
    run('Approve the claim in your .me agent\'s window…', () => commitClaim({ prepared, transports }), () => { setPrepared(null); setStep('check-auth'); });
  }, [config, prepared, transports, run]);

  const owner = Boolean(standing && mayReadRuntimes(standing.standing));

  const refreshRuntimes = useCallback(() => {
    if (!signer || !config.agentUrl) return;
    run('Approve reading this installation\'s runtimes…', () => askLocalRuntimes({ signer, origin, transports, root }), (view) => setRuntimes(view));
  }, [signer, config.agentUrl, origin, transports, root, run]);

  // The root's users: public (its monad's directory), read once the owner is known; no agent window.
  useEffect(() => {
    if (!enabled || !owner) return undefined;
    let cancelled = false;
    transports.directory(transportOrigin).then((d) => { if (!cancelled) setUsers(usersUnderRoot(d, root)); }).catch(() => { if (!cancelled) setUsers([]); });
    return () => { cancelled = true; };
  }, [enabled, owner, transports, transportOrigin, root]);

  const standingView = useMemo(() => {
    if (!enabled) return null;
    const line = standing ? standing.line : signer ? doorLine(signer, typeof window !== 'undefined' ? window.location.host : '127.0.0.1') : null;
    let action = null;
    let children = null;
    if (step === 'claim' && !prepared && signer) {
      children = createElement('div', { className: 'netget-local-claim-code' },
        createElement('label', { htmlFor: 'netget-install-code' }, 'Install code (netget claim)'),
        createElement('input', { id: 'netget-install-code', value: setupCode, autoComplete: 'one-time-code', spellCheck: false, onChange: (e) => setSetupCode(e.target.value) }),
        createElement('button', { type: 'button', onClick: prepare, disabled: busy || !setupCode.trim() }, 'Continue'));
    }
    if (step === 'claim' && prepared) action = { label: 'Sign the claim', onClick: signClaim, disabled: busy };
    if (step === 'check-auth' && signer && !standing) action = { label: 'Check my standing', onClick: () => checkStanding(signer), disabled: busy };
    return { line, text: standing ? standing.text : null, progress, error, action, children };
  }, [enabled, standing, signer, step, prepared, setupCode, busy, progress, error, prepare, signClaim, checkStanding]);

  return {
    enabled, root, signer, step, busy, owner,
    identityConnect, onNamespaceChange, standing: standingView,
    runtimes, users, refreshRuntimes,
  };
}
