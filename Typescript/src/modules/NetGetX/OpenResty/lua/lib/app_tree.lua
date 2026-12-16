-- lib/app_tree.lua -- apps of the tree, by path (docs/AppsInTheTree.md, implementation step 5).
--
--   <root>/apps/<name>/...           the root's own app
--   <handle>.<root>/apps/<name>/...  what that user sees: its own app, else the root's app marked `inherit`
--
-- Called first by the handler of a block that turns it on (`set $netget_app_tree 1;`: the `*.localhost` block and the
-- admin block). It asks the gateway's API what the tree says (an internal subrequest to /__netget_app_resolve, which
-- proxies to GET /__netget/app-resolve with the request's Host and original URI) and:
--
--   file      serves that file of the live release (an internal location over sitesDir)
--   redirect  /apps/<name> -> /apps/<name>/ (308)
--   refused   the owner declared that name and it is not served: 404 with the reason, never another app in its place
--   fallback  the tree says the path is not one of its apps: returns false, and the handler goes on exactly as before
--             (the root's monad, the registry of processes)
--   anything else -- `unavailable`, the API down or slow, a malformed or unknown answer -- is 503 for this app path:
--   "could not decide" is never "not mine", and no other authority is asked in its place.
--
-- The answer is checked here again: a file is a relative path with no `..` segment, a redirect stays on this origin.
-- A file is opened under `disable_symlinks` (the internal location), whatever the answer says.
local cjson = require "cjson.safe"

local M = {}

local function is_app_path(uri)
  return uri:match("^/apps/[^/]+") ~= nil or uri:match("^/sites/[^/]+") ~= nil
end

local UNAVAILABLE = "the apps of this namespace are unavailable: the tree could not be read"

-- ── doors of this installation (src/runtime/appDoors.ts) ───────────────────────────────────────────────────────────
-- Admin block only ($netget_app_doors is set there, to the gateway's own monad): /apps/<name> whose name is a door
-- (that monad, or an entry of the signed monad catalog) is the door's, and the handler goes on to it without asking the
-- tree, whether or not the gateway's API is up. A catalog that exists but cannot be read: the reservations are unknown,
-- 503, never assumed free. A live announcement (apps.json) reserves nothing.
local function door_name(value)
  local text = tostring(value or ""):lower()
  text = text:gsub("[^a-z0-9%._%-]+", "-")
  text = text:gsub("^%-+", ""):gsub("%-+$", "")
  return text
end

local function data_dir()
  local env_dir = os.getenv("NETGET_DATA_DIR")
  if env_dir and env_dir ~= "" then return env_dir end
  if ngx.var.NETGET_DATA_DIR and ngx.var.NETGET_DATA_DIR ~= "" then return ngx.var.NETGET_DATA_DIR end
  return (os.getenv("HOME") or "") .. "/.get"
end

-- returns "door", "tree", or nil + why when the reservations cannot be known
local function door_or_tree(uri)
  local own = ngx.var.netget_app_doors
  if not own or own == "" then return "tree" end            -- not the admin block
  local raw_name = uri:match("^/apps/([^/]+)")
  if not raw_name then return "tree" end                    -- /sites/<name> has no doors
  local name = door_name(ngx.unescape_uri(raw_name))
  if name == "" then return "tree" end
  if name == own then return "door" end
  local f, open_err = io.open(data_dir() .. "/runtime/monad-catalog.json", "r")
  if not f then
    if open_err and open_err:find("No such file", 1, true) then return "tree" end
    return nil, "monad catalog unreadable: " .. tostring(open_err)
  end
  local raw = f:read("*a")
  f:close()
  if not raw then return nil, "monad catalog unreadable" end
  if raw:match("^%s*$") then return "tree" end
  local catalog = cjson.decode(raw)
  if type(catalog) ~= "table" then return nil, "monad catalog is not JSON" end
  for key, _ in pairs(catalog) do
    if door_name(key) == name then return "door" end
  end
  return "tree"
end

local function reservations_unknown(why)
  ngx.status = 503
  ngx.header["Content-Type"] = "text/plain; charset=utf-8"
  ngx.header["X-NetGet-App"] = "reservations-unknown"
  ngx.header["Retry-After"] = "2"
  ngx.log(ngx.WARN, "app_tree: ", why)
  ngx.say("the doors of this gateway are unknown: ", why)
  ngx.exit(503)
  return true
end

local function unavailable(why)
  ngx.status = 503
  ngx.header["Content-Type"] = "text/plain; charset=utf-8"
  ngx.header["X-NetGet-App"] = "unavailable"
  ngx.header["Retry-After"] = "2"
  if why then ngx.log(ngx.WARN, "app_tree: unavailable: ", why) end
  ngx.say(UNAVAILABLE)
  ngx.exit(503)
  return true
end

local function safe_relative(file)
  if type(file) ~= "string" or file == "" or file:sub(1, 1) == "/" or file:find("\\", 1, true) or file:find("%z") then
    return false
  end
  for segment in file:gmatch("[^/]+") do
    if segment == ".." or segment == "." then return false end
  end
  return file:find("//", 1, true) == nil
end

--- Serves the request when it is an app of the tree. Returns false when the handler should go on as before.
function M.handle()
  if ngx.var.netget_app_tree ~= "1" then return false end
  local method = ngx.req.get_method()
  if method ~= "GET" and method ~= "HEAD" then return false end
  if not is_app_path(ngx.var.uri or "") then return false end
  -- the machine address (an IP literal) is never a space of the tree (appAddress.ts MACHINE_ADDRESS): decided here by
  -- the grammar, without asking, so the registry of processes there keeps answering when the gateway's API is down
  local host = ngx.var.host or ""
  if host:match("^%d+%.%d+%.%d+%.%d+$") or host:find(":", 1, true) or host:sub(1, 1) == "[" then return false end
  local owner, why = door_or_tree(ngx.var.uri or "")
  if not owner then return reservations_unknown(why) end
  if owner == "door" then return false end

  local res = ngx.location.capture("/__netget_app_resolve", {
    method = ngx.HTTP_GET,
    args = { u = ngx.var.request_uri, m = method },
  })
  if not res or res.status ~= 200 then return unavailable("resolver answered " .. tostring(res and res.status)) end
  local d = cjson.decode(res.body or "")
  if type(d) ~= "table" then return unavailable("resolver answer is not JSON") end
  if d.kind == "fallback" then return false end

  if d.kind == "file" and safe_relative(d.file) then
    ngx.header["X-NetGet-App"] = "file"
    ngx.exec("/__netget_sites/" .. d.file)
    return true
  end
  if d.kind == "redirect" and type(d.location) == "string" and d.location:sub(1, 1) == "/" and d.location:sub(2, 2) ~= "/" then
    ngx.redirect(d.location, 308)
    return true
  end
  if d.kind == "refused" then
    ngx.status = 404
    ngx.header["Content-Type"] = "text/plain; charset=utf-8"
    ngx.header["X-NetGet-App"] = "refused; " .. tostring(d.reason or "")
    ngx.say("app ", tostring(d.name or ""), " of ", tostring(d.owner or ""), " is not served: ", tostring(d.reason or ""))
    ngx.exit(404)
    return true
  end
  -- `unavailable`, an unsafe file, an off-origin redirect, an unknown kind: never guess
  return unavailable("resolver answer: " .. tostring(d.kind) .. " " .. tostring(d.why or ""))
end

return M
