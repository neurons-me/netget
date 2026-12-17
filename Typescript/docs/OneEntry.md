# One entry for every door, one document, permissions declared on the parts

> **2026-12-17 — the machine's door signs in HERE, no window.** An identity under the page's own root (`suign.localhost` on
> `https://localhost`) signs in on the QR.me card itself (Username + Secret, the .me derived in the page, nothing stored:
> `identityConnect.signHere`). Every later step (the claim, `/connect/check-auth`, `/connect/local-runtimes`) is signed by
> the page: this.gui `agent/pageSigner.ts` `createPageSigner` derives one Ed25519 key from that .me (the same key every
> time), registers it once in the namespace's keychain through the root (the keychain's bootstrap path), and signs the
> same me-proof/2 the agent signs, with the same checks. netget verifies it unchanged (claim: the keychain key; reads:
> the key anchored at the claim). The identity agent's window is for an identity from elsewhere (`suign.cleaker.me` on
> localhost), not this root's own; that path is not wired on the machine's door yet. A key this browser already holds for
> the .me (registered in its keychain, sealed in the Keys page's local vault) is used as it is, after its passphrase on the
> card (`KEY_LOCKED`): that is the key a gateway claimed earlier anchored. A page key is made only while the keychain is
> empty (the root may add a key only then); keys held elsewhere and none here give `KEYCHAIN_HAS_OTHER_KEYS`, in words.
> Claims recorded before v2 have `usernames[hash]` but no `namespaces[hash]`: check-auth reads their anchored namespace
> as `<username>.<gateway root>` (`connectCheckAuth.ts anchoredNamespaceOf`; a recorded namespace always wins).
> Test: `tests/gateway-local-claim-page.test.ts` (needs monad ≥ 3.1.0 like the agent test: `NETGET_TEST_MONAD_AI`).
> The note below (2026-12-16) describes the agent-signed flow this replaced on the machine's door.

> **2026-12-16 — claims of the form `<username>.localhost @ 127.0.0.1`.** The identity agent signs, the page carries:
> `session/gatewayConnect.js` `prepareClaim` (install code + challenge, no window) → `commitClaim` (the agent signs the admitted
> call `netget.gateway.bootstrap`; `POST /setup/claim` with `{ state, v2 }`) → `askStanding` (the agent signs a read of
> `GET /connect/check-auth`). netget accepts a me-proof/2 only when it binds what the v1 proof bound (`Auth/meProofV2.ts`:
> domain/audience, namespace, nonce, expiry, and the act: gatewayId + challenge through `bodyHash`, or method/path/query/body).
> After a claim the owner holds `OWNER_CLAIM_SCOPES` (admin set + `gateway:control:logs-read`). monad (after 3.0.2, in the
> repo, unpublished) verifies me-proof/2 at `POST /api/v1/gateway/:id/bootstrap` on its own and writes the owner's scopes
> itself; monad.ai ≤ 3.0.2 refuses the v2 bootstrap, so `tests/gateway-local-claim.test.ts` passes only against the newer
> monad (`npm run test:local-claim:monad-repo` with `NETGET_TEST_MONAD_AI`, see `tests/_monadUnderTest.mjs`) until netget
> depends on a published release. Still only on `dev/agent-local`: `GET /api/v1/agent/open`. Mounted on the machine's
> own door (`127.0.0.1`, or `localhost` when netget served it) by `session/useLocalClaim.js` through this.gui's QR.me in namespace
> mode (`Cleaker identityConnect / onNamespaceChange / standing`, this.gui after 4.2.1, unreleased); the agent is
> `VITE_IDENTITY_AGENT_ORIGIN` / `window.__NETGET_IDENTITY_AGENT__`, default `https://cleaker.me/`, never this door's origin.
> Tests: `tests/me-proof-v2.test.ts`, `tests/gateway-local-claim.test.ts`, `tests/connect-local-runtimes.test.ts`, `tests/gateway-local-root.test.ts`.

> **2026-12-16 — root/ on the machine's door.** After the agent-signed standing says **owner** (or the explicit grant
> `gateway:control:runtimes-read`), `session/LocalRootPanel.jsx` shows three things, never mixed:
> * **Runtimes locales** — this installation's monads (its CLI registry, `MONADS_HOME` or `~/.monad/monads`), each with the root it
>   was started with and its status, from `GET /connect/local-runtimes` (`Auth/connectLocalRuntimes.ts`, `runtime/localRuntimes.ts`).
>   That route verifies the agent's me-proof/2 exactly like `/connect/check-auth`, then requires the gateway's owner or the grant:
>   no proof is 401 from any address (nginx forwards public doors over loopback, so loopback proves nothing), a verified
>   non-owner is 403 `NOT_INSTALLATION_AUTHORITY` — a branch claim (`ana.localhost`) or an admin without the grant included.
>   It answers loopback endpoints only, no record paths, no discovery; a door (`netget.site`) is a root only if a record was
>   started with it; the hostname names (`<host>`, `<host>.local`) come back as derived aliases of localhost, `creatable: false`.
>   `/.mesh/monads` is not used: it merges this registry with the kernel index and what was only heard of.
> * **Usuarios bajo este root** — the selected root's branches `<username>.<root>`, from its monad's public directory.
> * **Crear namespace (solo CLI en este corte)** — the exact `monads start <name> --namespace <ns>` and its requirements (shell
>   access, a separate process, a root frozen at boot). The page runs nothing; derived aliases, `localhost` and roots already
>   running here are refused in words (`createRootPreview`). Signed `monad.create` stays a later design (monad-control-orders.md).
> The root is the gateway's monad's, not a constant: `/setup/challenge` answers `root`, and the page refuses in words
> (`explainClaimError`) when it is not the one typed. The machine is the root: in the newer monad a new monad defaults to
> `localhost`, and the hostname is a name derived from it (still its own: `alice.<hostname>` keeps claim, keychain, surface and
> gateway). A monad.ai ≤ 3.0.2 started without ME_NAMESPACE serves its hostname, so `<username>.localhost` is not its own there.
> The move is rehearsed on a disposable monad by `npm run test:reroot-rehearsal` (`tests/monad-reroot-rehearsal.test.ts`).

