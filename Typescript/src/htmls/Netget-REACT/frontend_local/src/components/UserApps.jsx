// UserApps -- the root's users and their apps (docs/AppsInTheTree.md, step 6), read from GET /apps-users.
// For each user the root's directory lists: the apps of its own (in its own branch, signed by its key), the root's apps
// it inherits, and what is not served and why. Each app opens where it answers: <handle>.<root>/apps/<name>/.
import { useCallback, useEffect, useState } from 'react';
import { Alert, Box, Chip, Link, Stack, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material';
import { useRegisterGuiNode } from 'this.gui';
import { appState, userAppUrl, NOT_SERVED_REASONS } from './treeAppsState.js';

export default function UserApps({ endpoint = '/apps-users', pollMs = 10000 }) {
  useRegisterGuiNode('Home.userApps', 'UserApps');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(async () => {
    try {
      const res = await fetch(endpoint, { cache: 'no-store', credentials: 'same-origin', headers: { accept: 'application/json' } });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.success) throw new Error(body?.error || `HTTP ${res.status}`);
      setData(body);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [endpoint]);
  useEffect(() => {
    load();
    const t = setInterval(load, pollMs);
    return () => clearInterval(t);
  }, [load, pollMs]);

  const users = data?.users ?? [];
  return (
    <Box data-gui-node-id="Home.userApps" data-gui-component="UserApps" sx={{ mt: 4 }}>
      <Typography variant="h6">Apps by user</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        The users of {data?.root ? <b>{data.root}</b> : 'this namespace'}: what each one publishes in its own branch, and
        what it inherits from the root{data?.inheritable?.length ? <> ({data.inheritable.join(', ')})</> : null}.
      </Typography>
      {error && <Alert severity="error">Could not read the users or their apps: {error}</Alert>}
      {!error && data && users.length === 0 && (
        <Typography variant="body2" color="text.secondary">No user has apps of its own yet.</Typography>
      )}
      {users.length > 0 && (
        <Table size="small" aria-label="Apps by user">
          <TableHead>
            <TableRow>
              <TableCell>User</TableCell>
              <TableCell>Own apps</TableCell>
              <TableCell>Inherits</TableCell>
              <TableCell>Not served</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {users.map((u) => (
              <TableRow key={u.owner} data-user={u.owner}>
                <TableCell><code>{u.owner}</code>{u.error && <Typography variant="caption" color="error" display="block">{u.error}</Typography>}</TableCell>
                <TableCell>
                  <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap>
                    {u.own.length === 0 && <Typography variant="caption" color="text.secondary">none</Typography>}
                    {u.own.map((a) => {
                      const state = appState(a);
                      const label = `${a.title || a.name}${state.label === 'live' ? '' : ` · ${state.label}`}`;
                      return state.label === 'live'
                        ? <Chip key={a.name} size="small" color="success" variant="outlined" label={label} component={Link} clickable
                            href={userAppUrl(u.owner, a.path)} target="_blank" rel="noopener" data-user-app={a.name} />
                        : <Chip key={a.name} size="small" color={state.color} variant="outlined" label={label} data-user-app={a.name} />;
                    })}
                  </Stack>
                </TableCell>
                <TableCell>
                  {u.inherited.length === 0
                    ? <Typography variant="caption" color="text.secondary">nothing</Typography>
                    : <Typography variant="body2">{u.inherited.join(', ')}</Typography>}
                </TableCell>
                <TableCell>
                  {u.notServed.length === 0
                    ? <Typography variant="caption" color="text.secondary">—</Typography>
                    : u.notServed.map((n) => (
                      <Typography key={`${n.owner}:${n.name}`} variant="caption" display="block" color="text.secondary" data-user-not-served={n.name}>
                        <b>{n.name}</b>{n.owner !== u.owner ? ` (${n.owner})` : ''}: {NOT_SERVED_REASONS[n.reason] || n.reason}
                      </Typography>
                    ))}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {data && data.withoutApps > 0 && (
        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 1 }}>
          {data.withoutApps} more {data.withoutApps === 1 ? 'user has' : 'users have'} no apps of their own.
        </Typography>
      )}
    </Box>
  );
}
