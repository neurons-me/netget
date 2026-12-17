// useLocalClaim.js -- the QR.me's claim and standing on the machine's own door (127.0.0.1), driving gatewayConnect.js.
// This page is the door of its root (localhost), so an identity under that root (`suign.localhost`) signs in HERE: the
// card's Username + Secret, the .me derived in the page, nothing stored (identityConnect signHere). Every step after that
// is signed by the page itself (this.gui createPageSigner), no window: with the key this browser already holds for that
// .me in its keychain (unlocked here with its passphrase), or, while the keychain is empty, a key derived from the .me.
// The identity agent's window (identityAgentUrl) is for an identity from elsewhere, not this root's own.
//
//   no owner yet -> sign in on the card -> install code (netget claim printed it) -> prepareClaim (network only)
//                   -> "Sign the claim" (page) -> commitClaim -> askStanding (page)
//   an owner     -> sign in on the card -> askStanding (page)
// Then, only for the owner (or the explicit runtimes grant): root/ (LocalRootPanel.jsx).
import { createElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { browserLocalKeys, createPageSigner, requestOperation } from 'this.gui/react';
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
  if (msg === 'page signer: KEYCHAIN_HAS_OTHER_KEYS') return 'This .me already has keys in its keychain here; the page cannot add its own. Sign with a key you already hold (your .me agent).';
  if (msg.startsWith('page signer: ')) return 'This page could not sign for you (' + msg.slice('page signer: '.length) + ').';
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

  // Signed in on the card (identityConnect.onSignedIn): the page signs every step as that .me, no agent window.
  const [pageSession, setPageSession] = useState(null);
  const pageSessionRef = useRef(null);
  pageSessionRef.current = pageSession;
  const pageSigner = useMemo(() => (pageSession ? createPageSigner({ session: pageSession, origin, localKeys: browserLocalKeys }) : null), [pageSession, origin]);
  // KEY_LOCKED: the key this browser holds for the .me waits for its passphrase (the one set on the Keys page).
  const [locked, setLocked] = useState(null); // { keyId, label } | null
  const [passphrase, setPassphrase] = useState('');
  const steps = useMemo(() => (pageSigner ? { ...transports, agent: (op) => pageSigner.agent(op) } : transports), [transports, pageSigner]);
  const signing = pageSigner ? 'page' : config.agentUrl ? 'agent' : null;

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
    // Signed in on the card: the session says who signs, not the (now empty) Username field.
    if (pageSessionRef.current) return;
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
    Promise.resolve(pending).then(done, (e) => {
      if (e && e.reason === 'KEY_LOCKED') { setLocked(e.key || { keyId: '', label: '' }); setError(null); return; }
      setError(say(e));
    }).finally(() => { setBusy(false); setProgress(null); });
  }, []);

  const checkStanding = useCallback((who) => {
    if (!signing) { setError(say(config.error)); return; }
    run(signing === 'page' ? 'Checking your standing…' : 'Approve in your .me agent\'s window…', () => askStanding({ signer: who, origin, transports: steps, root }), (answer) => setStanding(answer));
  }, [config, signing, origin, steps, root, run]);

  // Signed in on the card: the signer is that session's own namespace (it must be <user>.<this root>).
  const onSignedIn = useCallback((session) => {
    let who = null;
    if (session) {
      try { who = localClaimNamespace(String(session.semanticNamespace).split('.')[0], root); } catch { who = null; }
      if (who !== String(session.semanticNamespace).toLowerCase()) who = null;
    }
    pageSessionRef.current = who ? session : null;
    setPageSession(who ? session : null);
    setLocked(null); setPassphrase('');
    signerRef.current = who; setSigner(who);
    setPrepared(null); setStanding(null); setRuntimes(null);
    setError(session && !who ? 'This page signs only for identities under ' + root + '.' : null);
  }, [root]);

  // With the page signing, the standing needs no click (no window to open): ask it once the identity is known.
  useEffect(() => {
    if (!enabled || !pageSigner || !signer || step !== 'check-auth' || standing || busy || error || locked) return;
    checkStanding(signer);
  }, [enabled, pageSigner, signer, step, standing, busy, error, locked, checkStanding]);

  const unlockKey = useCallback(() => {
    if (!pageSigner) return;
    run('Unlocking your key…', () => pageSigner.unlock(passphrase), (ok) => {
      setPassphrase('');
      if (ok) { setLocked(null); setError(null); }
      else setError('That passphrase does not open this key.');
    });
  }, [pageSigner, passphrase, run]);

  const identityConnect = useMemo(() => (enabled ? {
    busy,
    signHere: true,
    onSignedIn,
    label: step === 'claim' ? 'Claim this gateway with your .me' : 'Connect with your .me',
    onConnect: (ctx) => {
      let who;
      try { who = localClaimNamespace(ctx && ctx.identity, root); } catch (e) { setError(say(e)); return; }
      signerRef.current = who; setSigner(who);
      if (step === 'check-auth') checkStanding(who);
      else setError(null); // claim: the install code comes first (under the QR)
    },
  } : undefined), [enabled, busy, step, root, checkStanding, onSignedIn]);

  const prepare = useCallback(() => {
    if (!signer) { setError('Type your username on the QR first (for example ana).'); return; }
    run('Checking the install code…', () => prepareClaim({ username: signer, setupCode, origin, transports, root }), (p) => {
      if (p.owned) { setStep('check-auth'); setPrepared(null); return; }
      setPrepared(p);
    });
  }, [signer, setupCode, origin, transports, root, run]);

  const signClaim = useCallback(() => {
    if (!signing) { setError(say(config.error)); return; }
    run(signing === 'page' ? 'Signing the claim…' : 'Approve the claim in your .me agent\'s window…', () => commitClaim({ prepared, transports: steps }), () => { setPrepared(null); setStep('check-auth'); });
  }, [config, signing, prepared, steps, run]);

  const owner = Boolean(standing && mayReadRuntimes(standing.standing));

  const refreshRuntimes = useCallback(() => {
    if (!signer || !signing) return;
    run(signing === 'page' ? 'Reading this installation\'s runtimes…' : 'Approve reading this installation\'s runtimes…', () => askLocalRuntimes({ signer, origin, transports: steps, root }), (view) => setRuntimes(view));
  }, [signer, signing, origin, steps, root, run]);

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
    if (locked) {
      const name = locked.label ? ' "' + locked.label + '"' : '';
      children = createElement('div', { className: 'netget-local-claim-code' },
        createElement('label', { htmlFor: 'netget-key-passphrase' }, 'Passphrase of your key' + name),
        createElement('input', { id: 'netget-key-passphrase', type: 'password', value: passphrase, autoComplete: 'current-password', onChange: (e) => { setPassphrase(e.target.value); setError(null); }, onKeyDown: (e) => { if (e.key === 'Enter' && passphrase) unlockKey(); } }),
        createElement('button', { type: 'button', onClick: unlockKey, disabled: busy || !passphrase }, 'Unlock'));
      return { line, text: null, progress, error, action: null, children };
    }
    if (step === 'claim' && !prepared && signer) {
      children = createElement('div', { className: 'netget-local-claim-code' },
        createElement('label', { htmlFor: 'netget-install-code' }, 'Install code (netget claim)'),
        createElement('input', { id: 'netget-install-code', value: setupCode, autoComplete: 'one-time-code', spellCheck: false, onChange: (e) => setSetupCode(e.target.value) }),
        createElement('button', { type: 'button', onClick: prepare, disabled: busy || !setupCode.trim() }, 'Continue'));
    }
    if (step === 'claim' && prepared) action = { label: 'Sign the claim', onClick: signClaim, disabled: busy };
    if (step === 'check-auth' && signer && !standing) action = { label: 'Check my standing', onClick: () => checkStanding(signer), disabled: busy };
    return { line, text: standing ? standing.text : null, progress, error, action, children };
  }, [enabled, standing, signer, step, prepared, setupCode, busy, progress, error, prepare, signClaim, checkStanding, locked, passphrase, unlockKey]);

  return {
    enabled, root, signer, step, busy, owner,
    identityConnect, onNamespaceChange, standing: standingView,
    runtimes, users, refreshRuntimes,
  };
}