> **2026-12-15 — the panel is gone.** `NETGET_DOCUMENT`, `offerGatewayDocument`, `DoorRouter` and the panel's pages
> (Dashboard, Domains, Logs, Machine, Monad, Apps, Terms, Privacy) were removed from `frontend_local`. Every door, `127.0.0.1`
> included, now mounts `<Cleaker>` in namespace mode with nothing over it (the bare QR.me landing); `/netget` on a
> namespace's origin stays a pointer to the machine's own door. What follows describes the earlier design.

The front end used to be two apps chosen by the hostname (`session/providerBoot.js` `frontendRole`): a namespace's own hosts
(cleaker.me, www, a handle) got a bare `Namespace` landing, every other host (netget.site, localhost) got the `<Cleaker>` shell with
netget's document. Same bundle, different sidebar: Monad existed on localhost and not on cleaker.me. A first fix mounted one shell but
still composed TWO documents by door, so an administrator could not reach Domains from the namespace door.

## The rule

> The document declares what the app **offers**; the **selected link** and the permissions it grants decide what a person can **use**.

* `App.jsx` mounts `<Cleaker>` once, with ONE document (`NETGET_DOCUMENT`, `session/entryContext.js`). The address contributes
  **context** only: which namespace the monad or the gateway declared and where it is reached, and how the door presents itself
  (rail icons it leaves out, the node its position label points at). `frontendRole` and its test are unchanged; `local.host` is a
  different surface (HostSurface), not a composition of this app.
* Each part declares what it needs, on the link **and** on the page behind its route:

  | part | `requires` | meaning |
  |---|---|---|
  | Monad, Dashboard, Apps, Terms, Privacy | nothing | public information; the shell dims what needs a layer that is off (`needs`) |
  | Domains | `{ capability: 'gateway:admin' }` | this netget recognizes the identity signed in through the selected link as owner/administrator (a signed `/check-auth`), or a gateway in the list accepts the admin session stored for it |
  | Logs | `{ capability: 'gateway:logs' }` | the **selected** gateway is this netget, and it granted that identity the explicit scope `gateway:control:logs-read` (`lua/handlers/logs.lua` has no owner bypass) |

