import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { meDistUrl } from './_meDist.ts';
import { confinedArgs } from './helpers/confinedOpenResty.ts';

// Claiming a domain, end to end, on disposable pieces that are all real except the CA:
//   a real monad (this workspace's modules/monad source: the guards live there), a real OpenResty running the generated
//   main conf (landing, status, request endpoint, ACME webroot, SNI certificate selection), and the gateway's one sync
//   (syncDomainsFromTree = `netget domains-sync`). The CA is a small one in this test that does what HTTP-01 is: the
//   client puts a token in the webroot, the CA fetches http://<domain>/.well-known/acme-challenge/<token> FROM THE
//   GATEWAY with that Host and issues only if the answer is the token.
//   With Pebble installed (PEBBLE_BIN_DIR, default ~/.get/tools/pebble/v2.10.3/bin: pebble + pebble-challtestsrv) and
//   certbot on PATH, the CA is Pebble, Let's Encrypt's own test CA, and the client is netget's real provisionCert
//   (certbot --webroot, --server Pebble, its own directories, no sudo): the full real chain, only the CA is a test one.
//
//   1. nothing signed: an unsigned write and the internal token alone write nothing; the sync asks the CA for nothing;
//      the host gets the landing on :80 and no certificate on :443;
//   2. signed by the user, not approved: the declaration is in ana's node and the landing's request is recorded; the
//      status says "declared"; still nothing asked of the CA, nothing served;
//   3. approved by the root (with the hash the status showed): the sync asks the CA once, the CA's HTTP-01 check passes
//      through the gateway, the certificate is on disk, the map serves the host: https presents THAT certificate and
//      redirects to the declared target; http goes there too;
//   4. a second sync asks nothing (the certificate is there);
//   5. ana changes the declaration after the approval: no longer served, until approved again.
//
// Needs a this.me with projectPublic (modules/monad requires it): NODE_OPTIONS="--import <register.mjs>" npx tsx ...

