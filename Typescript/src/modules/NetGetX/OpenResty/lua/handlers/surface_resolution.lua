-- Slice 2: read-only report of what this netget knows about its own
-- network — see src/types/SurfaceResolution.ts for the documented
-- contract. Two distinct layers, not one flat domain list (see Slice 1's
-- WelcomeNetget.jsx fix for why conflating them was actively misleading):
--
--   entrypoints — doors into THIS netget's own resolver. Never monad-
--   resolved. localhost and 127.0.0.1 are listed only to a peer that is ON
--   this machine: for anyone else they name THEIR OWN machine, not this
--   server (a visitor on the LAN included), so presenting them as a way into
--   this netget would send them to the wrong place. The public main server
--   is listed only if one is configured. local.netget is NOT listed: that
--   alias was retired from the admin block (only localhost/127.0.0.1 answer
--   there), so listing it advertised a name that does not resolve.
--
-- The `surfaces` action (registered domains) read a sqlite store that no longer exists; domains live in the tree and
-- are listed by GET /domains. Removed 2026-12-16.
--
-- No writes, no monad, no .me kernel — see AGENTS.md Slice 2 scope.

local cjson = require "cjson.safe"

local function set_json()
  ngx.header["Content-Type"] = "application/json; charset=utf-8"
end

-- Is the peer a process on THIS machine? Loopback only: a peer on the LAN reaches this server by an address of its
-- own, and `localhost` on its side is its own machine.
local function is_loopback_peer()
  local ip = ngx.var.remote_addr or ""
  if ip == "::1" or ip == "unix:" then return true end
  return ip:match("^127%.%d+%.%d+%.%d+$") ~= nil
end

local function list_entrypoints()
  set_json()
  local entrypoints = {}
  if is_loopback_peer() then
    table.insert(entrypoints, { id = "localhost", host = "localhost", kind = "loopback", status = "local_only" })
    table.insert(entrypoints, { id = "127.0.0.1", host = "127.0.0.1", kind = "loopback", status = "local_only" })
  end

  -- _G.MAIN_SERVER_NAME is set once per worker in the main nginx.conf's
  -- init_worker_by_lua_block (see setNginxConfigFile.ts) and shared across
  -- every included server block in this worker's Lua VM — same mechanism
  -- @mesh_gateway_error already relies on for _G.render_gateway_status.
  local mainServerName = _G.MAIN_SERVER_NAME
  if mainServerName and mainServerName ~= "" then
    table.insert(entrypoints, {
      id = mainServerName,
      host = mainServerName,
      kind = "public",
      status = "active",
    })
  end

  -- An empty Lua table encodes as {} (an object); the answer's contract is a list, and a client that reads a non-list
  -- as "did not answer" would call a legitimately empty list unavailable.
  if #entrypoints == 0 then entrypoints = cjson.empty_array end
  ngx.say(cjson.encode({ success = true, entrypoints = entrypoints }))
end

local action = ngx.var.surface_resolution_action
if action == "entrypoints" then
  return list_entrypoints()
else
  set_json()
  ngx.status = 404
  ngx.say(cjson.encode({ error = "Unknown surface_resolution action" }))
end
