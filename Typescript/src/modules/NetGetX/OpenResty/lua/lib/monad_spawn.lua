-- monad_spawn.lua -- when the /apps/<name>/ and /monads/<name>/ door (handlers/monad_proxy.lua) may start a monad from
-- monad-catalog.json, and the exact shell line it runs. Pure functions (no ngx), so they are tested directly
-- (tests/monad-spawn-lua.test.ts).
--
-- A request through the proxy is a request from whoever connected. Starting a process is not something an anonymous
-- request may cause: before this, a monad that was not alive was spawned for ANY request, before the trust and exposure
-- gates ran, with the catalog's cwd pasted unquoted into the shell line. Now:
--   * only a LOOPBACK peer (ngx.var.remote_addr, the address that connected to nginx -- never X-Forwarded-For or any
--     other header; the gateway does not use the realip module) can cause a spawn;
--   * when the registry still has the app's last registration (stale, that is why it is not alive), the gates that
--     apply to it once alive are applied first: exposure.enabled / network.allowLoopback, and a guest-trust monad only
--     for /health and /status. A catalog entry carries no policy of its own (cmd, cwd, autoStart);
--   * cwd and the log path are single-quoted for the shell ("'" -> "'\''"); a cwd with NUL, CR or LF is refused. The
--     catalog's cmd is a shell command by definition (written only by a capability-gated, loopback-only upsert in
--     apps.lua) and is run as such.
-- Note: behind another reverse proxy on the same machine (a tunnel that connects from 127.0.0.1) every client looks
-- like loopback; such an installation must not rely on the address alone (the same caveat as lib/operator_access.lua).

local M = {}

function M.is_loopback_ip(ip)
  return ip == "127.0.0.1" or ip == "::1" or ip == "unix:"
end

--- The string as ONE shell word: single-quoted, each ' written as '\''.
function M.shell_quote(value)
  return "'" .. tostring(value):gsub("'", "'\\''") .. "'"
end

--- The shell line that starts the catalog entry, or nil, reason.
function M.spawn_command(entry, name, home, runtime_dir)
  if type(entry) ~= "table" then return nil, "no_catalog_entry" end
  local cmd = tostring(entry.cmd or "")
  if cmd == "" then return nil, "no_cmd" end
  home = tostring(home or "")
  local cwd = tostring(entry.cwd or home)
  if cwd:sub(1, 1) == "~" then cwd = home .. cwd:sub(2) end
  if cwd == "" then return nil, "no_cwd" end
  if cwd:find("[%z\r\n]") then return nil, "invalid_cwd" end
  local log = tostring(runtime_dir or "") .. "/" .. tostring(name or "") .. ".spawn.log"
  if log:find("[%z\r\n]") then return nil, "invalid_log_path" end
  return string.format("cd %s && %s >> %s 2>&1 &", M.shell_quote(cwd), cmd, M.shell_quote(log))
end

local function is_health_path(path)
  path = tostring(path or "")
  return path == "/health" or path == "/status" or path:match("^/health[/?]") ~= nil or path:match("^/status[/?]") ~= nil
end

--- May this request start the monad? true, or false, reason.
---   entry       the monad-catalog.json entry (or nil)
---   remote_addr ngx.var.remote_addr
---   last_known  the app's last registration in apps.json, even if no longer fresh (or nil)
---   path        the path the monad would see (the /apps/<name> mount taken off)
function M.may_spawn(entry, remote_addr, last_known, path)
  if type(entry) ~= "table" then return false, "no_catalog_entry" end
  if entry.autoStart == false then return false, "autostart_off" end
  if not M.is_loopback_ip(tostring(remote_addr or "")) then return false, "not_loopback" end
  if type(last_known) == "table" then
    if tostring(last_known.trust or "") == "guest" and not is_health_path(path) then return false, "guest_trust" end
    local exposure = type(last_known.exposure) == "table" and last_known.exposure or {}
    if exposure.enabled == false then return false, "exposure_disabled" end
    local network = type(exposure.network) == "table" and exposure.network or {}
    if network.allowLoopback == false then return false, "exposure_denies_loopback" end
  end
  return true
end

return M
