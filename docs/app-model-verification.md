---
layout: gui-doc
title: "App model — universes, laws and tests"
description: "What a generated app universe contains, how 2,000 worlds produced 80,000 decisions, and what those tests do and do not establish."
image: https://neurons-me.github.io/netget/assets/netget-og.png
mepath:
  - text: Docs
    url: https://neurons-me.github.io/netget/docs/
crumb: App model verification
scripts:
  - /assets/app-model/app-model.js?v=1
---

# App model — universes, laws and tests

> A universe is a small configuration, not a server. Generate many configurations, ask questions, and check the relationships that must always hold.

**Evidence dated 2026-12-15.** This page distinguishes the captured audit run, later operator-reported results, local implementation and proposed work. No result here certifies the public deployment or browser isolation.

## What is in a universe?

The test generator combines a root `localhost`, up to three users (`u1`, `u2`, `u3`), and five app names: `a`, `b`, `fulltrailer`, `wiki`, `x.y`.

For each world it varies missing records, `null`, valid file apps, invalid records, process apps, approvals for the right or wrong owner, inheritance flags and releases present or absent on disk. The fixture uses tiny files with contents such as `APP:root:wiki` so it can distinguish an owner's release.

## Inspect three miniature worlds

These are hand-written teaching fixtures of the same shape, **not saved random worlds from the 80,000-decision run**. Each uses only `wiki` so you can see the rule without a large JSON dump.

<div class="doc-svg" markdown="0">
  <netget-app-demo mode="worlds">
    <p><strong>World 1:</strong> root wiki is inheritable; u1 has no record, u2 has its own release, u3 has an invalid record. Results: inherited, own, refused.</p>
    <p><strong>World 2:</strong> u2 removes its record with null and returns to inheritance.</p>
    <p><strong>World 3:</strong> inheritance is off; users without a valid own app receive no inherited wiki.</p>
  </netget-app-demo>
</div>

The interactive view is an educational model, not the Node test harness. It makes no network requests and does not run 80,000 tests in the browser.

## One world, several expectations

```yaml
root: localhost
root_apps:
  wiki: { entry: static, release: ok, inherit: true }
users:
  u1: {}
  u2:
    wiki: { entry: static, release: ok }
  u3:
    wiki: { entry: static } # Invalid: no release.
```

| Request | Expected selection |
| --- | --- |
| `GET localhost/apps/wiki/` | Root wiki |
| `GET u1.localhost/apps/wiki/` | Root wiki, inherited |
| `GET u2.localhost/apps/wiki/` | u2's own wiki |
| `GET u3.localhost/apps/wiki/` | Refused; no silent inheritance |

Then the harness changes something and checks what must stay the same: reverse the key order, alter another user's branch, remove one record or change an approval. These are properties of the model, rather than a list of expected screenshots.

## The captured audit run: 2,000 × 40

**Measured by the audit, on an earlier source snapshot:** base HEAD `27eeeef` plus then-uncommitted app changes. Seed `20261215`; Node `24.13.1`; 2,000 generated worlds; 40 primary request decisions per world; **80,000 decisions; exit 0**. Additional assertions and transformed requests were checked too.

| Decision in that earlier run | Count |
| --- | ---: |
| `fallback` — outside this mechanism or continuing to previous routing | 66,603 |
| `refused` | 8,370 |
| `redirect` | 1,772 |
| `file` | 3,255 |
| **Total** | **80,000** |

The runner reported **2.068 seconds**. This is the duration of a synthetic logic/temporary-filesystem test, not HTTP throughput, concurrent capacity or a production latency measurement. The sources were copied; dependencies were linked from the checkout. It was not a clean npm installation.

The snapshot predates the `unavailable` result, door-reservation corrections and the independent validation model in `ff40c3c`. The old model reused implementation validation/hash helpers. Its passing counts **do not validate those later changes or independently validate the old record validator**.

The large fallback count reflects the generator: it includes foreign hosts, IP literals, paths outside apps and other methods. It is not a measured production traffic mix. The run log and machine-specific manifest remain audit artifacts; this page preserves their summary rather than implying a live dashboard.

## What the current tests check

The following coverage is present in local source `ff40c3c`. Presence is distinguished from an execution result.

| Test family | What it checks | What it does not prove |
| --- | --- | --- |
| L1–L5 | Own/inherited composition; invalid records cover; null removes an override | Browser session isolation |
| L6–L9, L8b | Other-user non-interference, locality, one-level inheritance and order independence | Cross-host synchronized state |
| L10 | Process approval matches owner and normalized entry kind | Full executable configuration or file integrity |
| D1–D8 | Address decisions, methods, redirects, release selection and containment cases | Every filesystem race or platform |
| D9 | A governed app request with an unreadable tree is unavailable | The separate admin-door precedence, tested below |
| Validation and hash vectors | Independent validator/hash implementation; 20,000 generated records; fixed digests | An independently certified security proof |
| `apps-doors-openresty` | Admin reservations versus announcements, backend up/down, catalog errors and restart | A real remote mesh with verified surface claims |
| `apps-sites-symlinks-openresty` | nginx's file-opening restriction in a disposable fixture | Node development-front equivalence against arbitrary disk writers |

