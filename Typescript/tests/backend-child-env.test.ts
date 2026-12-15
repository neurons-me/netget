// The detached backend never inherits the test-only switches that stop netget's own monad from registering.
import assert from 'node:assert/strict';
import { backendChildEnv, TEST_ONLY_MONAD_ENV } from '../src/htmls/Netget-REACT/backend/backendProcess.ts';

const parent = { PATH: '/usr/bin', HOME: '/home/x', MONAD_NETGET_DISABLED: '1', MONAD_NETGET: '0', NODE_ENV: 'test', PORT: '9' };
const dev = backendChildEnv(parent, { port: 3000 });
for (const name of TEST_ONLY_MONAD_ENV) assert.equal(name in dev, false, name + ' is stripped');
assert.equal(dev.PATH, '/usr/bin');
assert.equal(dev.HOME, '/home/x');
assert.equal(dev.NODE_ENV, 'development');
assert.equal(dev.PORT, '3000');
assert.equal(dev.USE_HTTPS, 'false');
assert.equal(parent.MONAD_NETGET_DISABLED, '1', 'the parent env is not mutated');

const prod = backendChildEnv({}, { port: 3001, production: true });
assert.equal(prod.NODE_ENV, 'production');
assert.equal(prod.USE_HTTPS, 'true');
assert.equal(prod.PORT, '3001');

console.log('backend-child-env: ok');
