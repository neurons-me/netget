// doorDenyRules.ts -- the door's defense in depth for the monad's control / bridge / bulk-read routes.
//
// These routes belong to the monad and must never be reachable through a public door:
//   /resolve, /__fetch, /__monads, /inspect, /claims/open, /api/v1/sync
// and no request may carry a `target` query parameter (the monad's ledger handler hands any truthy req.query.target to
// its bridge). The monad is being fixed on its own side; this is the gateway refusing them as well, so a regression
// there is not an exposure here. It replaces the temporary hand-applied P0 containment (an `include` at server level in
// every server block of the VM's netget_app.conf, 2026-12-03); the two `if` blocks are that rehearsed snippet, verbatim.
//
// Why at SERVER level, right after server_name, in EVERY server block the generators emit:
//   * a server-level `if` + `return` runs in the server-rewrite phase: before location selection, before every
//     location's rewrite_by_lua / access_by_lua, before the regex /apps/ and /monads/ locations. Location precedence
//     cannot bypass it, and internal redirects re-enter it. An http-level Lua hook is not an option: the locations
//     define their own Lua phases and would override it.
//   * $uri is already decoded and normalized (percent-decoding, //, /./, /../). `~*` is case-insensitive, as Express's
//     routing is.
//   * the optional /apps/<name> and /monads/<name> prefix exists because lua/handlers/monad_proxy.lua strips it with
//     ngx.req.set_uri(tail) before proxying, so /apps/x/resolve reaches the monad as /resolve.
//   * the match is the bare segment or a continuation that starts with a non-word character (/, ?, ;, .); /resolver,
//     /inspector and /claims/opener are not matched.
//   * `target` is matched anywhere in the query, empty or not, repeated, bracketed (target[]=, target[x]=, target%5B),
//     with any letter percent-encoded in either case. targets=, retarget= and a=target are not matched.
//   * the loopback-only admin blocks (localhost / 127.0.0.1, *.localhost) get it too: the Host header is chosen by the
//     client, so those blocks are reachable from outside with a forged Host.
//
// ONE definition, used for every server block, so it cannot drift per block. Rehearsed on a disposable OpenResty built
// from the VM config: 2295 cases, 0 leaks, 0 regressions (~/.get/evidence/p0-containment-2026-12/).

/** Monad control / bridge / bulk-read paths, optionally under the /apps/<name> or /monads/<name> mount. */
export const DOOR_DENY_URI_REGEX = String.raw`^(/(apps|monads)/[^/]+)?/(resolve|__fetch|__monads|inspect|claims/open|api/v1/sync)([^a-z0-9_-].*)?$`;

/** A `target` query parameter in any position and spelling (see the header). */
export const DOOR_DENY_ARGS_REGEX = String.raw`(^|&)(t|%[57]4)(a|%[46]1)(r|%[57]2)(g|%[46]7)(e|%[46]5)(t|%[57]4)(=|&|\[|%5b|$)`;

/** The first line of the block, used to find it in a generated configuration. */
export const DOOR_DENY_MARKER = '# netget door deny rules';

/**
 * The block to put at SERVER level, right after server_name, in every server block. `indent` is the indentation of the
 * server block's own directives (4 spaces in netget_app.conf, 8 in nginx.conf's http { server { } }).
 */
export function doorDenyRules(indent = '    '): string {
  const lines = [
    `${DOOR_DENY_MARKER} (doorDenyRules.ts): monad control/bridge routes and ?target= never pass a door.`,
    `if ($uri ~* "${DOOR_DENY_URI_REGEX}") {`,
    '    return 404;',
    '}',
    `if ($args ~* "${DOOR_DENY_ARGS_REGEX}") {`,
    '    return 404;',
    '}',
  ];
  return lines.map((line) => indent + line).join('\n');
}