const openrestyBin = ['/opt/homebrew/bin/openresty', '/usr/local/bin/openresty', '/usr/bin/openresty'].find((p) => fs.existsSync(p));
if (!openrestyBin) { console.log('domain-claim-acme-e2e: skipped (no openresty on this machine)'); process.exit(0); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-claim-acme-'));
const dataDir = path.join(tmp, 'data');
const liveDir = path.join(tmp, 'live');
process.env.NETGET_DATA_DIR = dataDir;
process.env.NETGET_LETSENCRYPT_LIVE_DIR = liveDir;
process.env.HOME = path.join(tmp, 'home');
delete process.env.MONAD_INTERNAL_TOKEN;
for (const d of ['runtime', 'html']) fs.mkdirSync(path.join(dataDir, d), { recursive: true });
fs.writeFileSync(path.join(dataDir, 'html', 'index.html'), '<!doctype html><title>panel</title>');

const ROOT = 'claim-e2e.test';
const ANA = `ana.${ROOT}`;
const HOST = 'elbuentono.example';
const TARGET = 'https://elbuentono.com.mx';
process.env.NETGET_MONAD_NAMESPACE = ROOT;
fs.writeFileSync(path.join(dataDir, 'xConfig.json'), JSON.stringify({ mainServerName: `gateway.${ROOT}` }));

// ── the monad ──
const here = path.dirname(fileURLToPath(import.meta.url));
const monadSrc = process.env.MONAD_SRC || path.resolve(here, '../../../monad/Typescript/src/index.ts');
const { createMonadApp } = await import(pathToFileURL(monadSrc).href);
const { resetKernelStateForTests } = await import(pathToFileURL(path.join(path.dirname(monadSrc), 'kernel/manager.ts')).href);
const { toStableJson } = await import(pathToFileURL(path.join(path.dirname(monadSrc), 'claim/replay.ts')).href);
const { deriveBranchProofSeed, importEd25519SigningKey, normalizeProofMessage, signEd25519Proof } = await import(meDistUrl());
const monadRoot = path.join(tmp, 'monad');
fs.mkdirSync(monadRoot, { recursive: true });
const app: any = await createMonadApp({
  cwd: monadRoot, seed: 'claim-acme-e2e-seed', namespace: ROOT,
  stateDir: path.join(monadRoot, 'me-state'), claimDir: path.join(monadRoot, 'claims'), selfConfigPath: path.join(monadRoot, 'self.json'),
});
const monad: http.Server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const origin = `http://127.0.0.1:${(monad.address() as any).port}`;
process.env.NETGET_MONAD_ORIGIN = origin;
const INSTALLATION = { 'x-monad-internal-token': String(process.env.MONAD_INTERNAL_TOKEN || '') };

// ── the gateway ──
const free = () => new Promise<number>((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => r(p)); }); });
const [p80, p443] = [await free(), await free()];
const defaultCert = path.join(tmp, 'default.pem');
const defaultKey = path.join(tmp, 'default.key');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', defaultKey, '-out', defaultCert, '-days', '1', '-subj', '/CN=default'], { stdio: 'ignore' });
const { buildNginxConfigContent } = await import('../src/modules/NetGetX/OpenResty/setNginxConfigFile.ts');
const { syncDomainsFromTree, generateDomainMap, getDomainMapPath } = await import('../src/runtime/domainMap.ts');
const { escapeDomainKey } = await import('../src/runtime/domainTree.ts');
const { getAcmeWebroot } = await import('../src/modules/NetGetX/Domains/SSL/Certbot/certbotProvision.ts');
await generateDomainMap({ readTree: async () => ({ served: [], notServed: [] }), readLegacy: async () => [], allowEmpty: true, readDeclared: async () => [], root: ROOT });
const prefix = path.join(tmp, 'or');
for (const d of ['conf', 'logs']) fs.mkdirSync(path.join(prefix, d), { recursive: true });
const mime = ['/opt/homebrew/etc/openresty/mime.types', '/usr/local/etc/openresty/mime.types', '/usr/local/openresty/nginx/conf/mime.types', '/etc/openresty/mime.types'].find((p) => fs.existsSync(p));
if (mime) fs.copyFileSync(mime, path.join(prefix, 'conf', 'mime.types')); else fs.writeFileSync(path.join(prefix, 'conf', 'mime.types'), 'types { text/html html; }\n');
const conf = buildNginxConfigContent()
  .replace(/^user .*;$/m, '')
  .replace(/^\s*include\s+\/[^;]*conf\.d[^;]*;$/m, '')
  .replace(/^\s*error_log\s+\/[^;]+;$/gm, '')
  .replace(/^\s*access_log\s+\/[^;]+;$/gm, '')
  .replace(/listen 80 default_server;/, `listen 127.0.0.1:${p80} default_server;`)
  .replace(/listen 443 ssl default_server;/, `listen 127.0.0.1:${p443} ssl default_server;`)
  .replace(/^\s*listen \[::\]:(80|443)[^;]*;$/gm, '')
  .replace(/ssl_certificate\s+\/[^;]+;/, `ssl_certificate     ${defaultCert};`)
  .replace(/ssl_certificate_key\s+\/[^;]+;/, `ssl_certificate_key ${defaultKey};`);
const confPath = path.join(prefix, 'conf', 'nginx.conf');
fs.writeFileSync(confPath, `pid ${path.join(prefix, 'logs', 'nginx.pid')};\nerror_log ${path.join(prefix, 'logs', 'error.log')} info;\n${conf}`);
execFileSync(openrestyBin, ['-t', ...confinedArgs(prefix, confPath)], { stdio: 'pipe' });
const nginx = spawn(openrestyBin, [...confinedArgs(prefix, confPath), '-g', 'daemon off;'], { stdio: 'ignore', env: { ...process.env, NETGET_DATA_DIR: dataDir } });
const listening = (port: number) => new Promise<boolean>((r) => { const c = net.connect(port, '127.0.0.1', () => { c.destroy(); r(true); }); c.on('error', () => r(false)); });
for (let i = 0; i < 60 && !((await listening(p80)) && (await listening(p443))); i += 1) await new Promise((r) => setTimeout(r, 100));

