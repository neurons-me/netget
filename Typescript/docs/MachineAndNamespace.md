# The machine and the namespace — `127.0.0.1` and `localhost`

Status: 2026-12-13, design. The guarantees below were checked against the code on that date (paths cited);
the entry split (§3) is not built.

## 1. Two entries, two planes

| Entry | What you see | What it is |
|---|---|---|
| **IP** — `127.0.0.1` locally; on a VM, `127.0.0.1` through an SSH tunnel | the machine ("root mode") | what this machine runs: processes, ports, monads, releases on disk, certificates, nginx, logs, which namespace it answers as (main server name) |
| **Name** — `localhost`, `<x>.localhost`; on a VM `cleaker.me`, `netget.site`, … | a namespace | what an owner declares in the tree: apps, domains, identity |

`127.0.0.1` and `localhost` are different origins to a browser: separate cookies and storage, so a machine session
and a namespace session never mix.

Root mode adds no power beyond the shell: whoever reaches loopback on the machine can already edit its files and
processes. So the machine panel can be fully custom and needs no signatures for machine facts.

## 2. The guarantee: root over the machine is not root over the namespace

**Goal:** in the worst case, a bad operator or agent with root on the machine can corrupt or stop serving a
namespace, but cannot read its secrets or write as its owner.

What holds today and what does not:

| Claim | Today | Why (code) |
|---|---|---|
| Cannot **write as the owner** | holds, if the owner's key is not on the machine | Every namespace write needs the owner's signature or an executor's under the owner's grant (monad `handlers/commandHandler.ts`, `claim/writeGrants.ts`). The internal token (`http/internalToken.ts`) only writes gateway routing records and telemetry, and lets the installation claim its root, still with the owner's key proof (`claim/records.ts`, `ROOT_CLAIM_REQUIRES_INSTALLATION`). |
| Cannot **read** values sealed to an audience | holds | `audienceWrite.ts` (GUI) seals on the client with `this.me` `sealAudience`; the ledger holds ciphertext, the keys are on the members' devices. |
| Cannot read `_` secret branches the monad decrypts | **does not hold** | The snapshot on disk redacts scope secrets (`this.me` `core-snapshot.ts`), but a secret written through the monad passes through it in plaintext, and the running process holds the derived keys (`secret-context.ts`). Root can read process memory. |
| Cannot **forge** history | holds | Signatures and per-write evidence (`claim/writeEvidence.ts`) make an edited block fail verification. |
| Cannot **hide** a write or roll back | **does not hold** | Root can serve an older state or drop writes. Only a second copy the owner controls (phone, Pi, another monad) can notice: tree sync. |

So the rule for anything that must stay private from the machine: **seal it on your device** (audience), never
send it in plaintext to a monad you do not control. And keep owner keys on your devices (AgentsInTheTree §3a), never
on the serving machine. `dev-env` keeps `creds/devowner.json` on disk; that is fine for development only.

## 3. Root mode must really mean "on the machine"

A page from the internet can make your browser send requests to `127.0.0.1` (CSRF to loopback, DNS rebinding).
Root mode accepts:

- `Host` exactly `127.0.0.1[:port]` (not a name that resolves there);
- for any change, `Origin` equal to that same origin; no CORS.

On a VM, root mode is never published on the public IP. You reach it with an SSH tunnel, so it is loopback again,
with the same code and the same rule:

```bash
ssh -L 8080:127.0.0.1:80 <vm>      # then open http://127.0.0.1:8080
```

The public IP serves only what the main server name points at (a namespace), never the machine panel.

## 4. Main server name

Set from root mode: which namespace this machine answers as by default (`netget.main.server.name`, monad
`claim/mainServer.ts`). The machine chooses; the namespace owner accepts by signing, as with `netget.hosting`.

## 5. Not built

- Splitting the admin block. Today one server block serves `localhost` and `127.0.0.1` alike, loopback-only
  (`setNginxConfigRoutes.ts`, `server_name localhost 127.0.0.1`), and the same `<Cleaker>` gateway entry renders on
  both. The front end already has a third entry kind, `host` ("this machine's own dashboard",
  `frontend_local/src/session/entryContext.js`), reached only from `local.host`, a name retired on 2026-10-07 and
  unreachable since. The split is therefore mostly routing: `127.0.0.1` → `host`, `localhost` → gateway/namespace.
  `*.localhost` already has its own block (declared routes, else the monad that is the root of the address).
- The `Host`/`Origin` rule for root mode.
- Making the main server name a two-sided choice (machine chooses, owner signs).
- Tree sync to detect rollback.
