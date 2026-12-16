// Test-only resolve hook: when NETGET_TEST_MONAD_AI names a monad.ai build entry (e.g. a monad repo built with
// tsc --outDir <dir>, entry <dir>/dist/src/index.js), every 'monad.ai' import -- here and in the child processes that
// inherit NODE_OPTIONS -- resolves to it instead of node_modules/monad.ai. Lets netget's disposable-monad tests run
// against unpublished monad code without touching node_modules. Without the variable it does nothing.
//   NETGET_TEST_MONAD_AI=/abs/path/dist/src/index.js NODE_OPTIONS="--import ./tests/_monadUnderTest.mjs" tsx tests/<file>
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';

const entry = process.env.NETGET_TEST_MONAD_AI;
if (entry) {
  const target = pathToFileURL(entry).href;
  register('data:text/javascript,' + encodeURIComponent(
    'export async function resolve(specifier, context, next) {' +
    "  if (specifier === 'monad.ai') return next(" + JSON.stringify(target) + ', context);' +
    '  return next(specifier, context);' +
    '}'));
}
