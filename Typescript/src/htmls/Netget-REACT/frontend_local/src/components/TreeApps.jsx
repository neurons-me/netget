// TreeApps -- the apps this gateway's tree declares (docs/AppsInTheTree.md), read from GET /apps-tree.
// The registry (GatewayDashboard above it) says which processes are running; this says what the owner DECLARED:
// a site or a service, which release is live, whose it is, which domains point at it, and why one is not served.
import { useCallback, useEffect, useState } from 'react';
import { Alert, Box, Chip, Stack, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material';
import { useRegisterGuiNode } from 'this.gui';
import { appState } from './treeAppsState.js';

const REASONS = {
  NOT_DECLARED: 'the root approved it, but its owner has not declared it',
  CONFIG_CHANGED: 'its owner changed the entry kind after the root approved it',
  INVALID_RECORD: 'the record is not valid',
  ROOT_DECLARES_IT: 'the root has its own app of this name',
  REMOVED: 'removed',
};

export default function TreeApps({ endpoint = '/apps-tree', pollMs = 10000 }) {
  useRegisterGuiNode('Home.treeApps', 'TreeApps');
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

  const apps = data?.apps ?? [];
  const notServed = data?.notServed ?? [];
  return (
    <Box data-gui-node-id="Home.treeApps" data-gui-component="TreeApps" sx={{ mt: 4 }}>
      <Typography variant="h6">Apps in the tree</Typography>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
        What {data?.root ? <b>{data.root}</b> : 'this namespace'} declares in <code>netget.apps</code>: each app, its live
        release, and the domains that point at it.
      </Typography>
      {error && <Alert severity="error">Could not read the apps from the tree: {error}</Alert>}
      {!error && data && apps.length === 0 && notServed.length === 0 && (
        <Typography variant="body2" color="text.secondary">No apps declared yet.</Typography>
      )}
      {apps.length > 0 && (
        <Table size="small" aria-label="Apps in the tree">
          <TableHead>
            <TableRow>
              <TableCell>App</TableCell>
              <TableCell>Entry</TableCell>
              <TableCell>Release</TableCell>
              <TableCell>State</TableCell>
              <TableCell>Owner</TableCell>
              <TableCell>Domains</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {apps.map((app) => {
              const state = appState(app);
              return (
                <TableRow key={app.name} data-app={app.name}>
                  <TableCell>
                    <Typography variant="body2">{app.title || app.name}</Typography>
                    {app.title && app.title !== app.name && <Typography variant="caption" color="text.secondary">{app.name}</Typography>}
                  </TableCell>
                  <TableCell>{app.entry}</TableCell>
                  <TableCell><code>{app.release || '—'}</code></TableCell>
                  <TableCell><Chip size="small" label={state.label} color={state.color} /></TableCell>
                  <TableCell>{app.source === 'root' ? `${app.owner} (root)` : app.owner}</TableCell>
                  <TableCell>
                    {app.domains.length === 0
                      ? <Typography variant="caption" color="text.secondary">none</Typography>
                      : <Stack direction="row" spacing={0.5} flexWrap="wrap">{app.domains.map((d) => <Chip key={d} size="small" variant="outlined" label={d} />)}</Stack>}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
      {notServed.length > 0 && (
        <Box sx={{ mt: 2 }}>
          <Typography variant="subtitle2">Not served</Typography>
          {notServed.map((n) => (
            <Typography key={`${n.owner}:${n.name}`} variant="body2" color="text.secondary" data-not-served={n.name}>
              <b>{n.name}</b>{n.owner ? ` (${n.owner})` : ''}: {REASONS[n.reason] || n.reason}{n.detail ? ` — ${n.detail}` : ''}
            </Typography>
          ))}
        </Box>
      )}
    </Box>
  );
}
