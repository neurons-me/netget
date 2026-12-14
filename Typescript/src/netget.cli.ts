#!/usr/bin/env node
import { program } from 'commander';
import { readFileSync, realpathSync } from 'fs';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import chalk from 'chalk';
import { fileURLToPath } from 'url';

const homeDir = process.env.HOME || process.env.USERPROFILE || os.homedir();
const defaultDeployConfigPath = path.join(homeDir, '.this', 'me', 'deploy.config.json');
const cliSourcePath = fileURLToPath(import.meta.url);
const packageRoot = path.resolve(path.dirname(cliSourcePath), '..');
const packageJsonPath = path.join(packageRoot, 'package.json');
const netgetSourcePath = resolveRealPath(packageRoot);
const netgetVersion = readPackageVersion();

// Debugging hook: set NETGET_DEBUG=1 to print argv and early state
const DEBUG = !!process.env.NETGET_DEBUG;
if (DEBUG) {
  // eslint-disable-next-line no-console
  console.log('NETGET_DEBUG: process.argv=', process.argv);
}

function resolveRealPath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return targetPath;
  }
}

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function isPromptExitError(err: any): boolean {
  return err?.name === 'ExitPromptError' || String(err?.message || '').includes('force closed the prompt');
}

async function loadDeployConfig(configPath?: string) {
  const cfgPath = configPath || defaultDeployConfigPath;
  try {
    const content = await fs.readFile(cfgPath, 'utf8');
    return JSON.parse(content);
  } catch (err: any) {
    console.error(chalk.red(`Failed to load deploy config at ${cfgPath}: ${err.message}`));
    return null;
  }
}

async function loadCredentials(credsPath?: string) {
  const p = credsPath || path.join(homeDir, '.this/me/pplalo', 'credentials.json');
  try {
    const content = await fs.readFile(p, 'utf8');
    return JSON.parse(content);
  } catch (err: any) {
    console.error(chalk.red(`Failed to load credentials from ${p}: ${err.message}`));
    return null;
  }
}

function validateCredentials(creds: any, username: string, password: string): boolean {
  if (!creds) return false;
  // Support different shapes: { username, password } OR { users: [{username,password}, ...] } OR { [username]: password }
  if (creds.username && creds.password) {
    return creds.username === username && creds.password === password;
  }
  if (Array.isArray(creds.users)) {
    return creds.users.some((u: any) => u.username === username && u.password === password);
  }
  if (typeof creds === 'object') {
    // map form
    if (creds[username] && typeof creds[username] === 'string') {
      return creds[username] === password;
    }
  }
  return false;
}

// Ensure the CLI prints the expected executable name in help/usage
program.name('netget');
program.usage('[options] [command]');
program.version(netgetVersion);

program
  .description('NetGet Command Line Interface') 
  .action(async () => {
    console.log(`
▗▖  ▗▖▗▄▄▄▖▗▄▄▄▖▗▄▄▖▗▄▄▄▖▗▄▄▄▖
▐▛▚▖▐▌▐▌     █ ▐▌   ▐▌     █  
▐▌ ▝▜▌▐▛▀▀▘  █ ▐▌▝▜▌▐▛▀▀▘  █  
▐▌  ▐▌▐▙▄▄▖  █ ▝▚▄▞▘▐▙▄▄▖  █  
`);
    console.log(chalk.gray(`netget v${netgetVersion}`));
    console.log(chalk.gray(`src: ${netgetSourcePath}\n`));
    // await i_DefaultNetGetX();
    try {
      const { mainMenu } = await import('./utils/netgetServerOrLocal.cli.ts');
      await mainMenu();
    } catch (err: any) {
      if (isPromptExitError(err)) {
        console.log(chalk.gray('\nPrompt closed. Bye.'));
        process.exit(0);
      }
      console.error(chalk.red(`NetGet failed: ${err.message}`));
      if (DEBUG && err.stack) console.error(chalk.gray(err.stack));
      process.exit(1);
    }
  });

