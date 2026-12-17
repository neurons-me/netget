// root/ on the machine's door, the page's half (frontend_local session/gatewayConnect.js, localClaimTransports.js):
// the runtimes read the agent signs, what the page keeps of the answer, the root's users, the CLI-only create preview,
// and the agent's origin. Pure: fakes for fetch and the agent. Proven:
//   * the runtimes read is exactly GET /connect/local-runtimes at this door; the grant must be the signer's
//   * a refusal is said in words, never turned into an empty list; only local-registry entries are kept
//   * users are <username>.<root>; a branch is not the installation (mayReadRuntimes is owner or the explicit grant)
//   * create: the exact command, nothing run; derived aliases / localhost / roots already running are refused
//   * the agent is another origin than the page; default https://cleaker.me/
import assert from 'node:assert/strict';

const C = await import('../src/htmls/Netget-REACT/frontend_local/src/session/gatewayConnect.js');
const T = await import('../src/htmls/Netget-REACT/frontend_local/src/session/localClaimTransports.js');

const ORIGIN = 'http://127.0.0.1';
const id = (namespace: string) => ({ namespace, identityHash: 'a'.repeat(64), keyId: 'k1' });

// 1. the operation
{
  const op = C.localRuntimesOperation({ audience: 'http://127.0.0.1/whatever' });
  assert.deepEqual({ ...op }, { action: 'read', namespace: 'localhost', audience: ORIGIN, method: 'GET', path: '/connect/local-runtimes', query: '[]', ttlMs: 60000 });
}

// 2. askLocalRuntimes through the real transports, with a fake fetch and a fake agent
{
  const calls: any[] = [];
  let agentCalls = 0;
  const projection = {
    ok: true, source: 'local-registry', gatewayId: 'gw',
    localRuntimes: [
      { source: 'local-registry', name: 'main', root: 'localhost', status: 'running', pidAlive: true, port: 9101, endpoint: 'http://127.0.0.1:9101' },
      { source: 'mesh', name: 'heard', root: 'elsewhere.net', status: 'running' },
      { source: 'local-registry', name: 'weird', root: 'Not A Name', status: 'running' },
    ],
    derivedAliases: { of: 'localhost', names: ['test-host', 'test-host.local'], creatable: false },
  };
  let answer: { status: number; body: any } = { status: 200, body: projection };
  const fetchImpl = async (url: string, init: any) => {
    calls.push({ url, init });
    return { status: answer.status, json: async () => answer.body } as any;
  };
  const transports = T.localClaimTransports({
    origin: ORIGIN + '/some/page', fetchImpl, agentUrl: 'https://cleaker.me/',
    requestOperation: ({ agentUrl, operation }: any) => { agentCalls++; assert.equal(agentUrl, 'https://cleaker.me/'); assert.equal(operation.path, '/connect/local-runtimes'); return Promise.resolve({ proof: 'PROOF', identity: id('ana.localhost') }); },
  });
  const pending = C.askLocalRuntimes({ signer: 'ana.localhost', origin: ORIGIN, transports });
  assert.equal(agentCalls, 1, 'the agent is asked synchronously, inside the click');
  const view = await pending;
  assert.equal(calls[0].url, ORIGIN + '/connect/local-runtimes');
  assert.equal(calls[0].init.headers['X-Me-Proof'], 'PROOF');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.deepEqual(view, { localRuntimes: [{ name: 'main', root: 'localhost', status: 'running', port: 9101 }], derivedAliases: ['test-host', 'test-host.local'] });

  answer = { status: 403, body: { ok: false, error: 'NOT_INSTALLATION_AUTHORITY' } };
  await assert.rejects(C.askLocalRuntimes({ signer: 'ana.localhost', origin: ORIGIN, transports }), /RUNTIMES_REFUSED:NOT_INSTALLATION_AUTHORITY/);
  await assert.rejects(C.askLocalRuntimes({ signer: 'bob.localhost', origin: ORIGIN, transports }), /SIGNER_MISMATCH/, 'the agent answered for another .me');
}

// 3. who may read: owner or the explicit grant, never a name
{
  assert.equal(C.mayReadRuntimes(C.standingFrom({ authenticated: true, isOwner: true, scopes: [] })), true);
  assert.equal(C.mayReadRuntimes(C.standingFrom({ authenticated: true, isAdmin: true, scopes: ['gateway:read', 'gateway:write'] })), false);
  assert.equal(C.mayReadRuntimes(C.standingFrom({ authenticated: true, scopes: [C.RUNTIMES_READ_SCOPE] })), true);
  assert.equal(C.mayReadRuntimes(C.standingFrom({ authenticated: false })), false);
  assert.equal(C.mayReadRuntimes(null), false);
}

// 4. users under the root
{
  const users = C.usersUnderRoot({ users: [{ username: 'sui' }, { username: 'Ana' }, { username: 'bad_name' }, { handle: 'bob' }, { username: 'sui' }] }, 'localhost');
  assert.deepEqual(users.map((u: any) => u.namespace), ['ana.localhost', 'bob.localhost', 'sui.localhost']);
  assert.deepEqual(C.usersUnderRoot(null), []);
}