**D2 is local to one resolver:** changing a transport port or host case does not change that resolver's semantic selection. It does not establish that endpoints on different ports have identical content or authority.

The default algebra test uses **400 worlds × 40 primary requests = 16,000 decisions**. Its fixed seed lets a failure print a repeatable world and request. Repeated random cases are samples, not exhaustive enumeration.

## Mutations: checking whether the tests notice a bug

A mutation deliberately changes one rule in a disposable source copy. Examples: let an invalid own record expose the root app; ignore the approval's owner; replace an unavailable response with fallback. A useful test must reject the changed behavior.

The current runner first requires a clean baseline, then distinguishes a named law failure, assertion failure, invalid/compilation failure, environment failure and a missed mutation. A broken import is not a successful semantic detection. Source files in the shared checkout are not rewritten.

**Operator-reported after the corrections:** 16/16 mutations detected; the door test and previously red `door-entry-point` passed; the full suite passed on its second run. The first run failed because the `treeKeys` refactor reexported functions without importing them for local use; that defect was then corrected. These are reported results, not a fresh full-suite run by this documentation page.

The three operator-reported door mutations exercised through OpenResty are separate from these 16: remove the door check, treat unknown reservations as free, or let an announcement reserve a name. They must not be included in the 16/16 count.

The mutation list is deliberately selected. It does not mean that all possible defects have been tested. OpenResty tests can skip when its binary is absent; a skipped integration is not a verified platform.

## Focused rerun while writing these docs

**Executed separately on local source `ff40c3c`, 2026-12-15:** Node `24.13.1`, seed `20261215`, 2,000 worlds, 80,000 primary decisions, **exit 0**. Independent validation/hash checks over 20,000 generated records and D9 assertions are included in the algebra script. No gateway or monad was started. Sources were copied and dependencies linked from the checkout.

| Primary decision | Earlier audit snapshot | Current focused rerun |
| --- | ---: | ---: |
| `fallback` | 66,603 | 67,192 |
| `refused` | 8,370 | 8,274 |
| `redirect` | 1,772 | 1,583 |
| `file` | 3,255 | 2,951 |
| **Total** | **80,000** | **80,000** |

The current generator and checks differ from the earlier snapshot; the same seed does not imply identical cases across different generator versions. The current runner reported 2.853 seconds. Neither duration is a capacity benchmark. `unavailable` is checked through additional failing-reader assertions, not counted as a primary decision with the normal readable fixture.

Raw logs: [earlier audit](../assets/app-model/algebra-audit-20261215.txt), [current focused rerun](../assets/app-model/algebra-ff40c3c-20261215.txt). This rerun does not revalidate the full suite, mutations, OpenResty integrations or browser isolation.

## Reproduce in an isolated checkout

These are the existing Node commands, run from `netget/Typescript` with dependencies installed. Point data at a fresh disposable directory; do not use the real gateway's state. The OpenResty and full-suite runs should not overlap other rigs that need their test ports.

```bash
export NETGET_DATA_DIR="$(mktemp -d)"
export MONAD_NETGET_DISABLED=1
APP_ALGEBRA_SEED=20261215 APP_ALGEBRA_WORLDS=2000 node --import tsx tests/app-algebra.test.ts
node --import tsx tests/app-resolve.test.ts
node --import tsx tests/apps-doors-openresty.test.ts
node --import tsx tests/apps-sites-symlinks-openresty.test.ts
npm run test:apps:mutations
```

Record the source revision, dirty changes, Node/OpenResty versions, seed, counts, skips and real exit code. A wrapper's final `echo` must not replace the test command's exit status.

## Still proposed or unmeasured

- Per-app/per-user browser-origin isolation and a least-privilege `.me` bridge: design, not a tested current feature.
- Explicit “disable for me”: distinct from the implemented `null` behavior; not built.
- Clean installed-package startup: blocked by missing package files in the inspected npm dry-run.
- Sustained concurrent load, long-duration resource behavior, failure injection under load and a supported-platform matrix: not established by the serial algebra result.
- Verified cross-host authority and synchronization: not supplied by the apps overlay.

Follow the [apps model and interactive overlay](./apps-in-the-tree.html) or [monad documentation](https://neurons-me.github.io/monad/docs/) for runtime responsibilities. Source: [algebra tests](https://github.com/neurons-me/netget/blob/main/Typescript/tests/app-algebra.test.ts), [reference model](https://github.com/neurons-me/netget/blob/main/Typescript/tests/helpers/appAlgebra.ts), [mutation runner](https://github.com/neurons-me/netget/blob/main/Typescript/tests/app-algebra.mutations.ts), [door integration](https://github.com/neurons-me/netget/blob/main/Typescript/tests/apps-doors-openresty.test.ts). Public main may lag local `ff40c3c`.