// Non-interactive deploy command
program
  .command('deploy <username> <secret>')
  .description('Non-interactive deploy. Example: npx netget deploy user pass --server https://remote --targets "[\"/path/to/project\"]" --config /path/to/deploy.config.json --creds /path/to/credentials.json')
  .option('--server <url>', 'Override remote server URL')
  .option('--targets <json>', 'JSON array string or comma-separated origin paths (ex: "[\"/opt/project/dist\"]" or "/opt/project/dist")')
  .option('--domain <domain>', 'Explicit domain name for the target (overrides parsing)')
  .option('--config <path>', 'Path to deploy.config.json')
  .option('--creds <path>', 'Path to credentials.json')
  .option('--include-projects', 'When using config-driven sync, include project files', false)
  .action(async (username: string, password: string, opts: any) => {
    try {
      const creds = await loadCredentials(opts.creds);
      if (!creds) {
        console.error(chalk.red('Credentials could not be loaded. Aborting.'));
        process.exit(1);
      }

      if (!validateCredentials(creds, username, password)) {
        console.error(chalk.red('Invalid username or password. Aborting.'));
        process.exit(1);
      }

      // Load deploy configuration only if explicitly provided; prefer --server when present
      let config: any = null;
      if (opts.config) {
        config = await loadDeployConfig(opts.config);
        if (!config) {
          console.error(chalk.red('Failed to load provided deploy config. Aborting.'));
          process.exit(1);
        }
      }

      if (!config && !opts.server) {
        console.error(chalk.red('No deploy config provided and no --server override supplied. Aborting.'));
        process.exit(1);
      }

      const effectiveConfig = {
        localDbPath: config?.localDbPath || `${homeDir}/domains.db`,
        remoteServer: opts.server || config?.remoteServer,
        remoteApiKey: config?.remoteApiKey,
        projectsBasePath: config?.projectsBasePath || '/var/www'
      };

      if (!effectiveConfig.remoteServer) {
        console.error(chalk.red('Remote server URL is not configured. Provide --server or set remoteServer in deploy config.'));
        process.exit(1);
      }

      const { NetGetSync } = await import('./modules/NetGet-Deploy/lib/netgetSync.ts');
      const sync = new NetGetSync(effectiveConfig);

      // If targets option provided, treat as explicit origin paths to package and deploy
      if (opts.targets) {
        let targets: string[] = [];
        try {
          // Try parse as JSON
          const parsed = JSON.parse(opts.targets);
          if (Array.isArray(parsed)) targets = parsed;
        } catch {
          // Not JSON, split comma separated
          targets = opts.targets.split(',').map((s: string) => s.trim()).filter(Boolean);
        }

        if (targets.length === 0) {
          console.error(chalk.red('No valid targets parsed from --targets. Expecting JSON array or comma-separated paths.'));
          process.exit(1);
        }

        for (const origin of targets) {
          // Determine domain
          let domain = opts.domain;
          if (!domain) {
            // If origin looks like host/path (contains a dot before a slash), parse host as domain
            const m = origin.match(/^([^\/]+)\//);
            if (m && m[1] && m[1].includes('.')) {
              domain = m[1];
            }
          }

          if (!domain) {
            console.error(chalk.red(`Could not determine domain for origin '${origin}'. Provide --domain.`));
            continue;
          }

          // If origin contains a host prefix, strip it to obtain local path (/path/to/project)
          let localPath = origin;
          const slashIdx = origin.indexOf('/');
          if (slashIdx > 0 && origin.slice(0, slashIdx).includes('.')) {
            localPath = origin.slice(slashIdx);
          }

          // Package the project and deploy
          try {
            console.log(chalk.blue(`Packaging project at '${localPath}' for domain '${domain}'...`));
            const zipPath = await sync.packageProject(localPath, domain);
            console.log(chalk.blue(`Uploading ${zipPath} to ${effectiveConfig.remoteServer}...`));
            await sync.deployProject(domain, zipPath);
            // Cleanup zip
            try { await fs.unlink(zipPath); } catch {}
              console.log(chalk.green(`Deployed '${domain}' from '${localPath}' successfully.`));

              // Sync domain configuration to remote so remote knows about this domain/project
              try {
                const domainPayload = [{
                  domain: domain,
                  subdomain: '',
                  email: '',
                  sslMode: 'none',
                  sslCertificate: '',
                  sslCertificateKey: '',
                  target: localPath,
                  type: 'project',
                  projectPath: localPath,
                  owner: username
                }];

                console.log(chalk.blue(`Syncing domain configuration for '${domain}'...`));
                const syncResp = await sync.syncDomainConfig(domainPayload as any);
                console.log(chalk.green(`Domain '${domain}' synced: ${syncResp?.message || 'ok'}`));
              } catch (err: any) {
                console.error(chalk.red(`Failed to sync domain '${domain}': ${err.message}`));
              }
          } catch (err: any) {
            console.error(chalk.red(`Failed to deploy '${domain}' from '${localPath}': ${err.message}`));
          }
        }

        process.exit(0);
      }

      // If no explicit targets, run the config-driven sync
      if (opts.includeProjects) {
        console.log(chalk.blue('Running config-driven sync (including projects)...'));
        const result = await sync.sync({ includeProjects: true });
        if (result.success) {
          console.log(chalk.green('Sync completed successfully.'));
          process.exit(0);
        } else {
          console.error(chalk.red(`Sync failed: ${result.error || result.message}`));
          process.exit(1);
        }
      }

      console.log(chalk.yellow('No --targets provided and --include-projects not set. Nothing to do. Use --targets or --include-projects.'));
      process.exit(1);
    } catch (error: any) {
      console.error(chalk.red(`Deploy command failed: ${error.message}`));
      process.exit(1);
    }
  });

program
  .command('reload')
  .alias('restart')
  .description('Reload (or start) the OpenResty/NetGet gateway — equivalent to nginx -s reload without needing nginx in PATH')
  .option('--json', 'Print a single JSON line instead of colored text (for scripted/HTTP callers)')
  .action(async (opts: { json?: boolean }) => {
    try {
      const { startOpenRestyOnce } = await import('./modules/NetGetX/OpenResty/openRestyService.ts');
      const ok = await startOpenRestyOnce(true);
      if (opts.json) {
        console.log(JSON.stringify({ ok, message: ok ? 'NetGet gateway reloaded.' : 'Reload failed. Check OpenResty logs.' }));
        process.exit(ok ? 0 : 1);
      }
      if (ok) {
        console.log(chalk.green('NetGet gateway reloaded.'));
      } else {
        console.error(chalk.red('Reload failed. Check OpenResty logs.'));
        process.exit(1);
      }
    } catch (err: any) {
      const message = err instanceof Error ? err.message : String(err);
      if (opts.json) {
        console.log(JSON.stringify({ ok: false, message }));
        process.exit(1);
      }
      console.error(chalk.red(`Reload failed: ${message}`));
      process.exit(1);
    }
  });

// Read-only status — no sudo required (port checks + launchctl/systemctl
// `is-active`/`print`, both read-only). Safe to call from an unattended HTTP
// caller, unlike stop/start/reload which shell out through sudo below.
program
  .command('status')
  .description('Report OpenResty/NetGet gateway status as one JSON line: { platform, bin, mode, serviceActive, httpListening, httpsListening, detail }')
  .action(async () => {
    try {
      const { getOpenRestyServiceStatus } = await import('./modules/NetGetX/OpenResty/openRestyService.ts');
      const status = await getOpenRestyServiceStatus();
      console.log(JSON.stringify({ ok: true, ...status }));
      process.exit(0);
    } catch (err: any) {
      console.log(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      process.exit(1);
    }
  });

// Stops the gateway and removes the launchd/systemd service, same as the
// interactive "NetGet OFF" option in openRestyInstallationOptions.cli.ts.
// Shells out through sudo (stopOpenRestyGateway -> runSudoShell) — requires
// either an interactive terminal or a passwordless sudo rule for this
// command when called from a non-interactive caller (e.g. the HTTP endpoint).
program
  .command('stop')
  .description('Stop the OpenResty/NetGet gateway and remove its service. Prints one JSON line: { ok, message }.')
  .action(async () => {
    try {
      const { stopOpenRestyGateway } = await import('./modules/NetGetX/OpenResty/openRestyService.ts');
      const ok = await stopOpenRestyGateway();
      console.log(JSON.stringify({ ok, message: ok ? 'NetGet gateway stopped.' : 'Stop failed. Check OpenResty logs.' }));
      process.exit(ok ? 0 : 1);
    } catch (err: any) {
      console.log(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      process.exit(1);
    }
  });

// Lifecycle for the GUI package's Vite dev server ("dev" main-server-frontend
// mode proxies the local panel to this). Read-only, safe to poll.
program
  .command('dev-server-status')
  .description('Report the local GUI dev server status as one JSON line: { ok, running, pid, url, message }.')
  .action(async () => {
    try {
      const { getDevServerStatus } = await import('./modules/NetGetX/OpenResty/devServer.ts');
      console.log(JSON.stringify(await getDevServerStatus()));
      process.exit(0);
    } catch (err: any) {
      console.log(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      process.exit(1);
    }
  });

program
  .command('dev-server-start')
  .description('Start the local GUI dev server (npm run dev) if not already running. Prints one JSON line: { ok, running, pid, url, message }.')
  .action(async () => {
    try {
      const { startDevServer } = await import('./modules/NetGetX/OpenResty/devServer.ts');
      const result = await startDevServer();
      console.log(JSON.stringify(result));
      process.exit(result.ok ? 0 : 1);
    } catch (err: any) {
      console.log(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      process.exit(1);
    }
  });

program
  .command('dev-server-stop')
  .description('Stop the local GUI dev server. Prints one JSON line: { ok, message }.')
  .action(async () => {
    try {
      const { stopDevServer } = await import('./modules/NetGetX/OpenResty/devServer.ts');
      const result = await stopDevServer();
      console.log(JSON.stringify(result));
      process.exit(result.ok ? 0 : 1);
    } catch (err: any) {
      console.log(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      process.exit(1);
    }
  });

// Lifecycle for local.netget's own Express backend (proxy.js) — replaces
// PM2 (ecosystem.config.cjs) with the same PID-file pattern already used for
// the GUI dev server above. Read-only status is safe to poll.
program
  .command('backend-status')
  .description('Report the local.netget backend status as one JSON line: { ok, running, pid, port, url, message }.')
  .action(async () => {
    try {
      const { getBackendStatus } = await import('./htmls/Netget-REACT/backend/backendProcess.ts');
      console.log(JSON.stringify(await getBackendStatus()));
      process.exit(0);
    } catch (err: any) {
      console.log(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      process.exit(1);
    }
  });

program
  .command('backend-start')
  .description('Start the local.netget backend (proxy.js) if not already running. Pass --production for production env. Prints one JSON line.')
  .option('--production', 'Start with NODE_ENV=production, USE_HTTPS=true')
  .action(async (opts: { production?: boolean }) => {
    try {
      const { startBackend } = await import('./htmls/Netget-REACT/backend/backendProcess.ts');
      const result = await startBackend({ production: Boolean(opts.production) });
      console.log(JSON.stringify(result));
      process.exit(result.ok ? 0 : 1);
    } catch (err: any) {
      console.log(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      process.exit(1);
    }
  });

program
  .command('backend-stop')
  .description('Stop the local.netget backend. Prints one JSON line: { ok, message }.')
  .action(async () => {
    try {
      const { stopBackend } = await import('./htmls/Netget-REACT/backend/backendProcess.ts');
      const result = await stopBackend();
      console.log(JSON.stringify(result));
      process.exit(result.ok ? 0 : 1);
    } catch (err: any) {
      console.log(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      process.exit(1);
    }
  });

// Non-interactive cert provisioning — the piece the interactive Domains menu
// (domainsOptions.ts addNewDomain) previously had exclusively. Exists so the
// /provision-cert HTTP endpoint (lua/handlers/domains.lua) can trigger real
// Let's Encrypt issuance without SSH, by shelling out to this subcommand.
// Output is a single JSON line so callers (Lua, scripts) can parse it directly.
program
  .command('provision-cert <domain>')
  .description('Provision (or renew) a Let\'s Encrypt cert for a registered public domain via certbot webroot. Prints one JSON line: { ok, message, certPath?, keyPath? }.')
  .requiredOption('--email <email>', 'Contact email for the Let\'s Encrypt account')
  .action(async (domain: string, opts: { email: string }) => {
    try {
      const { provisionCert } = await import('./modules/NetGetX/Domains/SSL/Certbot/certbotProvision.ts');
      const result = await provisionCert(domain, opts.email);
      console.log(JSON.stringify(result));
      process.exit(result.ok ? 0 : 1);
    } catch (err: any) {
      console.log(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      process.exit(1);
    }
  });

// The domains of the tree (runtime/domainTree.ts): certificates for the ones that have none, then the routing table.
// The only thing that makes this ask Let's Encrypt for a name is that name being served by the tree, which takes the
// root owner's signature (and, for a node's domain, the node owner's declaration too). One JSON line out.
program
  .command('domains-sync')
  .description('Read the served domains from the namespace tree, provision a certificate (HTTP-01) for each one that has none (with backoff after a failure), and regenerate domain-map.json. Prints one JSON line.')
  .option('--email <email>', 'Contact email for the Let\'s Encrypt account (or NETGET_ACME_EMAIL)')
  .option('--no-acme', 'Only regenerate the routing table')
  .action(async (opts: { email?: string; acme?: boolean }) => {
    try {
      const { syncDomainsFromTree } = await import('./runtime/domainMap.js');
      const { provisionCert, certExists } = await import('./modules/NetGetX/Domains/SSL/Certbot/certbotProvision.ts');
      const email = String(opts.email || process.env.NETGET_ACME_EMAIL || '').trim();
      const useAcme = opts.acme !== false && !!email;
      // certExists: the certificate is there AND valid for at least another day (an expiring one is asked for again).
      const { tree, acme: acmeRun } = await syncDomainsFromTree(useAcme ? { provision: (domain) => provisionCert(domain, email, { store: false }), hasCert: certExists } : {});
      const acme = opts.acme === false ? 'skipped' : !email ? 'no email (--email or NETGET_ACME_EMAIL)' : acmeRun;
      console.log(JSON.stringify({ ok: true, served: tree.served.map((d) => ({ domain: d.domain, source: d.source, owner: d.owner, type: d.type })), notServed: tree.notServed, acme }));
      process.exit(0);
    } catch (err: any) {
      console.log(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      process.exit(1);
    }
  });

program
  .command('sync-certs')
  .description('Re-link every registered domain\'s cert/key paths from /etc/letsencrypt/live, fix gateway-worker read ACLs, and hot-reload nginx if anything changed. Called by the certbot renewal deploy hook (certbotProvision.ts) after every successful renewal — must exist as a real command, since the hook shells out to it non-interactively.')
  .action(async () => {
    try {
      const { syncCertsFromLetsEncrypt } = await import('./modules/NetGetX/Domains/SSL/Certbot/certbotProvision.ts');
      await syncCertsFromLetsEncrypt();
      process.exit(0);
    } catch (err: any) {
      console.error(chalk.red(`sync-certs failed: ${err instanceof Error ? err.message : String(err)}`));
      process.exit(1);
    }
  });

async function domainsMigrateAction(opts: { fromSqlite?: string; apply?: boolean; user?: string }) {
  try {
    const { runDomainsMigrate, describeMigrationPlan } = await import('./runtime/domainsMigrate.js');
    const { getNetgetMonadOrigin, getGatewayRootNamespace } = await import('./kernel/netgetMonadProcess.js');
    const { readFromMonad } = await import('./kernel/monadHttpClient.js');
    const origin = await getNetgetMonadOrigin();
    const root = getGatewayRootNamespace();
    const readLegacy = opts.fromSqlite
      ? async () => (await import('./modules/NetGetX/Domains/migrateLegacyDomains.js')).readSqliteLegacyRows(opts.fromSqlite!)
      : async () => (await (await import('./kernel/domainStore.js')).getDomains()) as any[];
    const readRootDomains = async () => ((await readFromMonad(origin, root, 'netget.domains')).value ?? {}) as Record<string, unknown>;
    const plan = (await runDomainsMigrate({ root, readLegacy, readRootDomains })).plan;
    console.log(chalk.cyan(`\n  ${root}: from ${opts.fromSqlite ? opts.fromSqlite : 'the old store (users.*.domains)'}\n`));
    for (const line of describeMigrationPlan(plan)) console.log(`  ${line}`);
    if (!opts.apply) {
      console.log(chalk.gray(`\n  Nothing written. --apply writes the ${plan.events.length} record(s) above, signed by ${root}'s owner.\n`));
      return;
    }
    if (!plan.events.length) { console.log(chalk.green('\n  Nothing to write.\n')); return; }
    const { promptOwnerSigner } = await import('./runtime/ownerPrompt.js');
    const report = await runDomainsMigrate({ root, readLegacy, readRootDomains, origin, apply: true, signer: () => promptOwnerSigner(root, opts.user) });
    const applied = report.applied!;
    if (applied.ok) console.log(chalk.green(`\n  Moved and read back: ${applied.verified.join(', ')}\n`));
    else {
      console.error(chalk.red(`\n  Not complete${applied.error ? `: ${applied.error}` : ''}. Missing after read-back: ${applied.missing.join(', ') || '-'}\n`));
      process.exit(1);
    }
  } catch (err: any) {
    console.error(chalk.red(`domains-migrate failed: ${err instanceof Error ? err.message : String(err)}`));
    process.exit(1);
  }
}

program
  .command('domains-migrate')
  .description("Move the old domain records into the root's tree. Shows the plan; --apply writes it signed by the root's owner and reads it back.")
  .option('--from-sqlite <path>', 'Read a pre-.me sqlite domains.db instead of the old kernel store')
  .option('--apply', 'Write the planned records (asks for the root owner\'s password)')
  .option('--user <username>', "The root owner's username (asked when omitted)")
  .action(domainsMigrateAction);

program
  .command('migrate-legacy-domains')
  .description('Same as `domains-migrate --from-sqlite <path>`: moves a pre-.me sqlite domains.db into the tree.')
  .option('--sqlite-path <path>', 'Path to the legacy domains.db', `${process.env.NETGET_DATA_DIR || (process.platform === 'linux' ? '/opt/.get' : '')}/domains.db`)
  .option('--apply', 'Write the planned records (asks for the root owner\'s password)')
  .option('--user <username>', "The root owner's username (asked when omitted)")
  .action((opts: { sqlitePath: string; apply?: boolean; user?: string }) => domainsMigrateAction({ fromSqlite: opts.sqlitePath, apply: opts.apply, user: opts.user }));

program
  .command('frontend-mode [mode]')
  .description('Switch the Main Server panel between dev (live Vite proxy), local-dist (~/.get/dist), and package-dist (bundled with the npm package) — no SSH-and-hand-edit required. Omit mode to print the current one.')
  .option('--json', 'Print a single JSON line instead of colored text (for scripted/HTTP callers)')
  .action(async (mode: string | undefined, opts: { json?: boolean }) => {
    try {
      const {
        resolveMainServerFrontendConfig,
        saveMainServerFrontendConfig,
        syncMainServerFrontendToHtmlRoot,
        copyPackageMainServerUiToLocalDist,
      } = await import('./modules/NetGetX/OpenResty/mainServerFrontend.ts');

      if (!mode) {
        const current = resolveMainServerFrontendConfig();
        if (opts.json) {
          console.log(JSON.stringify({ ok: true, mode: current.mode, devUrl: current.devUrl, localDistRoot: current.localDistRoot, packageDistRoot: current.packageDistRoot }));
          return;
        }
        console.log(chalk.cyan(`Current mode: ${current.mode}`));
        console.log(chalk.gray(`  dev url:      ${current.devUrl}`));
        console.log(chalk.gray(`  local dist:   ${current.localDistRoot}`));
        console.log(chalk.gray(`  package dist: ${current.packageDistRoot}`));
        return;
      }

      if (mode !== 'dev' && mode !== 'package-dist' && mode !== 'local-dist') {
        const message = `Invalid mode: ${mode}. Use dev, package-dist, or local-dist.`;
        if (opts.json) {
          console.log(JSON.stringify({ ok: false, message }));
          process.exit(1);
        }
        console.error(chalk.red(message));
        process.exit(1);
      }

      await saveMainServerFrontendConfig({ mode });

      // local-dist serves ~/.get/dist — a per-machine copy of the package
      // build, not the package build itself. Switching modes never used to
      // refresh that copy: copyPackageMainServerUiToLocalDist() existed but
      // was only ever wired into the interactive menu's separate
      // "copy-bundled" action, never called from here. Without this,
      // switching to local-dist silently served whatever was last manually
      // copied — possibly a build from days earlier — with no indication
      // anything was stale.
      let localDistCopy: { copied: boolean; from: string; to: string } | null = null;
      if (mode === 'local-dist') {
        localDistCopy = copyPackageMainServerUiToLocalDist();
      }

      const { getNetgetAppConfContent } = await import('./modules/NetGetX/OpenResty/setNginxConfigRoutes.ts');
      const { writeFileWithFallback } = await import('./modules/NetGetX/OpenResty/includeNetgetAppConf.ts');
      const { detectOpenRestyLayout } = await import('./modules/NetGetX/OpenResty/platformDetect.ts');
      const { startOpenRestyOnce } = await import('./modules/NetGetX/OpenResty/openRestyService.ts');

      const layout = detectOpenRestyLayout();
      if (!layout.isSupported) {
        const message = `Mode set to ${mode}, but this platform has no OpenResty layout to reload — regenerate config manually.`;
        if (opts.json) {
          console.log(JSON.stringify({ ok: true, mode, reloaded: false, message }));
          return;
        }
        console.log(chalk.yellow(message));
        return;
      }

      const path = (await import('path')).default;
      const destConf = path.join(layout.confDDir, 'netget_app.conf');
      await writeFileWithFallback(destConf, getNetgetAppConfContent(), `write netget_app.conf at ${destConf}`);

      const syncResult = syncMainServerFrontendToHtmlRoot();
      const reloaded = await startOpenRestyOnce(true);

      if (opts.json) {
        console.log(JSON.stringify({
          ok: true,
          mode,
          reloaded,
          htmlRootSynced: !!syncResult.copied,
          localDistCopied: !!localDistCopy?.copied,
          message: reloaded ? `Frontend mode set to ${mode}.` : `Frontend mode set to ${mode}, but reload may have failed — check OpenResty logs.`,
        }));
        return;
      }

      console.log(chalk.green(`✔ Frontend mode set to ${mode}.`));
      if (localDistCopy?.copied) console.log(chalk.gray(`  ~/.get/dist refreshed from ${localDistCopy.from}`));
      if (syncResult.copied) console.log(chalk.gray(`  html root synced from ${syncResult.from}`));
      console.log(reloaded ? chalk.green('✔ Gateway reloaded.') : chalk.yellow('⚠ Reload may have failed — check OpenResty logs.'));
    } catch (err: any) {
      const message = err instanceof Error ? err.message : String(err);
      if (opts.json) {
        console.log(JSON.stringify({ ok: false, message }));
        process.exit(1);
      }
      console.error(chalk.red(`frontend-mode failed: ${message}`));
      process.exit(1);
    }
  });

// Door connections: the operator's declaration that a path prefix of a door belongs to a service of the app that is not
// its monad (FullTrailer's own server at /api/fuel). The app may say what it needs; publishing it is this command.
// Nothing here starts or supervises the service, and nothing reads a registration: see runtime/doorConnections.ts.
program
  .command('door-connections <domain>')
  .description('List or declare the connections of a door: path prefixes served by an app\'s own server (127.0.0.1:<port>) instead of its monad. Writes the domain record and regenerates domain-map.json; the gateway reads it per request (no reload).')
  .option('--add <prefix=target...>', 'Add or replace a connection, e.g. --add /api/fuel=127.0.0.1:4000 (repeatable)', (value: string, previous: string[] = []) => [...previous, value])
  .option('--remove <prefix...>', 'Remove the connection with this prefix (repeatable)', (value: string, previous: string[] = []) => [...previous, value])
  .option('--clear', 'Remove every connection of the door')
  .option('--json', 'Print a single JSON line instead of colored text')
  .action(async (domain: string, opts: { add?: string[]; remove?: string[]; clear?: boolean; json?: boolean }) => {
    try {
      const { getDomainByName, updateDomainConnections } = await import('./kernel/domainStore.js');
      const record = await getDomainByName(domain);
      if (!record) throw new Error(`The domain ${domain} is not registered.`);
      let connections = [...(record.connections ?? [])];
      const changes = (opts.add?.length ?? 0) + (opts.remove?.length ?? 0) + (opts.clear ? 1 : 0);
      if (changes > 0) {
        if (opts.clear) connections = [];
        for (const prefix of opts.remove ?? []) connections = connections.filter((c) => c.prefix !== prefix);
        for (const pair of opts.add ?? []) {
          const at = pair.indexOf('=');
          if (at <= 0) throw new Error(`--add expects <prefix>=<target>, got "${pair}"`);
          const prefix = pair.slice(0, at).trim();
          connections = connections.filter((c) => c.prefix !== prefix);
          connections.push({ prefix, target: pair.slice(at + 1).trim() });
        }
        connections = await updateDomainConnections(domain, connections);
      }
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, domain, type: record.type, target: record.target, connections }));
        return;
      }
      console.log(chalk.cyan(`${domain}  (${record.type ?? '-'} -> ${record.target ?? '-'})`));
      if (connections.length === 0) console.log(chalk.gray('  no connections: every path goes to the door\'s destination'));
      for (const c of connections) console.log(`  ${c.prefix}  ->  ${c.target}`);
      if (changes > 0) console.log(chalk.green('✔ Declared. domain-map.json regenerated; the gateway reads it on the next request.'));
    } catch (err: any) {
      const message = err instanceof Error ? err.message : String(err);
      if (opts.json) {
        console.log(JSON.stringify({ ok: false, message }));
        process.exit(1);
      }
      console.error(chalk.red(`door-connections failed: ${message}`));
      process.exit(1);
    }
  });

// An APP is listed in netget as an app, not as a monad: a Vite dev server, a built dist behind a static server, any server
// that answers HTTP on a loopback port. It is the library's attachExisting() (the registration netget() sends, without
// leasing a port the app already holds). The entry lives while this command runs (a heartbeat every 3 s, like a monad's);
// Ctrl-C takes it out. See src/netget.ts and apps.lua's report_kind_app().
program
  .command('attach <name>')
  .description('List a running app in netget as an app (not a monad). Keeps reporting until stopped; Ctrl-C takes it out.')
  .requiredOption('--port <port>', 'The loopback port the app answers HTTP on')
  .option('--title <title>', 'A title to show for the app')
  .option('--monad <name>', 'The monad the app keeps its data in, by name (a reference; netget does not verify it)')
  .option('--entry <kind>', 'What the app is: dist, vite, server or static')
  .option('--once', 'Report once and exit (the entry expires after its ttl)')
  .option('--json', 'Print one JSON line per change instead of colored text')
  .action(async (name: string, opts: { port: string; title?: string; monad?: string; entry?: string; once?: boolean; json?: boolean }) => {
    const { attachMetadata, localNetget } = await import('./gateway/attach.ts');
    const { attachExisting, attachedAppId } = await import('./netget.ts');
    const say = (ok: boolean, payload: Record<string, unknown>, text: string) => {
      if (opts.json) console.log(JSON.stringify({ ok, ...payload }));
      else console.log(ok ? chalk.green(text) : chalk.red(text));
    };
    const port = Number(opts.port);
    const id = attachedAppId(name);
    let lastOk: boolean | null = null;
    try {
      const session = await attachExisting({
        name, port, mainServer: localNetget(), strict: Boolean(opts.once),
        metadata: attachMetadata(opts),
        onReport: (error) => {
          const ok = error === null;
          if (ok === lastOk) return; // say it when it changes, not every 3 s
          lastOk = ok;
          if (ok) say(true, { id, port }, `Listed ${id} (port ${port}).${opts.once ? '' : ' Ctrl-C to take it out.'}`);
          else say(false, { id, error: error!.message }, `Not listed: ${error!.message}`);
        },
      });
      if (opts.once) { void session; process.exit(0); }
      // The library's timer does not hold the process open (an app uses it inside its own server); this command is the
      // reporter, so it holds itself open. SIGINT / SIGTERM are the library's: it releases the entry and exits.
      setInterval(() => {}, 1 << 30);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (lastOk === null) say(false, { id, message }, message);
      process.exit(1);
    }
  });

program
  .command('detach <name>')
  .description('Take an app out of netget now (otherwise its entry expires after a few seconds without a report).')
  .option('--json', 'Print a single JSON line')
  .action(async (name: string, opts: { json?: boolean }) => {
    const { detachByName } = await import('./gateway/attach.ts');
    try {
      const r = await detachByName(name);
      if (opts.json) console.log(JSON.stringify({ ok: r.ok, ids: r.ids, status: r.status }));
      else console.log(r.ok ? chalk.green(`Released ${r.ids.join(', ')}.`) : chalk.red(`Could not release ${name} (${r.status === 404 ? 'no such app is listed' : `HTTP ${r.status}`}).`));
      if (!r.ok) process.exit(1);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (opts.json) console.log(JSON.stringify({ ok: false, message })); else console.error(chalk.red(message));
      process.exit(1);
    }
  });

program
  .command('app-frontend-mode <name> [mode]')
  .description('Switch a registered app between dev (live proxy through /apps/<name>) and dist (its own built dist/ served directly) — the same toggle frontend-mode gives netget\'s own panel, generalized to any app.')
  .option('--json', 'Print a single JSON line instead of colored text (for scripted/HTTP callers)')
  .action(async (name: string, mode: string | undefined, opts: { json?: boolean }) => {
    try {
      // apps.json has exactly one writer today — apps.lua's atomic
      // tmp+rename, racing the app's own ~3s heartbeat. Routing this
      // through the running gateway (instead of the CLI read-modify-writing
      // apps.json directly) keeps that true; it does mean OpenResty must
      // already be running, which is fine — toggling a live app's routing
      // is inherently a live-gateway operation.
      const base = process.env.NETGET_LOCAL || 'http://127.0.0.1';

      if (!mode) {
        const res = await fetch(`${base}/apps/${encodeURIComponent(name)}/__frontend-mode`);
        const data = await res.json().catch(() => null);
        if (opts.json) {
          console.log(JSON.stringify(data ?? { success: false, error: `HTTP ${res.status}` }));
          return;
        }
        if (!res.ok || !data?.success) {
          console.error(chalk.red(data?.error || `Could not read frontend mode for '${name}' (HTTP ${res.status}).`));
          process.exit(1);
        }
        console.log(chalk.cyan(`Current mode: ${data.frontendMode}`));
        console.log(chalk.gray(`  dist dir: ${data.distDir || '(not reported)'}`));
        return;
      }

      if (mode !== 'dev' && mode !== 'dist') {
        const message = `Invalid mode: ${mode}. Use dev or dist.`;
        if (opts.json) {
          console.log(JSON.stringify({ ok: false, message }));
          process.exit(1);
        }
        console.error(chalk.red(message));
        process.exit(1);
      }

      const setRes = await fetch(`${base}/apps/${encodeURIComponent(name)}/__frontend-mode`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      });
      const setData = await setRes.json().catch(() => null);
      if (!setRes.ok || !setData?.success) {
        const message = setData?.error || `Could not set frontend mode (HTTP ${setRes.status}).`;
        if (opts.json) {
          console.log(JSON.stringify({ ok: false, message }));
          process.exit(1);
        }
        console.error(chalk.red(message));
        process.exit(1);
      }

      const { getNetgetAppConfContent } = await import('./modules/NetGetX/OpenResty/setNginxConfigRoutes.ts');
      const { writeFileWithFallback } = await import('./modules/NetGetX/OpenResty/includeNetgetAppConf.ts');
      const { detectOpenRestyLayout } = await import('./modules/NetGetX/OpenResty/platformDetect.ts');
      const { startOpenRestyOnce } = await import('./modules/NetGetX/OpenResty/openRestyService.ts');

      const layout = detectOpenRestyLayout();
      if (!layout.isSupported) {
        const message = `Mode set to ${mode}, but this platform has no OpenResty layout to reload — regenerate config manually.`;
        if (opts.json) {
          console.log(JSON.stringify({ ok: true, name, mode, reloaded: false, message }));
          return;
        }
        console.log(chalk.yellow(message));
        return;
      }

      const nodePath = (await import('path')).default;
      const destConf = nodePath.join(layout.confDDir, 'netget_app.conf');
      await writeFileWithFallback(destConf, getNetgetAppConfContent(), `write netget_app.conf at ${destConf}`);
      const reloaded = await startOpenRestyOnce(true);

      if (opts.json) {
        console.log(JSON.stringify({
          ok: true,
          name,
          mode,
          reloaded,
          message: reloaded ? `Frontend mode for '${name}' set to ${mode}.` : `Frontend mode set to ${mode}, but reload may have failed — check OpenResty logs.`,
        }));
        return;
      }

      console.log(chalk.green(`✔ Frontend mode for '${name}' set to ${mode}.`));
      console.log(reloaded ? chalk.green('✔ Gateway reloaded.') : chalk.yellow('⚠ Reload may have failed — check OpenResty logs.'));
    } catch (err: any) {
      const message = err instanceof Error ? err.message : String(err);
      if (opts.json) {
        console.log(JSON.stringify({ ok: false, message }));
        process.exit(1);
      }
      console.error(chalk.red(`app-frontend-mode failed: ${message}`));
      process.exit(1);
    }
  });


// Detects and stores this host's public/local addresses (modules/utils/networkIdentity.ts). xConfig.json only.
program
  .command('network-refresh')
  .description("Detect this host's public and local addresses and store them in xConfig.json (bounded; keeps the last known public address if the check fails; does not touch nginx).")
  .option('--json', 'Print a single JSON line')
  .action(async (opts: { json?: boolean }) => {
    const { ensureNetworkIdentity, describePublicAddress } = await import('./modules/utils/networkIdentity.ts');
    const net = await ensureNetworkIdentity();
    const said = describePublicAddress({ publicIP: net.publicIP, publicIPDetection: net.publicIPDetection });
    if (opts.json) {
      console.log(JSON.stringify({ ok: net.publicIPDetection.state !== 'failed', changed: net.changed, publicIP: net.publicIP, localIP: net.localIP, publicIPDetection: net.publicIPDetection }));
      return;
    }
    console.log(`public address: ${said.text}`);
    console.log(`local address:  ${net.localIP || chalk.gray('not found')}`);
    console.log(chalk.gray('Stored in xConfig.json. Nothing else was changed (nginx is regenerated only by gateway-adopt --apply-nginx).'));
    if (net.publicIPDetection.state === 'failed') process.exitCode = 1;
  });

// Runs the gateway inside an existing monad instead of as a separate backend:
// records the monad's module/env and where nginx sends the gateway's API. It
// never restarts the monad and never touches nginx unless --apply-nginx is given.
program
  .command('gateway-adopt <monad>')
  .description("Make an existing monad the gateway's monad: it mounts netget/gateway, so no standalone backend (:3000) or second monad is needed.")
  .option('--frontend [dir]', "Also have the monad serve a built front end (default: this package's main-server-ui dist)")
  .option('--namespace <namespace>', 'For a monad that does not exist yet: the namespace it will serve')
  .option('--port <port>', 'For a monad that does not exist yet: the port it will listen on')
  .option('--main-server-name <name>', "Also set the gateway's own public name (the domain its admin screens are served on)")
  .option('--use-gateway-seed', "Start the monad with netget's own persisted ledger identity as its seed (changes the monad's identity)")
  .option('--apply-nginx', 'Also write netget_app.conf and its Lua handlers, validate, and reload OpenResty (backed up; undone if it does not validate)')
  .option('--json', 'Print a single JSON line')
  .action(async (monad: string, opts: { frontend?: string | boolean; namespace?: string; port?: string; mainServerName?: string; useGatewaySeed?: boolean; applyNginx?: boolean; json?: boolean }) => {
    try {
      const { adoptMonadAsGateway } = await import('./gateway/adopt.ts');
      let frontendDir: string | undefined;
      if (opts.frontend === true) {
        const { getPackageMainServerUiDistDir } = await import('./modules/NetGetX/OpenResty/mainServerFrontend.ts');
        frontendDir = getPackageMainServerUiDistDir();
      } else if (typeof opts.frontend === 'string') {
        frontendDir = opts.frontend;
      }
      // Record the host's addresses before anything is rendered from xConfig. Bounded and non-fatal: a third party that
      // does not answer is a note here, never a reason for the adoption to fail or wait.
      try {
        const { ensureNetworkIdentity, describePublicAddress } = await import('./modules/utils/networkIdentity.ts');
        const net = await ensureNetworkIdentity();
        if (!opts.json) console.log(chalk.gray(`  public address: ${describePublicAddress({ publicIP: net.publicIP, publicIPDetection: net.publicIPDetection }).text}`));
      } catch { /* recorded nothing; carry on */ }
      const result = await adoptMonadAsGateway({
        monad,
        frontendDir,
        namespace: opts.namespace,
        port: opts.port ? Number(opts.port) : undefined,
        mainServerName: opts.mainServerName,
        useGatewaySeed: Boolean(opts.useGatewaySeed),
      });

      let nginx: { written: boolean; reloaded: boolean; message: string } = { written: false, reloaded: false, message: 'not requested' };
      if (opts.applyNginx) {
        const { getNetgetAppConfContent } = await import('./modules/NetGetX/OpenResty/setNginxConfigRoutes.ts');
        const { detectOpenRestyLayout, findOpenRestyBin } = await import('./modules/NetGetX/OpenResty/platformDetect.ts');
        const { applyGatewayNginx, systemIo } = await import('./gateway/applyNginx.ts');
        const { getNetgetDataDir } = await import('./utils/netgetPaths.js');
        const nodePath = (await import('path')).default;
        const { fileURLToPath } = await import('url');
        const layout = detectOpenRestyLayout();
        const bin = findOpenRestyBin();
        if (!layout.isSupported || !bin) {
          nginx = { written: false, reloaded: false, message: 'this platform has no OpenResty layout, or the binary was not found' };
        } else {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          const applied = applyGatewayNginx({
            confPath: nodePath.join(layout.confDDir, 'netget_app.conf'),
            luaDir: layout.luaDir,
            sourceLuaDir: nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), 'modules/NetGetX/OpenResty/lua'),
            newConf: getNetgetAppConfContent(),
            backupDir: nodePath.join(getNetgetDataDir(), 'backups', `nginx-${stamp}`),
            io: systemIo(bin, layout.configFilePath),
          });
          nginx = { written: applied.ok, reloaded: applied.reloaded, message: `${applied.message} (backup: ${applied.backupDir})` };
          if (!applied.ok) throw new Error(`nginx was not changed: ${applied.message}`);
        }
      }

      if (opts.json) {
        console.log(JSON.stringify({ ok: true, ...result, nginx }));
        return;
      }
      console.log(chalk.green(`✔ ${result.monad} (${result.namespace}) will mount the gateway.`));
      console.log(`  stored for the monad: ${result.stored.join(', ')}`);
      console.log(`  nginx upstream (xConfig.gatewayUpstream): ${result.gatewayUpstream}`);
      console.log(result.seedChanged ? chalk.yellow("  seed: changed to netget's ledger identity") : chalk.gray('  seed: unchanged'));
      console.log(opts.applyNginx ? `  nginx: ${nginx.message}` : chalk.gray('  nginx: not touched (add --apply-nginx to write netget_app.conf + Lua, validate and reload)'));
      console.log(chalk.cyan(`Next: monads restart ${result.monad}  (the monad applies its stored environment on start)`));
    } catch (err: any) {
      const message = err instanceof Error ? err.message : String(err);
      if (opts.json) {
        console.log(JSON.stringify({ ok: false, message }));
        process.exit(1);
      }
      console.error(chalk.red(`gateway-adopt failed: ${message}`));
      process.exit(1);
    }
  });


// The setup code the browser claim asks for -- and nothing else. `netget init`
// creates it too, but also rewrites the gateway's config and services; this only
// opens a setup session and prints the code (valid for a short time), so the
// claim can be made from https://<this gateway>/ with the owner's own passphrase.
program
  .command('setup-code')
  .description('Print a setup code for claiming this gateway from the browser (touches no config or service)')
  .option('--json', 'Print a single JSON line')
  .action(async (opts: { json?: boolean }) => {
    try {
      const { GatewayClaimsManager } = await import('./modules/NetGetX/Auth/GatewayClaimsManager.ts');
      const { resolveLedgerIdentity } = await import('./kernel/ledgerIdentity.ts');
      const { createSetupSession } = await import('./modules/NetGetX/Auth/gatewaySetupSession.ts');
      const { loadOrCreateXConfig } = await import('./modules/NetGetX/config/xConfig.ts');
      const mgr = new GatewayClaimsManager();
      if (!mgr.needsBootstrap()) {
        const message = 'This gateway already has an owner. Use `netget claim --reset` to claim it again.';
        if (opts.json) { console.log(JSON.stringify({ ok: false, message })); process.exit(1); }
        console.log(chalk.yellow(message));
        process.exit(1);
      }
      const xConfig = await loadOrCreateXConfig();
      const session = createSetupSession(resolveLedgerIdentity().id);
      const address = String(xConfig.mainServerName || '').trim();
      if (opts.json) {
        console.log(JSON.stringify({ ok: true, code: session.code, expiresAt: session.expiresAt, address: address || null }));
        return;
      }
      console.log(chalk.bold(`\nSetup code:  ${chalk.yellow.bold(session.code)}`));
      if (address) console.log(`Open:        https://${address}/`);
      console.log(chalk.gray(`Valid until  ${new Date(session.expiresAt).toISOString()}\n`));
    } catch (err: any) {
      const message = err instanceof Error ? err.message : String(err);
      if (opts.json) { console.log(JSON.stringify({ ok: false, message })); process.exit(1); }
      console.error(chalk.red(`setup-code failed: ${message}`));
      process.exit(1);
    }
  });

program
  .command('claim')
  .description('Claim this gateway — establish your .me identity as the owner (first-run setup or key update)')
  .option('--reset', 'Force re-claim even if gateway is already claimed (updates Ed25519 key)')
  .action(async (opts: { reset?: boolean }) => {
    try {
      const { GatewayClaimsManager, getGatewayClaimsPath } = await import('./modules/NetGetX/Auth/GatewayClaimsManager.ts');
      const mgr = new GatewayClaimsManager();

      if (!mgr.needsBootstrap() && !opts.reset) {
        // Already bootstrapped — show current state.
        const claims = mgr.read()!;
        console.log(chalk.green('\n  ✔ Gateway is already anchored.\n'));
        console.log(`  Owner hash:   ${chalk.yellow(claims.owner)}`);
        const pubkey = claims.owner ? claims.pubkeys?.[claims.owner] : null;
        console.log(`  Ed25519 key:  ${chalk.yellow(pubkey ?? '(none — hash-only auth)')}`);
        console.log(`  Auth mode:    ${chalk.green(pubkey ? 'Ed25519 challenge-response ✓' : 'hash comparison (legacy)')}`);
        console.log(`  Claims file:  ${chalk.gray(getGatewayClaimsPath())}`);
        console.log(chalk.gray('\n  Run with --reset to re-claim and update the Ed25519 key.\n'));
        process.exit(0);
      }

      if (opts.reset && !mgr.needsBootstrap()) {
        await mgr.reset();
        console.log(chalk.yellow('  Previous claim cleared. Re-claiming…\n'));
      }

      const { runBootstrapWizard } = await import('./modules/NetGetX/Auth/bootstrapWizard.cli.ts');
      const hash = await runBootstrapWizard();
      process.exit(hash ? 0 : 1);
    } catch (err: any) {
      console.error(chalk.red(`\nClaim failed: ${err.message}`));
      if (DEBUG && err.stack) console.error(chalk.gray(err.stack));
      process.exit(1);
    }
  });

program
  .command('gateway-claims-refresh')
  .description("Rebuild gateway-claims.json from this gateway's own monad (checked; writes nothing unless the canonical record is complete)")
  .option('--origin <url>', "netget's monad origin (loopback only); default: NETGET_MONAD_ORIGIN, else the running netget monad")
  .option('--accept-owner-change', 'accept an owner different from the cached one')
  .action(async (opts: { origin?: string; acceptOwnerChange?: boolean }) => {
    try {
      const { resolveGatewayAuthorityOrigin, refreshGatewayClaims } = await import('./modules/NetGetX/Auth/gatewayClaimsRefresh.ts');
      const origin = await resolveGatewayAuthorityOrigin(opts.origin);
      const result = await refreshGatewayClaims(origin, { acceptOwnerChange: opts.acceptOwnerChange === true });
      if (result.ok === false) {
        console.error(chalk.red(`\n  gateway-claims.json NOT changed: ${result.error}\n`));
        process.exit(1);
      }
      for (const line of result.summary) console.log(`  ${line}`);
      process.exit(0);
    } catch (err: any) {
      console.error(chalk.red(`\n  gateway-claims-refresh failed: ${err.message}\n`));
      process.exit(1);
    }
  });

// xConfig.mainServerName is overloaded (see netgetMonadProcess.ts's own
// comment on the same ambiguity): it can hold a local mesh surface name
// picked for namespace-fallback purposes, where a local.* value is a
// perfectly valid answer. For "what address does a human open in a
// browser" it never is — a local.* value there almost always means it
// was set for the OTHER purpose, not deliberately as this gateway's own
// public name. Same check as MainServerView.tsx's isLocalMeshValue,
// duplicated here (a few lines, not worth importing a browser package
// into the CLI for).
function isLocalMeshValue(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v === 'localhost' || v === '127.0.0.1' || v === 'local' || v.startsWith('local.');
}

function resolveSetupAddress(mainServerName: string | null | undefined): { address: string; isLocalOnly: boolean } {
  const configured = String(mainServerName || '').trim();
  if (configured && !isLocalMeshValue(configured)) {
    return { address: configured, isLocalOnly: false };
  }
  return { address: 'local.netget', isLocalOnly: true };
}

program
  .command('init')
  .alias('initialize')
  .description('Initialize Gateway — generate certs, write config, and start the gateway service')
  .action(async () => {
    try {
      const chalk = (await import('chalk')).default;
      const { loadOrCreateXConfig } = await import('./modules/NetGetX/config/xConfig.ts');
      const { ensureMkcertCert } = await import('./modules/NetGetX/Domains/SSL/mkcert/mkcert.ts');
      const includeNetgetAppConf = (await import('./modules/NetGetX/OpenResty/includeNetgetAppConf.ts')).default;
      const { syncNginxConfigFile } = await import('./modules/NetGetX/OpenResty/setNginxConfigFile.ts');
      const { installOpenRestyService, waitForOpenRestyGateway, getOpenRestyServiceStatus } = await import('./modules/NetGetX/OpenResty/openRestyService.ts');
      const { GatewayClaimsManager } = await import('./modules/NetGetX/Auth/GatewayClaimsManager.ts');
      const { startNetgetMonad } = await import('./kernel/netgetMonadProcess.ts');
      const { resolveLedgerIdentity } = await import('./kernel/ledgerIdentity.ts');
      const { createSetupSession } = await import('./modules/NetGetX/Auth/gatewaySetupSession.ts');

      console.log(chalk.cyan('\n⚡ netget init\n'));
      const xConfig = await loadOrCreateXConfig();

      // ── Step 1: Gateway ──────────────────────────────────────────────────────
      const service = await getOpenRestyServiceStatus();
      const isOnline = service.httpListening || service.httpsListening;

      // Always refresh cert + config so git pull changes take effect.
      process.stdout.write(chalk.cyan('[1/3] HTTPS cert… '));
      const certResult = ensureMkcertCert();
      console.log(certResult.ok ? chalk.green('✔') : chalk.yellow(`skipped (${certResult.message})`));

      process.stdout.write(chalk.cyan('[2/3] Gateway config… '));
      await includeNetgetAppConf();
      // nginx.conf itself (the MAIN_SERVER_NAME bypass, the SSL default_server
      // and wildcard-cert-fallback fixes) has no other regeneration path —
      // buildNginxConfigContent() previously had zero real callers, so a
      // fixed template only ever reached a live server via a hand-patched
      // SSH session. init now keeps it in sync the same way it already does
      // for netget_app.conf.
      const nginxConfChanged = await syncNginxConfigFile();
      console.log(chalk.green('✔') + (nginxConfChanged ? chalk.gray(' (nginx.conf updated)') : ''));

      if (!isOnline) {
        process.stdout.write(chalk.cyan('[3/3] Starting gateway… '));
        const installed = await installOpenRestyService();
        if (!installed) {
          console.log(chalk.red('✗'));
          console.error(chalk.red('Failed to start gateway. Try: sudo openresty'));
          process.exit(1);
        }
        const next = await waitForOpenRestyGateway();
        console.log((next.httpListening || next.httpsListening)
          ? chalk.green('✔ listening on 80/443.')
          : chalk.yellow('⚠  not yet listening.'));
      } else {
        process.stdout.write(chalk.cyan('[3/3] Reloading gateway… '));
        const { startOpenRestyOnce } = await import('./modules/NetGetX/OpenResty/openRestyService.ts');
        await startOpenRestyOnce(true);
        console.log(chalk.green('✔'));
      }

      // ── Step 2: Ledger identity + monad ───────────────────────────────────────
      // Resolved/generated BEFORE claim status is checked: commitSignedClaim()
      // (gatewaySetupSession.ts) refuses to claim while the ledger isn't
      // confirmed running, and the setup session below is bound to this
      // ledger's own persistent id (ledgerIdentity.ts), not the hostname.
      console.log(chalk.cyan('\n── Ledger ──'));
      const ledgerIdentity = resolveLedgerIdentity();
      if (ledgerIdentity.requiresMigration) {
        console.log(chalk.yellow(`⚠  Legacy installation — ledger identity migration pending (id: ${ledgerIdentity.id}).`));
      } else {
        console.log(chalk.green(`✔ Ledger identity ready (id: ${ledgerIdentity.id}).`));
      }

      process.stdout.write(chalk.cyan('Starting monad… '));
      const monadStatus = await startNetgetMonad();
      console.log(monadStatus.running ? chalk.green('✔') : chalk.red(`✗ ${monadStatus.message}`));
      if (!monadStatus.running) {
        console.error(chalk.red('\nCannot continue without netget\'s own ledger running.'));
        process.exit(1);
      }

      // ── Step 3: Claim ────────────────────────────────────────────────────────
      const mgr = new GatewayClaimsManager();
      if (mgr.needsBootstrap()) {
        const { address, isLocalOnly } = resolveSetupAddress(xConfig.mainServerName);
        const session = createSetupSession(ledgerIdentity.id);

        console.log(chalk.cyan('\n── Setup ──'));
        console.log(chalk.bold('\nNetget is ready to set up.\n'));
        console.log(`  ${chalk.bold('Open:')}        ${chalk.underline(`https://${address}`)}`);
        console.log(`  ${chalk.bold('Setup code:')}  ${chalk.yellow.bold(session.code)}`);
        if (isLocalOnly) {
          console.log(chalk.gray('\n  (Reachable from this machine only. For LAN/remote access, configure'));
          console.log(chalk.gray('   a public domain first — see `netget main-server`.)'));
        }
        const { runBootstrapWizard } = await import('./modules/NetGetX/Auth/bootstrapWizard.cli.ts');
        const ownerHash = await runBootstrapWizard({ setupCode: session.code });
        if (!ownerHash) {
          console.log(chalk.yellow('\nClaim skipped. The setup code above stays valid — open the address in a browser, or run netget claim again.'));
          return;
        }
        console.log(chalk.green('\n✔ Gateway claimed.'));
      } else {
        console.log(chalk.green('✔ Gateway already claimed.'));
      }

      console.log(chalk.green('\n✔ Init complete.\n'));

    } catch (err: any) {
      const chalk = (await import('chalk')).default;
      console.error(chalk.red(`Init failed: ${err.message}`));
      process.exit(1);
    }
  });

program
  .command('generate-domain-map')
  .description('Project current domain config into ~/.get/runtime/domain-map.json for OpenResty')
  .action(async () => {
    try {
      const { ensureLocalNetgetSeed, generateDomainMap } = await import('./runtime/domainMap.ts');
      await ensureLocalNetgetSeed();
      const mapPath = await generateDomainMap();
      const map = JSON.parse(readFileSync(mapPath, 'utf8'));
      const domainList = Object.keys(map.domains);
      console.log(chalk.green(`Written: ${mapPath}`));
      console.log(`Domains (${domainList.length}): ${domainList.join(', ') || '(none)'}`);
    } catch (err: any) {
      console.error(chalk.red(`Failed: ${err.message}`));
      process.exit(1);
    }
  });

program.parseAsync(process.argv).catch((err: any) => {
  if (isPromptExitError(err)) {
    console.log(chalk.gray('\nPrompt closed. Bye.'));
    process.exit(0);
  }
  console.error(chalk.red(`NetGet failed: ${err.message}`));
  if (DEBUG && err.stack) console.error(chalk.gray(err.stack));
  process.exit(1);
});