type Res = { status: number; location: string; text: string };
function req(scheme: 'http' | 'https', host: string, p: string, body?: string): Promise<Res> {
  return new Promise((resolve, reject) => {
    const lib = scheme === 'http' ? http : https;
    const r = lib.request({
      host: '127.0.0.1', port: scheme === 'http' ? p80 : p443, path: p, method: body === undefined ? 'GET' : 'POST',
      headers: { Host: host, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(scheme === 'https' ? { servername: host, rejectUnauthorized: false } : {}),
    } as any, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, location: String(res.headers.location ?? ''), text: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.end(body);
  });
}
/** The certificate the gateway presents for `host` (SNI), as a sha256 fingerprint; null when the handshake fails. */
function presented(host: string): Promise<string | null> {
  return new Promise((resolve) => {
    const s = tls.connect({ host: '127.0.0.1', port: p443, servername: host, rejectUnauthorized: false }, () => {
      const c = s.getPeerCertificate();
      s.end();
      resolve(c && c.fingerprint256 ? c.fingerprint256 : null);
    });
    s.on('error', () => resolve(null));
  });
}
const fingerprintOf = (pemPath: string) => new crypto.X509Certificate(fs.readFileSync(pemPath)).fingerprint256;
async function waitFor(check: () => Promise<boolean>, what: string) {
  for (let i = 0; i < 40; i += 1) { if (await check()) return; await new Promise((r) => setTimeout(r, 100)); }
  assert.fail(`timed out waiting for: ${what}`);
}

// ── Pebble, when it is installed ──
const pebbleDir = process.env.PEBBLE_BIN_DIR || path.join(os.userInfo().homedir, '.get', 'tools', 'pebble', 'v2.10.3', 'bin');
const certbotOnPath = (() => { try { execFileSync('which', ['certbot'], { stdio: 'pipe' }); return true; } catch { return false; } })();
const usePebble = process.env.NETGET_TEST_CA !== 'inline' && certbotOnPath && fs.existsSync(path.join(pebbleDir, 'pebble')) && fs.existsSync(path.join(pebbleDir, 'pebble-challtestsrv'));
const helpers: import('node:child_process').ChildProcess[] = [];
let realProvision: ((d: string) => Promise<{ ok: boolean; message: string }>) | null = null;
if (usePebble) {
  const [acmePort, mgmtPort, dnsPort, challMgmt] = [await free(), await free(), await free(), await free()];
  const pebbleCert = path.join(tmp, 'pebble.pem');
  const pebbleKey = path.join(tmp, 'pebble.key');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', pebbleKey, '-out', pebbleCert, '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  const pebbleConf = path.join(tmp, 'pebble.json');
  fs.writeFileSync(pebbleConf, JSON.stringify({ pebble: {
    listenAddress: `127.0.0.1:${acmePort}`, managementListenAddress: `127.0.0.1:${mgmtPort}`,
    certificate: pebbleCert, privateKey: pebbleKey, httpPort: p80, tlsPort: p443,
    ocspResponderURL: '', externalAccountBindingRequired: false,
  } }));
  // every name resolves to this machine (the gateway on p80 answers the HTTP-01 challenge)
  helpers.push(spawn(path.join(pebbleDir, 'pebble-challtestsrv'), ['-defaultIPv4', '127.0.0.1', '-defaultIPv6', '', '-dnsserver', `127.0.0.1:${dnsPort}`,
    '-http01', '', '-https01', '', '-tlsalpn01', '', '-doh', '', '-management', `127.0.0.1:${challMgmt}`], { stdio: 'ignore' }));
  for (let i = 0; i < 60 && !(await listening(challMgmt)); i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.ok(await listening(challMgmt), 'pebble-challtestsrv is up');
  helpers.push(spawn(path.join(pebbleDir, 'pebble'), ['-config', pebbleConf, '-dnsserver', `127.0.0.1:${dnsPort}`],
    { stdio: 'ignore', env: { ...process.env, PEBBLE_VA_NOSLEEP: '1', PEBBLE_WFE_NONCEREJECT: '0', PEBBLE_AUTHZREUSE: '0' } }));
  for (let i = 0; i < 60 && !(await listening(acmePort)); i += 1) await new Promise((r) => setTimeout(r, 100));
  assert.ok(await listening(acmePort), 'Pebble is up');
  process.env.NETGET_ACME_SERVER = `https://127.0.0.1:${acmePort}/dir`;
  process.env.NETGET_CERTBOT_DIR = path.join(tmp, 'certbot');
  process.env.NETGET_CERTBOT_SUDO = '0';
  process.env.REQUESTS_CA_BUNDLE = pebbleCert;          // certbot trusts Pebble's own endpoint
  delete process.env.NETGET_LETSENCRYPT_LIVE_DIR;       // the live dir is certbot's: <NETGET_CERTBOT_DIR>/config/live
  const { provisionCert } = await import('../src/modules/NetGetX/Domains/SSL/Certbot/certbotProvision.ts');
  realProvision = (d) => provisionCert(d, 'gateway@example.org', { store: false });
}
const certLive = usePebble ? path.join(tmp, 'certbot', 'config', 'live') : liveDir;

// ── the test CA: HTTP-01, through the gateway ──
const asked: string[] = [];
async function testCaProvision(domain: string) {
  asked.push(domain);
  const token = crypto.randomBytes(16).toString('base64url');
  const keyAuth = `${token}.test-account-thumbprint`;
  const challengeDir = path.join(getAcmeWebroot(), '.well-known', 'acme-challenge');
  fs.mkdirSync(challengeDir, { recursive: true });
  fs.writeFileSync(path.join(challengeDir, token), keyAuth);           // what certbot --webroot does
  try {
    const answer = await req('http', domain, `/.well-known/acme-challenge/${token}`);   // what the CA does
    if (answer.status !== 200 || answer.text.trim() !== keyAuth) return { ok: false, message: `HTTP-01 failed: ${answer.status}` };
    const live = path.join(liveDir, domain);
    fs.mkdirSync(live, { recursive: true });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(live, 'privkey.pem'), '-out', path.join(live, 'fullchain.pem'), '-days', '1', '-subj', `/CN=${domain}`], { stdio: 'ignore' });
    return { ok: true, message: 'issued' };
  } finally {
    fs.rmSync(path.join(challengeDir, token), { force: true });
  }
}
const provision = async (d: string) => { if (!realProvision) return testCaProvision(d); asked.push(d); return realProvision(d); };
const sync = () => syncDomainsFromTree({ provision, readLegacy: async () => [] });

// ── identities and signed writes ──
type Identity = { namespace: string; identityHash: string; sign: (m: string) => Promise<string> };
async function post(p: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${origin}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: res.status, json: await res.json().catch(() => null) as any };
}
async function claim(namespace: string, identityHash: string, secret: string, headers: Record<string, string> = {}): Promise<Identity> {
  const { privateKey, publicKey } = await importEd25519SigningKey(await deriveBranchProofSeed(secret, namespace));
  const publicKeyRaw = Buffer.from(await crypto.subtle.exportKey('raw', publicKey)).toString('base64url');
  const timestamp = Date.now();
  const message = normalizeProofMessage({ identityHash, expression: identityHash, namespace, rootNamespace: ROOT, challenge: null, timestamp });
  const res = await post('/', { operation: 'claim', namespace, secret, identityHash, proof: { message, signature: await signEd25519Proof(privateKey, message), publicKey: publicKeyRaw, timestamp } }, headers);
  assert.equal(res.status, 201, `claim ${namespace}: ${JSON.stringify(res.json)}`);
  return { namespace, identityHash, sign: (m: string) => signEd25519Proof(privateKey, m) };
}
async function write(namespace: string, signer: Identity | null, p: string, value: unknown, headers: Record<string, string> = {}) {
  const head = (await (await fetch(`${origin}/api/v1/write-head?namespace=${encodeURIComponent(namespace)}`)).json()).expectedHeadHash;
  const fields = { path: p, value, namespace, expectedHeadHash: head };
  const body = signer ? { ...fields, signedPayload: toStableJson(fields), signature: await signer.sign(toStableJson(fields)) } : fields;
  return post('/', body, { 'x-forwarded-host': namespace, ...headers });
}
const statusOf = async () => JSON.parse((await req('http', HOST, '/.well-known/netget/domain')).text);
const DECL = `netget.domains.${escapeDomainKey(HOST)}`;
const APPROVAL = `netget.hosting.${escapeDomainKey(HOST)}`;