// 5. create: CLI only
{
  const runtimes = [{ name: 'main', root: 'localhost', status: 'running' }, { name: 'cleaker', root: 'cleaker.me', status: 'running' }, { name: 'old', root: 'old.test', status: 'dead' }];
  const derivedAliases = ['test-host', 'test-host.local'];
  const ok = C.createRootPreview({ name: 'polls', namespace: 'Polls.Example', localRuntimes: runtimes, derivedAliases, host: '127.0.0.1' });
  assert.equal(ok.command, 'monads start polls --namespace polls.example');
  assert.equal(ok.blocked, null);
  assert.equal(ok.requirements.length, 3);
  const block = (input: any) => C.createRootPreview({ localRuntimes: runtimes, derivedAliases, host: '127.0.0.1', ...input }).blocked;
  assert.equal(block({ name: 'x', namespace: 'test-host.local' }), 'DERIVED_ALIAS');
  assert.equal(block({ name: 'x', namespace: 'test-host' }), 'DERIVED_ALIAS');
  assert.equal(block({ name: 'x', namespace: 'localhost' }), 'IS_LOCALHOST');
  assert.equal(block({ name: 'x', namespace: '127.0.0.1' }), 'IS_LOCALHOST');
  assert.equal(block({ name: 'x', namespace: 'cleaker.me' }), 'ROOT_ALREADY_RUNNING');
  assert.equal(block({ name: 'x', namespace: 'old.test' }), null, 'a dead runtime\'s root may be started again');
  assert.equal(block({ name: 'Bad Name!', namespace: 'a.test' }), 'PROCESS_NAME_INVALID');
  assert.equal(block({ name: 'x', namespace: 'not a name' }), 'NAMESPACE_INVALID');
  assert.equal(C.createRootPreview({ name: 'x', namespace: 'other-mac.local', host: 'other-mac.local' }).blocked, 'DERIVED_ALIAS', 'the page host when it is a .local alias');
  assert.match(C.createRootPreview({ name: 'x', namespace: 'printer.local' }).warnings.join(' '), /mDNS/);
  assert.match(C.createRootPreview({ name: 'x', namespace: 'ana.localhost' }).warnings.join(' '), /branch of localhost/);
  for (const b of ['DERIVED_ALIAS', 'IS_LOCALHOST', 'ROOT_ALREADY_RUNNING', 'PROCESS_NAME_INVALID', 'NAMESPACE_INVALID']) assert.ok(C.explainRootBlock(b));
  assert.equal(C.createRootPreview({ name: 'x', namespace: 'test-host.local', derivedAliases }).command, null, 'a blocked root has no command');
}

// 6. the agent's origin
{
  assert.equal(T.identityAgentUrl({}), 'https://cleaker.me/');
  assert.equal(T.identityAgentUrl({ env: { VITE_IDENTITY_AGENT_ORIGIN: 'http://agent.localhost:5173/' }, pageOrigin: ORIGIN }), 'http://agent.localhost:5173/');
  assert.equal(T.identityAgentUrl({ win: { __NETGET_IDENTITY_AGENT__: 'https://id.example/agent.html' } as any }), 'https://id.example/agent.html');
  assert.throws(() => T.identityAgentUrl({ env: { VITE_IDENTITY_AGENT_ORIGIN: 'http://127.0.0.1/agent' }, pageOrigin: 'http://127.0.0.1' }), /AGENT_ORIGIN_INVALID/, 'never this door');
  assert.throws(() => T.identityAgentUrl({ env: { VITE_IDENTITY_AGENT_ORIGIN: 'javascript:alert(1)' } }), /AGENT_ORIGIN_INVALID/);
}

// 7. the claim transports speak the routes gatewayConnect.js expects
{
  const seen: string[] = [];
  const fetchImpl = async (url: string, init: any) => { seen.push(init.method + ' ' + url + (init.body ? ' ' + init.body : '') + (init.headers['X-Me-Proof'] ? ' proof' : '')); return { status: 200, json: async () => ({}) } as any; };
  const t = T.localClaimTransports({ origin: ORIGIN, fetchImpl, agentUrl: 'https://cleaker.me/', requestOperation: () => Promise.reject(new Error('no')) });
  await t.gatewayIdentity(); await t.verifyCode('123'); await t.challenge({ setupToken: 's', returnOrigin: ORIGIN, returnPath: '/' }); await t.claim({ setupToken: 's', proof: { state: 'x', v2: 'p' } }); await t.checkAuth('p'); await t.directory('/apps/netget/'.replace(/^/, ORIGIN));
  assert.deepEqual(seen, [
    'GET http://127.0.0.1/gateway-identity',
    'POST http://127.0.0.1/setup/verify-code {"code":"123"}',
    'POST http://127.0.0.1/setup/challenge {"setupToken":"s","returnOrigin":"http://127.0.0.1","returnPath":"/"}',
    'POST http://127.0.0.1/setup/claim {"setupToken":"s","proof":{"state":"x","v2":"p"}}',
    'GET http://127.0.0.1/connect/check-auth proof',
    'GET http://127.0.0.1/apps/netget/',
  ]);
}

console.log('gateway-local-root: ok');
