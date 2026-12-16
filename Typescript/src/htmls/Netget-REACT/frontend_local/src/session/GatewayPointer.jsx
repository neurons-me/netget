// The /netget pointer on a namespace's origin (localhost, cleaker.me, a handle): the gateway is not drawn here, it lives on the
// machine's own origin (127.0.0.1 on this Mac, the declared main server name on a VM). This page says so and leads there.
// It is a new navigation to another origin: an admin signs in there (the agent will carry that step later). GRO-50.
import { useEffect, useState } from 'react';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import Button from '@mui/material/Button';
import { machinePanelAddress } from './offerGatewayDocument.js';

function readDeclared(signal) {
  return fetch('/main-server-namespace', { cache: 'no-store', credentials: 'same-origin', signal })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
}

/** @param {{ namespace: string, declared?: object|null }} props  declared: what /main-server-namespace said, when the entry already asked. */
export default function GatewayPointer({ namespace, declared }) {
  const [said, setSaid] = useState(declared === undefined ? undefined : declared);
  useEffect(() => {
    if (said !== undefined) return undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    readDeclared(controller.signal).then((value) => { clearTimeout(timer); setSaid(value); });
    return () => { clearTimeout(timer); controller.abort(); };
  }, [said]);
  const loc = typeof window !== 'undefined' ? window.location : { hostname: '', protocol: 'http:', port: '' };
  const href = said === undefined ? null : machinePanelAddress({ declared: said, host: loc.hostname, protocol: loc.protocol, port: loc.port });
  return (
    <Box
      data-gui-component="NetgetPointer"
      sx={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', p: 3, boxSizing: 'border-box' }}
    >
      <Box sx={{ maxWidth: 520, textAlign: 'center' }}>
        <Typography variant="overline" sx={{ opacity: 0.7 }}>{namespace}/netget</Typography>
        <Typography variant="h5" sx={{ mt: 1, mb: 2 }}>The gateway of this namespace is on its machine</Typography>
        <Typography variant="body2" sx={{ mb: 3, opacity: 0.8 }}>
          /netget points at the machine&apos;s own door. Its gateway is not drawn on this address: it keeps its own
          origin, apart from the one where you sign in.
        </Typography>
        {href ? (
          <Button variant="contained" href={href} data-netget-pointer-target={href}>Open the gateway at {href.replace(/^https?:\/\//, '').replace(/\/$/, '')}</Button>
        ) : (
          <Typography variant="body2" sx={{ opacity: 0.7 }}>
            {said === undefined ? '…' : "The gateway is reached from the machine itself."}
          </Typography>
        )}
      </Box>
    </Box>
  );
}