try {
  assert.ok(await listening(p80) && await listening(p443), 'the disposable OpenResty is up on both ports');
  const ana = await claim(ANA, 'ana-identity', 'ana-secret');
  const root = await claim(ROOT, 'root-identity', 'root-secret', INSTALLATION);

  // 1. nothing signed
  assert.equal((await write(ANA, null, DECL, { type: 'redirect', target: TARGET })).status, 403, 'unsigned');
  assert.equal((await write(ANA, null, DECL, { type: 'redirect', target: TARGET }, INSTALLATION)).status, 403, 'the internal token alone');
  let run = await sync();
  assert.deepEqual(asked, [], '1: the CA was asked nothing');
  assert.ok(!run.tree.served.some((d) => d.domain === HOST));
  await waitFor(async () => /reaches this gateway/.test((await req('http', HOST, '/')).text), '1: the landing on :80');
  assert.equal(await presented(HOST), null, '1: no certificate on :443');
  assert.equal((await statusOf()).domain, null, '1: nothing known about it');

  // 2. signed by the user, not approved
  assert.equal((await write(ANA, ana, DECL, { type: 'redirect', target: TARGET })).status, 200, 'ana declares it in her node');
  assert.equal((await req('http', HOST, '/.well-known/netget/domain/request', JSON.stringify({ owner: ANA }))).status, 200, 'the landing records the request');
  run = await sync();
  assert.deepEqual(asked, [], '2: still nothing asked of the CA');
  const declared = (await statusOf()).domain;
  assert.equal(declared.state, 'declared', '2: the status says declared');
  assert.equal(declared.owner, ANA);
  assert.equal(await presented(HOST), null, '2: still no certificate');
  assert.match((await req('http', HOST, '/')).text, /reaches this gateway/, '2: still the landing');

  // 3. approved by the root, with the hash the status showed
  assert.equal((await write(ROOT, ana, APPROVAL, { owner: ANA, configHash: declared.configHash })).status, 403, 'ana cannot approve at the root');
  assert.equal((await write(ROOT, root, APPROVAL, { owner: ANA, configHash: declared.configHash })).status, 200, 'the root approves');
  run = await sync();
  assert.deepEqual(asked, [HOST], '3: the CA was asked once, for this host');
  assert.deepEqual((run.acme as any).issued, [HOST], '3: HTTP-01 through the gateway passed, certificate issued');
  const issued = fingerprintOf(path.join(certLive, HOST, 'fullchain.pem'));
  if (usePebble) assert.match(new crypto.X509Certificate(fs.readFileSync(path.join(certLive, HOST, 'fullchain.pem'))).issuer, /Pebble/i, '3: issued by Pebble');
  await waitFor(async () => (await presented(HOST)) === issued, '3: :443 presents the issued certificate');
  assert.notEqual(issued, fingerprintOf(defaultCert));
  const viaHttps = await req('https', HOST, '/menu/hoy?x=1');
  assert.equal(viaHttps.status, 302, '3: served');
  assert.equal(viaHttps.location, `${TARGET}/menu/hoy?x=1`, '3: to the declared target');
  assert.equal((await req('http', HOST, '/a')).location, `${TARGET}/a`, '3: http too');
  assert.equal((await statusOf()).domain.state, 'served');
  assert.equal((await statusOf()).domain.cert, true);

  // 4. nothing more to ask
  await sync();
  assert.deepEqual(asked, [HOST], '4: a second sync asks nothing');

  // 5. changed after the approval
  assert.equal((await write(ANA, ana, DECL, { type: 'redirect', target: 'https://elsewhere.example' })).status, 200);
  run = await sync();
  assert.ok(run.tree.notServed.some((n) => n.domain === HOST && n.reason === 'CONFIG_CHANGED'), '5: CONFIG_CHANGED');
  await waitFor(async () => !JSON.parse(fs.readFileSync(getDomainMapPath(), 'utf8')).domains[HOST] && (await presented(HOST)) === null, '5: no longer served, no certificate presented');
  const changed = (await statusOf()).domain;
  assert.equal(changed.state, 'declared', '5: shown again as a declaration to approve');
  assert.equal(changed.reason, 'CONFIG_CHANGED', '5: with why it stopped');
  assert.notEqual(changed.configHash, declared.configHash, '5: the new declaration, with its own hash');
  assert.deepEqual(asked, [HOST], '5: and nothing asked of the CA');

  console.log(`domain-claim-acme-e2e ok (CA: ${usePebble ? 'Pebble, client: netget provisionCert/certbot' : 'inline HTTP-01 test CA'})`);
} finally {
  nginx.kill('SIGTERM');
  for (const h of helpers) h.kill('SIGTERM');
  await new Promise((r) => monad.close(r));
  resetKernelStateForTests();
  await new Promise((r) => setTimeout(r, 200));
  if (process.env.KEEP_TMP) console.log('kept', tmp); else fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(0);
