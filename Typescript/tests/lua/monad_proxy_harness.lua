-- Runs handlers/monad_proxy.lua against a stubbed ngx and prints ONE json line with what it decided.
--   resty monad_proxy_harness.lua <handler.lua> <data-dir> <monad-name>
-- <data-dir>/runtime/apps.json and monad-catalog.json are the inputs (NETGET_DATA_DIR must be <data-dir>).
-- HARNESS_REMOTE (default 127.0.0.1) is the peer address, HARNESS_TAIL the path after /apps/<name>, HARNESS_ACCEPT the
-- Accept header, HARNESS_XFF an X-Forwarded-For header (must change nothing). io.popen is replaced: the shell line the
-- handler would run is recorded as `popen`, nothing is executed.
local cjson = require "cjson.safe"
local handler, dir, name = arg[1], arg[2], arg[3]
local lua_root = handler:match("^(.*)/handlers/[^/]+$")
if lua_root then package.path = lua_root .. "/?.lua;" .. package.path end
local out = { body = {}, popen = cjson.null }
io.popen = function(cmd) out.popen = cmd; return { close = function() end } end
ngx = {
  var = setmetatable({
    monad_proxy_name = name, monad_proxy_tail = os.getenv("HARNESS_TAIL") or "/", uri = "/apps/" .. name .. (os.getenv("HARNESS_TAIL") or "/"),
    remote_addr = os.getenv("HARNESS_REMOTE") or "127.0.0.1", http_accept = os.getenv("HARNESS_ACCEPT") or "application/json",
    http_x_forwarded_for = os.getenv("HARNESS_XFF"), NETGET_DATA_DIR = dir, door_entry = os.getenv("HARNESS_DOOR_ENTRY") or "",
    door_status = "", monad_proxy_target = "",
  }, { __newindex = function(t, k, v) rawset(t, k, v) end }),
  header = {}, HTTP_SERVICE_UNAVAILABLE = 503, HTTP_NOT_FOUND = 404, HTTP_FORBIDDEN = 403,
  WARN = "WARN", ERR = "ERR", INFO = "INFO",
  log = function(level, ...) out.log = (out.log or "") .. table.concat({ ... }, "") .. "\n" end,
  now = function() return tonumber(os.getenv("HARNESS_NOW") or "2000") end,
  sleep = function() out.slept = (out.slept or 0) + 1 end,
  unescape_uri = function(s) return s end,
  say = function(...) for _, v in ipairs({ ... }) do table.insert(out.body, tostring(v)) end end,
  exit = function(code) out.exit = code; error({ __exit = true }) end,
  exec = function(location) out.exec = location; error({ __exit = true }) end,
  req = { set_uri = function(u) out.set_uri = u end, set_header = function() end, discard_body = function() end, get_method = function() return "GET" end },
}
local ok, err = pcall(dofile, handler)
if not ok and not (type(err) == "table" and err.__exit) then out.error = tostring(err) end
out.status = ngx.status
out.target = ngx.var.monad_proxy_target
out.json = cjson.decode(table.concat(out.body)) or cjson.null
out.body = nil
print(cjson.encode(out))
