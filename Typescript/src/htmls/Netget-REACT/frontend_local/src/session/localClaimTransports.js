// localClaimTransports.js -- the network and the agent for gatewayConnect.js's local claim, on the machine's door.
// Pure apart from the fetch and the agent call it is handed (tests pass fakes). The page never signs: every proof comes
// from the identity agent, on ITS origin (never this door's), opened by this.gui's requestOperation inside a click.
import { CHECK_AUTH_PATH, LOCAL_RUNTIMES_PATH } from './gatewayConnect.js';

export const DEFAULT_IDENTITY_AGENT = 'https://cleaker.me/';

/**
 * Where the identity agent lives: VITE_IDENTITY_AGENT_ORIGIN, else window.__NETGET_IDENTITY_AGENT__, else cleaker.me.
 * Refused (AGENT_ORIGIN_INVALID) when it is not http(s) or is this page's own origin: the agent must not be the page.
 */
export function identityAgentUrl({ env = {}, win = null, pageOrigin = '' } = {}) {
  const raw = String((env && env.VITE_IDENTITY_AGENT_ORIGIN) || (win && win.__NETGET_IDENTITY_AGENT__) || DEFAULT_IDENTITY_AGENT).trim();
  let url;
  try { url = new URL(raw); } catch { throw new Error('AGENT_ORIGIN_INVALID'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('AGENT_ORIGIN_INVALID');
  if (pageOrigin && url.origin === new URL(pageOrigin).origin) throw new Error('AGENT_ORIGIN_INVALID');
  return url.href;
}

async function readJson(res) {
  try { return await res.json(); } catch { return null; }
}

/**
 * transports for prepareClaim / commitClaim / askStanding / askLocalRuntimes. Every route is this door's own (relative
 * to origin); answers are returned as they come (a refusal is read by gatewayConnect.js, not thrown here).
 */
export function localClaimTransports({ origin, fetchImpl, agentUrl, requestOperation }) {
  const base = new URL(origin).origin;
  const f = fetchImpl;
  const get = async (path, headers = {}) => readJson(await f(base + path, { method: 'GET', headers: { Accept: 'application/json', ...headers }, credentials: 'omit', cache: 'no-store' }));
  const post = async (path, body) => readJson(await f(base + path, { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, body: JSON.stringify(body), credentials: 'omit' }));
  return Object.freeze({
    gatewayIdentity: () => get('/gateway-identity'),
    verifyCode: (code) => post('/setup/verify-code', { code }),
    challenge: (body) => post('/setup/challenge', body),
    claim: (body) => post('/setup/claim', body),
    checkAuth: (proof) => get(CHECK_AUTH_PATH, { 'X-Me-Proof': proof }),
    localRuntimes: async (proof) => {
      const res = await f(base + LOCAL_RUNTIMES_PATH, { method: 'GET', headers: { Accept: 'application/json', 'X-Me-Proof': proof }, credentials: 'omit', cache: 'no-store' });
      return { status: res.status, body: await readJson(res) };
    },
    // Called synchronously by gatewayConnect.js from the click: requestOperation opens the agent's window right away.
    agent: (operation) => requestOperation({ agentUrl, operation }),
    // The selected root's users: its monad's public directory ({ users: [{ username }] }), reached through this door.
    directory: async (transportOrigin) => readJson(await f(String(transportOrigin).replace(/\/+$/, '') + '/', { method: 'GET', headers: { Accept: 'application/json' }, credentials: 'omit' })),
  });
}
