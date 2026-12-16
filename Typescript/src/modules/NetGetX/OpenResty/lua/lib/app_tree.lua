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
--   anything else (not an app of the tree, the API down, a malformed answer): returns false, and the handler goes on
--   exactly as it did before (the root's monad, the registry of processes).
--
-- The answer is checked here again: a file is a relative path with no `..` segment, a redirect stays on this origin.
local cjson = require "cjson.safe"

local M = {}

local function is_app_path(uri)
  return uri:match("^/apps/[^/]+") ~= nil or uri:match("^/sites/[^/]+") ~= nil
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

  local res = ngx.location.capture("/__netget_app_resolve", {
    method = ngx.HTTP_GET,
    args = { u = ngx.var.request_uri, m = method },
  })
  if not res or res.status ~= 200 then return false end
  local d = cjson.decode(res.body or "")
  if type(d) ~= "table" then return false end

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
  return false
end

return M