* The shell (this.gui, `typedocs/Declarative-Requirements.md`) calls one resolver per capability with the **selected link**, the **session
  through it** and an app scope (`session/gatewayCapabilities.js`; the scope is "which gateway is selected, and which admin sessions are
  stored", `gatewayScope`). Fail closed; results belong to (link, identity, scope); a late answer for another key is dropped. The GUI never
  learns what `gateway:admin` means, and the gateway still authorizes every request.
* Why Domains does not follow the selected gateway: the gateway selector lives **inside** that screen. Hiding the screen because the
  selected gateway refuses you would leave no way back (to select this netget, or to paste a session). So Domains is the console
  (offered to whoever administers this netget or holds an accepted session for any listed gateway), and what it may do is decided inside
  it, per selected gateway and its own session, as before. Logs has no selector and does follow the selection.
* Logs now sends the credentials of the **selected gateway** (`utils/gatewayFetch.js`, `session/useGatewayFetch.js`): this netget is asked
  with the signed proof of the identity signed in through the selected link (what nginx's `/logs` asks for); a gateway that was added, with
  its own admin session as a bearer token at its own origin. The shell's identity is never signed for another gateway and one gateway's
  token never goes to another.

## What was verified

* `tests/entry-composition.test.ts`, `tests/gateway-capabilities.test.ts`, `tests/gateway-fetch.test.ts`, `tests/gateway-standing.test.ts` (and, in the GUI,
  `tests/capabilities.test.ts` + `tests/integration/capabilities.browser.test.mjs`: real shell, real Chromium, two links, identity and scope
  changes, late answers).
* Disposable gateway (its own OpenResty, backend and monad), real Chromium, identities registered and signed in through the real forms
  (30 conditions on one gateway, plus 11 with two links): signed in is not administrator (no Domains/Logs); owner without the logs-read grant gets Domains but not Logs; with the grant,
  both, and Logs sends `X-Me-Proof` and the gateway answers 200; selecting another gateway (no session for it) takes Logs away and keeps Domains,
  selecting this netget brings it back; **an administrator reaches Domains and Logs from the namespace door**; a different identity through the
  same door is not enabled by her grant; recognized-but-not-administrator is still neither; typing `/domains` does not render it.

* **Two real links of the shell, together, in netget** (real gateway and monad; link A = the root `localhost`, link B = the handle
  `bz.localhost`, each with its own session; 11 conditions): A (administrator) is offered Domains and Logs; selecting B with nobody signed in
  through it hides them and asks the gateway nothing; signing in through B keeps them hidden, and the gateway receives the real question,
  signed by B's identity, and does not recognize it; selecting A again finds its session still open and they return; B again hides them.
* The recorrido scripts (rig, claims writer, the two journeys) are kept outside `/tmp`, in `(kept outside the repo)`.

## Integration candidate

Order: the GUI first (netget needs its new API), then netget. Nothing below is applied.

| | branch | contents | version to decide |
|---|---|---|---|
| this.gui | `feat/declarative-capabilities` (on `main`, fast-forward) | declarative `requires`, `capabilities`/`capabilityScope`, `useGuiCapability`; additive, nothing existing changes | additive: a minor (4.3.0) by the CHANGELOG's own precedent |
| netget | `feat/one-entry-composition` (on `main`, fast-forward) | one entry, one document, resolvers, Logs credentials, identity row on Domains | a minor (2.8.0), with `this.gui` raised to the GUI version that carries the API (`^4.3.0`) |

* Not in the candidate on purpose: the builder and the component library (they would consume this same contract), minting the admin session
  from the shell's identity, Logs for a gateway that was added.
* Reaching cleaker.me needs a new release (netget front end + the GUI dist) and a VM activation: separate go.

## Known, not changed here

* A grant given while a page is open is picked up when the key changes (sign in again, or select another gateway / store a session): the shell
  does not poll.
* The Domains screen's write gate (`/add-domain` & co.) accepts an admin SESSION with `gateway:write` (a bearer token), not the shell's signed
  proof. So the permission block now says both facts instead of contradicting the "Unlocked" chip: a row **Esta identidad** (what this netget
  answers to the signed `/check-auth`: owner / administrator / recognized / not recognized; `utils/identityStanding.js`) and, for an
  administrator with no session stored, what is missing to write. Letting the shell's identity mint that session (the existing
  `/admin-session` challenge, signed with the identity's keychain key) is the way to remove the extra step; it is not done here.
* "Conectar la primera puerta" is enabled for a non-administrator on an empty list (the server refuses the write).
* The `url` item (globe) used to show on cleaker.me; it is hidden now, as it already was on the gateway doors.
* Logs for a gateway that was added are not offered: nginx's `/logs` accepts only this machine's own signed proof, not a bearer token.
* `eslint` reports four errors in code that was already there (App.jsx `wrapped` display-name, Logs `_log`, DoorRouter props, gatewayProbe `json`).
