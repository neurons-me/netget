# Domains in the tree — moving off `users.netget.domains`

Status: plan, 2026-12-13. Nothing here is implemented yet beyond what is marked done.

## Where things are

Two stores hold domains today:

| Store | Path | Written by | Signed |
|---|---|---|---|
| Tree (new) | `<root>.netget.domains[x]`, `<node>.netget.domains[x]`, `<root>.netget.hosting[x]` | the landing ("Claim this domain"), `domainMigration.ts` | yes, by the owner of that node |
| Legacy kernel store | `users.<owner>.domains[x]` + `users.netget.domainIndex` (`src/kernel/domainStore.ts`) | panel backend, CLI menus, certbot | no: this installation's internal token |

The generator (`readDomainTree`) already serves the tree first and the legacy store only for names the tree lacks.
The old sqlite modules are gone (netget `5706c64`).

## Who uses the legacy store

- **Writers**
  - Panel backend `localNetget.js`: `/add-domain`, `/update-domain`, `/delete-domain`, door connections.
  - CLI: `domainsOptions.ts`, `routingTable.cli.ts`, `mainServer.cli.ts`, `ssl.cli.ts`, `netget.cli.ts` (connections).
  - `certbotProvision.ts` and `ssl.cli.ts` (`updateSSLCertificatePaths`), `remoteDeployer.ts` (`storeConfigInDB`).
  - `migrateLegacyDomains.ts` (sqlite file -> legacy store).
- **Readers only**
  - `domainMap.ts` (fallback), `domains.cli.ts`, `selectedDomain.cli.ts`, `viewNginxConfig.ts`, `netgetSync.ts`.

## What goes in the tree, what does not

The tree holds what an owner declares. Machine facts stay on the machine.

- **In the tree:** `type`, `target`, a door's `connections` and `identity`. The root's approval is
  `{owner, configHash}` in `netget.hosting`.
- **Not in the tree:**
  - certificate and key paths, read from disk (`certOnDisk`, `letsEncryptPaths.ts`);
  - the ACME email (`NETGET_ACME_EMAIL`);
  - generated nginx text.
  - `dnsProvider` (DNS-01 for wildcards) stays operator configuration for now.

## Who signs

- **Panel** (browser): `session.signAndWrite('netget.domains.<key>', record)`, as the landing already does. The panel
  writes directly to the monad. The backend routes stop writing.
- **CLI** (on the server): asks for the owner's username and password, derives the key in memory the same way
  `GatewayIdentity.signGatewayClaimChallenge` does, and sends a signed `POST /api/v1/commit`. Nothing is stored.
- The internal token reads; it never writes a domain.

## Order

1. **Reads.** One reader, `readDomains()` = tree, then legacy for missing names (what the generator does), used by every
   reader above. No behavior change while the legacy store still has data.
2. **Signed writer for the CLI.** `signedDomainCommit(who, secret, events)` plus tests on a disposable monad.
3. **`migrate-legacy-domains`.** sqlite rows -> `planDomainMigration` -> signed commit -> read back. Same signer as 2.
   If the VM has no sqlite file with data, the command is deleted instead.
4. **Panel writes signed** (`Domains.jsx`): add, change, delete and connections, through `utils/domainWrites.js`
   (the signed-in session signs `netget.domains[x]` in its own node; destination and connections checked with the
   gateway's own `routeTargets`/`doorConnections` before signing; the root's write is followed by `POST /domains/refresh`,
   a node's is a declaration waiting for approval). The backend's `/add-domain`, `/update-domain` and `/delete-domain`
   stay, marked TRANSITION, for the callers of steps 5-6 and the tests that build fixtures through them; they are
   removed in step 8 (answering 410 now would break the CLI before step 5).
5. **CLI writes signed:** `domainsOptions`, `routingTable`, `mainServer`, connections.
6. **Certificates:** `provisionCert` stops writing paths (already `store:false` for tree domains), and `ssl.cli` and
   `remoteDeployer` stop calling `storeConfigInDB`/`updateSSLCertificatePaths`.
7. **VM:** a read-only plan first (what would move, conflicts, other owners), then the signed migration, then a
   read-back.
8. **Close:**
   - monad refuses token writes to `users.*.domains` and `users.netget.domainIndex`;
   - the generator drops the legacy fallback;
   - the legacy store's write functions are deleted, and with them `/add-domain`, `/update-domain`, `/delete-domain`.

Steps 1-6 run on disposable infrastructure. Steps 7 and 8 touch the VM and each needs its own yes.
