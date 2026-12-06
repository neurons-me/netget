// confined-openresty.test.ts -- the helper every disposable OpenResty goes through (tests/helpers/confinedOpenResty.ts)
// refuses a configuration that would write outside its prefix, and confines one that does not say where to log.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { confinedArgs } from './helpers/confinedOpenResty.ts';

const prefix = fs.mkdtempSync(path.join(os.tmpdir(), 'netget-confined-'));
const conf = path.join(prefix, 'nginx.conf');
const write = (text: string) => fs.writeFileSync(conf, text);
const refuses = (text: string, why: RegExp) => { write(text); assert.throws(() => confinedArgs(prefix, conf), why); };

try {
  write(`pid ${prefix}/logs/nginx.pid;\nevents {}\nhttp {\n  server { listen 127.0.0.1:1; }\n}\n`);
  const args = confinedArgs(prefix, conf, '-t');
  assert.deepEqual(args, ['-p', prefix, '-c', conf, '-e', path.join(prefix, 'logs', 'error.log'), '-t']);
  assert.match(fs.readFileSync(conf, 'utf8'), new RegExp(`access_log ${path.join(prefix, 'logs', 'access.log').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')};`));
  confinedArgs(prefix, conf);
  assert.equal(fs.readFileSync(conf, 'utf8').split('confined-by-test-helper').length - 1, 1, 'idempotent');

  refuses(`error_log /opt/homebrew/var/log/nginx/error.log;\nevents {}\nhttp {}\n`, /error_log .* outside/);
  refuses(`pid /opt/homebrew/var/run/openresty.pid;\nevents {}\nhttp {}\n`, /pid .* outside/);
  refuses(`events {}\nhttp { server { access_log /var/log/nginx/x.log; } }\n`, /access_log .* outside/);
  refuses(`events {}\nhttp { access_log syslog:server=127.0.0.1; }\n`, /not a file inside/);
  refuses(`events {}\nhttp { include /opt/homebrew/etc/openresty/conf.d/*.conf; }\n`, /includes .* outside/);
  fs.mkdirSync(path.join(prefix, 'conf.d'), { recursive: true });
  fs.writeFileSync(path.join(prefix, 'conf.d', 'a.conf'), 'server { error_log /tmp/elsewhere.log; }\n');
  refuses(`events {}\nhttp { include ${prefix}/conf.d/*.conf; }\n`, /a\.conf: error_log .* outside/);
  fs.writeFileSync(path.join(prefix, 'conf.d', 'a.conf'), 'server { error_log logs/app.log; access_log off; }\n');
  write(`events {}\nhttp { include mime.types; include ${prefix}/conf.d/*.conf; }\n`);
  confinedArgs(prefix, conf);
  console.log('confined-openresty: ok');
} finally {
  fs.rmSync(prefix, { recursive: true, force: true });
}
