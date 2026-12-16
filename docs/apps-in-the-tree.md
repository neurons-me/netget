---
layout: gui-doc
title: "Apps in the tree"
description: "One namespace, explicit app selection: root apps, a user's own apps, inheritance, door reservations, and the isolation still to build."
image: https://neurons-me.github.io/netget/assets/netget-og.png
mepath:
  - text: Docs
    url: https://neurons-me.github.io/netget/docs/
crumb: Apps in the tree
scripts:
  - /assets/app-model/app-model.js?v=1
---

# Apps in the tree

> Declare an app in your space. Let netget select its owner and release. A failure must not silently put someone else's app in its place.

**Local implementation · 2026-12-15.** Selection, containment, unavailable responses and admin-door reservations are implemented in the local netget commit `ff40c3c`. They are not evidence of a production deployment. Browser-origin isolation and a clean npm installation remain open.

## One name, two perspectives

| Open | What netget selects |
| --- | --- |
| `http://localhost/apps/wiki/` | The root's own `wiki`, unless that admin name is reserved by a door |
| `http://ana.localhost/apps/wiki/` | Ana's own `wiki`, otherwise the root's explicitly inheritable `wiki` |

`ana.localhost` is a user branch. `wiki` is an app path, not another user. A port is transport; changing it does not redefine the app. This does not prove that two servers have the same tree or authority: see [NRP rules 1–2](https://neurons-me.github.io/NRP/v.0.3.0.html#0-sacred-rules).

Here are the stored records, written as a sketch rather than an executable write API:

```text
namespace localhost
  netget.apps.wiki = { entry: "static", release: "w1", inherit: true }

namespace ana.localhost
  netget.apps.wiki = { entry: "static", release: "a1" }
```

The declaration chooses a release. Its files must also exist on the serving machine. Declaring a record does not upload files, grant permissions or synchronize machines.

## Try the overlay

Change Ana's record and the root's inheritance flag. The result and the reason update together.

<div class="doc-svg" markdown="0">
  <netget-app-demo mode="overlay">
    <p><strong>Static example:</strong> root wiki w1 is inheritable; Ana has no wiki record → Ana sees root wiki w1. If Ana declares a valid a1, she sees a1. An invalid declaration refuses the name; null restores inheritance.</p>
  </netget-app-demo>
</div>

This is a small educational model running entirely in your browser. It contacts no gateway, starts no monad and signs no writes. It illustrates file-app selection, not authentication or the full production resolver.

## The four cases that matter

| Ana's declaration | Root `inherit` | Ana's result |
| --- | --- | --- |
| No record, or `null` | `true` | Root `wiki`, still owned by the root |
| Valid own file app | Either | Ana's own release |
| Invalid own record | `true` | Refused; the invalid record still covers the name |
| No record | Absent or `false` | No inherited app |

**Removing is not disabling.** Today `null` removes Ana's override and may reveal the root's app again. An explicit “disable for me” state is proposed, not implemented. An invalid record is not a supported substitute for that action.

**Inheriting is not ownership or private-data access.** The root owns the inherited code. Selecting it grants no access to Ana's secrets. An app opening data in Ana's context still needs the applicable read or write authority; automatic per-app private-data permissions are not supplied by this overlay.

## Process apps need an approval

The file kinds are `static` and `dist`. The process kinds are `server` and `vite`.

For a user's process app, the root's `netget.appHosting[name]` must name that owner and match the approval hash. The current hash covers **the entry kind only**, after normalization. It does not commit the files, release, title or full execution configuration. The approval is keyed by app name: one owner per name per root.

Selection does not prove a process is alive or establish the still-open binding between its declaration and a particular executor. The private browser-to-`.me` capability bridge described below is also separate work.

## A door is not an announcement

On the **admin block** (`localhost` and `127.0.0.1`), `/apps/<name>` also hosts monad doors. The gateway's own configured door and entries in its capability-controlled monad catalog reserve names before tree selection. A heartbeat in `apps.json` reserves nothing.

| Admin request | Decision |
| --- | --- |
| Name reserved by an authorized door | That door handles it with the tree backend up or down; a stopped door may itself be unavailable |
| No reservation, tree readable | The tree decides; a confirmed non-tree name may continue to legacy routing |
| Tree must decide but cannot be read | `503`, `X-NetGet-App: unavailable` |
| Existing catalog cannot be read or parsed | `503 reservations-unknown`; never assume the name is free |
| Tree app collides with a reservation | The panel marks `adminDoorConflict` |

`ana.localhost/apps/wiki/` is always a tree route, not an admin-door reservation. `/sites/<name>` has no door reservations. IP literals are outside tree address resolution, so an unreserved IP route retains its separate routing behavior; it does not become a user tree.

The catalog currently reserves a name for the whole admin block, not for an individual owner inside the catalog. Registration, namespace claims and authority are different concepts.

## A release belongs to its owner

```text
sites/wiki/w1/                         root app; also used when inherited
sites/@ana.localhost/wiki/a1/          Ana's own app
```

The local implementation refuses missing releases and symlinked components below the trusted sites directory. OpenResty checks symlinks again when opening files. The development publisher stages a complete release and renames it into place with read-only permissions.

Read-only protects against accidental edits. It does not make files immutable against their owner or the system administrator. The Node development front still has a check/open interval; it is not the production nginx file-opening mechanism.

## Proposed: isolate execution without renaming the app

**Design proposal, not a current guarantee.** Today an app can share a browser origin with the panel or a user's session. Do not treat the tree overlay as safe isolation for untrusted app code.

The current boundaries are different on the two hosts:

- `localhost/apps/wiki/` shares the admin panel's origin and can access browser-held credentials available to JavaScript in that origin. Whether a particular operation also needs a signed proof depends on its API.
- `ana.localhost/apps/wiki/` already has a different origin from the `localhost` panel, assuming the same scheme and port. It shares **Ana's** origin with her other apps and namespace page, including any browser storage or sessions kept there.

The recommendation is a separate execution origin for each app and user context. A trusted netget view could keep `ana.localhost/apps/wiki/` in the address bar while framing isolated app code. The additional host would be transport, not a new namespace or claim. Those execution hosts need resolution and certificates configured by the installation; they are not currently installed by this model.

A smaller first milestone is moving root app code out of the panel origin and checking that user origins expose no reusable privileged session. That reduces the immediate credential risk but does not establish isolation between Ana's apps or protect their shared storage. With separate hosts, panel cookies must be host-only (no `Domain` attribute); ports alone do not isolate cookies.

The app would request narrowly authorized `.me` operations through a checked channel. It would receive neither the panel's token nor a general signing key. This needs an explicit permission contract, API enforcement and browser tests before activation; the illustration above does not implement it.

## Which layer owns what?

| Layer | Responsibility |
| --- | --- |
| `.me` | Tree values and kernel projection; no hardcoded app dictionary |
| monad | Read disclosure and destination write authorization, including applicable claims or grants |
| netget | App overlay, door reservations, release selection and HTTP serving |
| NRP | Namespace meaning, execution selectors and transport distinction |

Continue with [universes, laws and verification](./app-model-verification.html), [signed gateway capabilities](./signed-gateway-capabilities.html), or [monad documentation](https://neurons-me.github.io/monad/docs/). Implementation notes: [AppsInTheTree.md](https://github.com/neurons-me/netget/blob/main/Typescript/docs/AppsInTheTree.md). The public main branch may lag the local commit identified above.
