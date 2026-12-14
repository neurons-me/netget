/* eslint-disable react/prop-types */
// Domains.jsx — local.netget domain routing table
// Shows all registered domain → target routes.
// Allows adding and deleting entries.
// Changes bump domain-map.version so Nginx routing hot-reloads.

import { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { isRefusal, refusalMessage } from '../utils/adminAccess.js';
import GatewayBar from '../components/GatewayBar/GatewayBar.jsx';
import {
    LOCAL_ID, loadGateways, addGateway, removeGateway, selectedGatewayId, selectGateway, sessionFor, saveSession, gatewayRequest, scopeKey } from '../utils/gateways.js';
import { probeGateway } from '../utils/gatewayProbe.js';
import { identityStanding } from '../utils/identityStanding.js';
import {
    Box,
    Button,
    Card,
    CardContent,
    Chip,
    CircularProgress,
    Dialog,
    DialogActions,
    DialogContent,
    DialogTitle,
    IconButton,
    Table,
    TableBody,
    TableCell,
    TableContainer,
    TableHead,
    TableRow,
    TextField,
    Tooltip,
    Typography,
    Alert,
    Paper,
    Select,
    MenuItem,
    FormControl,
    InputLabel,
} from '@mui/material';
import {
    Add as AddIcon,
    Delete as DeleteIcon,
    Edit as EditIcon,
    Https as HttpsIcon,
    Lock as LockIcon,
    LockOpen as LockOpenIcon,
    Refresh as RefreshIcon,
    OpenInNew as OpenInNewIcon,
    SwapHoriz as SwapHorizIcon,
    LinkOff as LinkOffIcon,
    Cable as CableIcon,
} from '@mui/icons-material';
import { deriveCleakerNodeFromMe, fetchGatewayHostname, signedRequest } from 'this.gui/cleaker';
import { useRegisterGuiNode } from 'this.gui';
import { useOptionalSeedSessionContext } from 'this.gui/react';
import { domainWriter, domainRecord, writeDomain, removeDomain, refreshRouting, checkConnections, checkRoute } from '../utils/domainWrites.js';

// ─── API helpers ─────────────────────────────────────────────────────────────

// A non-JSON response (most often this dev server's own index.html, served
// for any path it doesn't recognize — see vite.config.js's proxy allowlist)
// makes a bare `res.json()` throw the raw "Unexpected token '<' ... is not
// valid JSON" browser parse error verbatim. That's the underlying failure
// mode, not this reporting it clearly — this names it instead.
async function parseJsonResponse(res) {
    const contentType = res.headers.get('content-type') || '';
    if (!contentType.includes('application/json')) {
        throw new Error(
            `Expected JSON from ${res.url}, got "${contentType || 'unknown content-type'}" ` +
            `(HTTP ${res.status}). This route may not be reachable from this server.`
        );
    }
    return res.json();
}

// The full record (target, TLS files) is only for an admin session; without one /domains answers with the public
// projection (domain, type, subdomain, tls). Every request below goes to the gateway the screen is looking at and carries
// THAT gateway's session (kept per gateway: utils/gateways.js) -- never another's.
function gwFetch(ctx, path, init = {}) {
    const request = gatewayRequest(ctx.gateway, path, init, ctx.token);
    return fetch(request.url, request.init);
}

async function fetchDomains(ctx) {
    const res = await gwFetch(ctx, '/domains', { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const data = await parseJsonResponse(res);
    return Array.isArray(data.domains) ? data.domains : [];
}

// Writes are signed by whoever is signed in, in the tree (utils/domainWrites.js): ctx.writer says who that is, or why
// nobody can write here. The root's own write is served once the routing table is rebuilt; a node's write is a
// declaration the root approves. The gateway's server writes no domain.
function writerOrThrow(ctx, row) {
    if (!ctx.writer || !ctx.writer.ok) throw new Error(ctx.writer?.message || 'No hay una sesión que pueda firmar aquí.');
    // A row a node holds (approved from that node) is changed in that node, by it; the root's own rows and old-store
    // rows by whoever holds the root (the monad refuses anyone else).
    const holder = row && row.source === 'node' ? String(row.owner || '').toLowerCase() : null;
    if (holder && holder !== ctx.writer.namespace) {
        throw new Error(`${row.domain} lo tiene ${holder}; tu sesión (${ctx.writer.namespace}) no lo cambia.`);
    }
    return ctx.writer;
}

async function afterSignedWrite(ctx, written) {
    if (written.where !== 'root') {
        return { declared: true, message: `Declarado en ${written.namespace}: tu sesión no tiene ${ctx.rootNamespace}. Se sirve cuando ${ctx.rootNamespace} lo apruebe.` };
    }
    try {
        await refreshRouting((path, init) => gwFetch(ctx, path, init));
    } catch (err) {
        // The write is done and signed; only the router's copy is behind. It catches up on the next sync.
        return { declared: false, message: `Guardado en el árbol. La tabla de rutas no se reconstruyó ahora (${err.message}); se actualiza en la próxima sincronización.` };
    }
    return { declared: false };
}

async function addDomain(ctx, { domain, target, type }) {
    const writer = writerOrThrow(ctx);
    const route = checkRoute(type, target);
    if (!route.ok) throw new Error(route.message);
    return afterSignedWrite(ctx, await writeDomain(writer, domain, domainRecord({ type: route.type, target: route.target })));
}

async function provisionCert(ctx, { domain, email }) {
    const res = await gwFetch(ctx, '/provision-cert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain, email }),
    });
    if (isRefusal(res)) throw new Error(refusalMessage('provision-cert', { domain }));
    const data = await parseJsonResponse(res);
    if (!res.ok) throw new Error(data.error ?? data.message ?? `${res.status}`);
    return data;
}

async function deleteDomain(ctx, row) {
    const writer = writerOrThrow(ctx, row);
    return afterSignedWrite(ctx, await removeDomain(writer, row.domain));
}

// Changes where a door points. The same record: its connections and identity stay as they are.
async function updateDomainRoute(ctx, { row, type, target }) {
    const writer = writerOrThrow(ctx, row);
    const route = checkRoute(type, target);
    if (!route.ok) throw new Error(route.message);
    return afterSignedWrite(ctx, await writeDomain(writer, row.domain, domainRecord({ type: route.type, target: route.target, connections: row.connections, identity: row.identity })));
}

// Declares the connections of a door: path prefixes served by the app's own server on another port (the door's main
// destination keeps answering everything else). The same route as the other fields of the door, replacing the list;
// the store's rules answer (reserved prefixes, ports, duplicates) and a list with a bad entry is refused as a whole.
async function updateDoorConnections(ctx, { row, connections }) {
    const writer = writerOrThrow(ctx, row);
    const checked = checkConnections(connections);
    if (!checked.ok) throw new Error(checked.message);
    await afterSignedWrite(ctx, await writeDomain(writer, row.domain, domainRecord({ type: row.type, target: row.target, connections: checked.connections, identity: row.identity })));
    return checked.connections;
}

// The apps registered with this gateway (live ones), to point a door at by name.
async function fetchApps(ctx) {
    const res = await gwFetch(ctx, '/apps', { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const data = await parseJsonResponse(res);
    return (Array.isArray(data.apps) ? data.apps : []).map((app) => ({
        name: String(app?.metadata?.monadName || String(app?.name || '').replace(/^monad:/, '')),
        port: app?.port,
    })).filter((app) => app.name);
}

// What each door is doing now (destination answers? certificate? applied?). Admin-only on the gateway. When it cannot
// be had the panel says "unknown": it never invents a state.
async function fetchStatuses(ctx) {
    const res = await gwFetch(ctx, '/domains/status', { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    const data = await parseJsonResponse(res);
    const byDomain = {};
    for (const entry of Array.isArray(data.statuses) ? data.statuses : []) byDomain[entry.domain] = entry;
    return byDomain;
}

// Capability-gated — requires an unlocked .me signing session. Whatever the
// server answers (200, 403 CAPABILITY_DENIED, 401, ...) is surfaced verbatim;
// this function does not interpret grants or decide anything on its own.
async function editDomainMetadata(session, domain, description) {
    const res = await signedRequest(session.node, session.hostname, '/domains/metadata', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain, description }),
    });
    if (isRefusal(res)) throw new Error(refusalMessage('domain-metadata'));
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const detail = data.error ?? `${res.status}`;
        throw new Error(data.required ? `${detail} — required: ${data.required}` : detail);
    }
    return data;
}

// ─── Domain table row ───────────────────────────────────────────────────────
// Extracted so it can call useRegisterGuiNode individually — hooks can't
// live inside domains.map() directly (same reasoning as WelcomeNetget.jsx's
// TerminalLine/PortChip/SurfaceRow). `row.semanticPath` comes straight from
// domainStore.ts's toDomainRecord() — already the real, fully-qualified
// kernel path (users.<owner>.domains.<key>), so Explain works against real
// data with zero owner/escaping logic duplicated here.
// What a door can point at (mirrors src/runtime/routeTargets.ts, which is the one the gateway enforces).
const DESTINATION_KINDS = [
    { kind: 'app', label: 'App registrada', type: 'server', hint: 'Una app registrada en este gateway: hereda su política de exposición y autorización.' },
    { kind: 'server', label: 'Servicio en un puerto', type: 'server', hint: 'Un servicio HTTP en host:puerto (esta máquina u otra de la red). Por TLS (https://) todavía no.' },
    { kind: 'static', label: 'Carpeta de archivos', type: 'static', hint: 'Una carpeta absoluta que tenga index.html.' },
    { kind: 'proxy', label: 'Superficie del monad', type: 'proxy', hint: 'La resuelve el monad de este gateway; sin destino.' },
];

function destinationOfRow(row) {
    const type = String(row?.type || 'proxy').toLowerCase();
    const target = String(row?.target || '');
    if (type === 'static') return { kind: 'static', app: '', hostport: '', folder: target };
    if (/^app:/i.test(target)) return { kind: 'app', app: target.slice(4), hostport: '', folder: '' };
    if (type === 'server' || target) return { kind: 'server', app: '', hostport: target, folder: '' };
    return { kind: 'proxy', app: '', hostport: '', folder: '' };
}

// -> { type, target } or { error }. The gateway checks it again: this only says what is missing before asking.
function destinationFields(dest) {
    if (dest.kind === 'app') return dest.app ? { type: 'server', target: `app:${dest.app}` } : { error: 'Elige una app.' };
    if (dest.kind === 'server') return dest.hostport.trim() ? { type: 'server', target: dest.hostport.trim() } : { error: 'Escribe host:puerto.' };
    if (dest.kind === 'static') return dest.folder.trim() ? { type: 'static', target: dest.folder.trim() } : { error: 'Escribe la ruta absoluta de la carpeta.' };
    return { type: 'proxy', target: '' };
}

function DestinationPicker({ value, onChange, apps, appsError }) {
    const kind = DESTINATION_KINDS.find((k) => k.kind === value.kind) || DESTINATION_KINDS[1];
    return (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }} data-gui-node-id="Domains.destinationPicker">
            <FormControl fullWidth size="small">
                <InputLabel>Destino</InputLabel>
                <Select label="Destino" value={value.kind} onChange={(e) => onChange({ ...value, kind: e.target.value })}>
                    {DESTINATION_KINDS.map((k) => <MenuItem key={k.kind} value={k.kind}>{k.label}</MenuItem>)}
                </Select>
            </FormControl>
            {value.kind === 'app' && (
                apps.length > 0 ? (
                    <FormControl fullWidth size="small">
                        <InputLabel>App</InputLabel>
                        <Select label="App" value={value.app} onChange={(e) => onChange({ ...value, app: e.target.value })}>
                            {apps.map((a) => <MenuItem key={a.name} value={a.name}>{a.name}</MenuItem>)}
                        </Select>
                    </FormControl>
                ) : (
                    <TextField
                        label="App"
                        placeholder="fulltrailer"
                        value={value.app}
                        onChange={(e) => onChange({ ...value, app: e.target.value.trim() })}
                        helperText={appsError
                            ? `No se pudo leer el registro de apps (${appsError}). Puedes escribir el nombre; el estado dirá si está viva.`
                            : 'No hay apps vivas registradas ahora. Puedes escribir el nombre; el estado dirá si está viva.'}
                        size="small"
                        fullWidth
                    />
                )
            )}
            {value.kind === 'server' && (
                <TextField label="Servicio" placeholder="127.0.0.1:4000" value={value.hostport}
                    onChange={(e) => onChange({ ...value, hostport: e.target.value })} size="small" fullWidth />
            )}
            {value.kind === 'static' && (
                <TextField label="Carpeta" placeholder="/Users/yo/mi-sitio/dist" value={value.folder}
                    onChange={(e) => onChange({ ...value, folder: e.target.value })} size="small" fullWidth />
            )}
            <Typography variant="caption" sx={{ opacity: 0.6 }}>{kind.hint}</Typography>
        </Box>
    );
}

// The chips that say what a door is doing. "Estado desconocido" is a state: it is shown when the gateway could not say.
function destinationChip(status) {
    if (!status) return { label: 'Estado desconocido', color: 'default', tip: 'El gateway no pudo decir el estado de esta puerta.' };
    const state = status.destination?.state;
    const tip = status.destination?.detail || '';
    if (state === 'ok') return { label: 'Responde', color: 'success', tip };
    if (state === 'down') return { label: 'No responde', color: 'error', tip };
    if (state === 'missing') return { label: 'Falta el destino', color: 'error', tip };
    return { label: 'Estado desconocido', color: 'default', tip: tip || 'No se pudo comprobar.' };
}

function DomainRow({ row, status, session, provisioning, deleting, hasPublicCert, onEdit, onProvision, onChangeDestination, onConnections, onDisconnect, canModify = true }) {
    const nodeId = `Domains.row.${row.domain}`;
    useRegisterGuiNode(nodeId, 'DomainRow', 'Domains.routesCard', { semanticPath: row.semanticPath });
    // Per-field registration — the row's own semanticPath points at the whole
    // record (no single scalar to explain there); each field's real value
    // lives one level deeper (`<record>.target`, `.type`, `.sslMode`), so
    // Explain only resolves to something meaningful when pointed at the
    // field itself, not the row as a whole.
    const targetNodeId = `${nodeId}.target`;
    const typeNodeId = `${nodeId}.type`;
    const sslNodeId = `${nodeId}.sslMode`;
    useRegisterGuiNode(targetNodeId, 'DomainField', nodeId, row.semanticPath ? { semanticPath: `${row.semanticPath}.target` } : undefined);
    useRegisterGuiNode(typeNodeId, 'DomainField', nodeId, row.semanticPath ? { semanticPath: `${row.semanticPath}.type` } : undefined);
    useRegisterGuiNode(sslNodeId, 'DomainField', nodeId, row.semanticPath ? { semanticPath: `${row.semanticPath}.sslMode` } : undefined);

    const dest = destinationChip(status);
    const tlsKnown = !!status?.tls;
    const tlsPending = tlsKnown && status.tls.state === 'pending';
    const openUrl = status?.open?.url || null;
    const openWhy = status ? (status.open?.why || 'No se puede abrir todavía') : 'Estado desconocido: no se sabe si abre';
    return (
        <TableRow
            data-gui-node-id={nodeId}
            sx={{ '&:hover': { background: 'action.hover' } }}
        >
            <TableCell sx={{ fontFamily: 'monospace', fontWeight: 600 }}>
                {row.domain}
            </TableCell>
            <TableCell data-gui-node-id={targetNodeId} sx={{ fontFamily: 'monospace', opacity: 0.7 }}>
                {/* the listing is the public projection without a read grant; the status (admin-only) carries it */}
                {row.target || status?.target || '—'}
            </TableCell>
            <TableCell data-gui-node-id={typeNodeId}>
                <Chip
                    label={row.type || 'proxy'}
                    size="small"
                    variant="outlined"
                />
            </TableCell>
            <TableCell data-gui-node-id={sslNodeId}>
                <Tooltip title={tlsKnown ? status.tls.detail : (row.sslMode && row.sslMode !== 'none' ? `Modo: ${row.sslMode}` : 'Estado de TLS desconocido')}>
                    <span>
                        <Chip
                            label={tlsKnown ? (tlsPending ? 'TLS pendiente' : 'TLS configurado') : (row.sslMode || 'none')}
                            size="small"
                            variant={tlsKnown && !tlsPending ? 'filled' : 'outlined'}
                            color={tlsKnown ? (tlsPending ? 'warning' : 'success') : 'default'}
                        />
                    </span>
                </Tooltip>
            </TableCell>
            <TableCell data-gui-node-id={`${nodeId}.state`}>
                <Tooltip title={dest.tip}>
                    <span>
                        <Chip label={dest.label} size="small" color={dest.color} variant={dest.color === 'default' ? 'outlined' : 'filled'} />
                    </span>
                </Tooltip>
                {status && status.applied === false && (
                    <Tooltip title="El registro existe pero el router no lo ha cargado todavía.">
                        <span><Chip label="No aplicada" size="small" color="warning" variant="outlined" sx={{ ml: 0.5 }} /></span>
                    </Tooltip>
                )}
            </TableCell>
            <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                <Tooltip title={openUrl ? `Abrir ${openUrl}` : openWhy}>
                    <span>
                        <IconButton
                            size="small"
                            disabled={!openUrl}
                            onClick={() => window.open(openUrl, '_blank', 'noopener')}
                            data-gui-node-id={`${nodeId}.open`}
                        >
                            <OpenInNewIcon fontSize="small" />
                        </IconButton>
                    </span>
                </Tooltip>
                <Tooltip title="Cambiar destino">
                    <span>
                        <IconButton
                            size="small"
                            onClick={() => onChangeDestination({ ...row, target: row.target || status?.target || '', type: row.type || status?.type })}
                            disabled={deleting === row.domain || !canModify}
                            data-gui-node-id={`${nodeId}.change`}
                        >
                            <SwapHorizIcon fontSize="small" />
                        </IconButton>
                    </span>
                </Tooltip>
                <Tooltip title={Array.isArray(row.connections) && row.connections.length
                    ? `Conexiones del API: ${row.connections.map((c) => `${c.prefix} → ${c.target}`).join(', ')}`
                    : 'Conectar el API de esta app en otro puerto'}>
                    <span>
                        <IconButton
                            size="small"
                            color={Array.isArray(row.connections) && row.connections.length ? 'primary' : 'default'}
                            onClick={() => onConnections(row)}
                            disabled={deleting === row.domain || !canModify}
                            data-gui-node-id={`${nodeId}.connections`}
                        >
                            <CableIcon fontSize="small" />
                        </IconButton>
                    </span>
                </Tooltip>
                <Tooltip title={session ? 'Edit description' : 'Unlock .me proof to attempt this'}>
                    <span>
                        <IconButton
                            size="small"
                            onClick={() => onEdit(row)}
                            disabled={!session}
                        >
                            <EditIcon fontSize="small" />
                        </IconButton>
                    </span>
                </Tooltip>
                <Tooltip title={`${hasPublicCert(row) ? 'Renew' : 'Provision'} Let's Encrypt certificate`}>
                    <span>
                        <IconButton
                            size="small"
                            color="primary"
                            onClick={() => onProvision(row)}
                            disabled={provisioning === row.domain || deleting === row.domain}
                        >
                            {provisioning === row.domain
                                ? <CircularProgress size={16} />
                                : <HttpsIcon fontSize="small" />}
                        </IconButton>
                    </span>
                </Tooltip>
                <Tooltip title={`Desconectar ${row.domain} (no borra archivos ni detiene la app)`}>
                    <span>
                        <IconButton
                            size="small"
                            color="error"
                            onClick={() => onDisconnect({ ...row, target: row.target || status?.target || '' })}
                            disabled={deleting === row.domain || !canModify}
                            data-gui-node-id={`${nodeId}.disconnect`}
                        >
                            {deleting === row.domain
                                ? <CircularProgress size={16} />
                                : <LinkOffIcon fontSize="small" />}
                        </IconButton>
                    </span>
                </Tooltip>
            </TableCell>
        </TableRow>
    );
}

// ─── Add Domain Dialog ────────────────────────────────────────────────

const EMPTY_DEST = { kind: 'server', app: '', hostport: '', folder: '' };
const EMPTY_FORM = { domain: '', dest: EMPTY_DEST, email: '' };

function AddDomainDialog({ open, onClose, onSuccess, apps, appsError, ctx }) {
    useRegisterGuiNode('Domains.addDialog', 'AddDomainDialog');
    const [form, setForm] = useState(EMPTY_FORM);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(null);

    const handleClose = () => {
        setForm(EMPTY_FORM);
        setError(null);
        onClose();
    };

    const handleSubmit = async () => {
        if (!form.domain.trim()) {
            setError('El dominio es obligatorio.');
            return;
        }
        const fields = destinationFields(form.dest);
        if (fields.error) {
            setError(fields.error);
            return;
        }
        setSaving(true);
        setError(null);
        try {
            const result = await addDomain(ctx, { domain: form.domain.trim(), type: fields.type, target: fields.target });
            setForm(EMPTY_FORM);
            onSuccess(result);
            onClose();
        } catch (err) {
            setError(err.message);
        } finally {
            setSaving(false);
        }
    };

    return (
        <Dialog
            open={open}
            onClose={handleClose}
            maxWidth="sm"
            fullWidth
            data-gui-node-id="Domains.addDialog"
            data-gui-component="AddDomainDialog"
        >
            <DialogTitle>Conectar una puerta</DialogTitle>
            <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '16px !important' }}>
                <TextField
                    label="Dominio"
                    placeholder="api.suis-macbook-air.local"
                    helperText="El nombre que este gateway debe enrutar."
                    value={form.domain}
                    onChange={(e) => setForm(f => ({ ...f, domain: e.target.value }))}
                    autoFocus
                    fullWidth
                />
                <DestinationPicker
                    value={form.dest}
                    onChange={(dest) => setForm(f => ({ ...f, dest }))}
                    apps={apps}
                    appsError={appsError}
                />
                <TextField
                    label="Let's Encrypt Email"
                    placeholder="admin@example.com"
                    helperText="Opcional ahora; hace falta al pedir un certificado público."
                    value={form.email}
                    onChange={(e) => setForm(f => ({ ...f, email: e.target.value }))}
                    fullWidth
                />
                <Alert severity="info" sx={{ py: 0 }}>
                    Sin certificado, la puerta queda con <b>TLS pendiente</b>: no abre por HTTPS hasta que se aprovisione uno.
                </Alert>
                {error && <Alert severity="error">{error}</Alert>}
            </DialogContent>
            <DialogActions>
                <Button onClick={handleClose}>Cancelar</Button>
                <Button
                    variant="contained"
                    onClick={handleSubmit}
                    disabled={saving}
                    startIcon={saving ? <CircularProgress size={14} /> : <AddIcon />}
                >
                    {saving ? 'Conectando…' : 'Conectar'}
                </Button>
            </DialogActions>
        </Dialog>
    );
}

// ─── Change destination ─────────────────────────────────────────────────

function ChangeDestinationDialog({ row, open, onClose, onSuccess, apps, appsError, ctx }) {
    useRegisterGuiNode('Domains.changeDialog', 'ChangeDestinationDialog');
    const [dest, setDest] = useState(EMPTY_DEST);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(null);
    useEffect(() => { if (row) { setDest(destinationOfRow(row)); setError(null); } }, [row]);

    const handleSubmit = async () => {
        const fields = destinationFields(dest);
        if (fields.error) { setError(fields.error); return; }
        setSaving(true);
        setError(null);
        try {
            await updateDomainRoute(ctx, { row, type: fields.type, target: fields.target });
            onSuccess(row.domain);
            onClose();
        } catch (err) {
            setError(err.message);
        } finally {
            setSaving(false);
        }
    };

    return (
        <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth data-gui-node-id="Domains.changeDialog" data-gui-component="ChangeDestinationDialog">
            <DialogTitle>Cambiar destino de {row?.domain}</DialogTitle>
            <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '16px !important' }}>
                <Typography variant="body2" sx={{ opacity: 0.7 }}>
                    Es el mismo registro: no se crea otra identidad ni se copian datos. Ahora apunta a{' '}
                    <b style={{ fontFamily: 'monospace' }}>{row?.target || '—'}</b>.
                </Typography>
                <DestinationPicker value={dest} onChange={setDest} apps={apps} appsError={appsError} />
                {error && <Alert severity="error">{error}</Alert>}
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>Cancelar</Button>
                <Button variant="contained" onClick={handleSubmit} disabled={saving}
                    startIcon={saving ? <CircularProgress size={14} /> : <SwapHorizIcon />}>
                    {saving ? 'Cambiando…' : 'Cambiar destino'}
                </Button>
            </DialogActions>
        </Dialog>
    );
}

// ─── Door connections ───────────────────────────────────────────────────

// One line per connection: `/api/fuel` -> `127.0.0.1:4000`. A text list, because that is what the record is: the
// prefix and the loopback port of the app's own server. The rules are the gateway's; this only shapes the list.
function connectionsToText(connections) {
    return (Array.isArray(connections) ? connections : []).map((c) => `${c.prefix} = ${c.target}`).join('\n');
}

function textToConnections(text) {
    const out = [];
    for (const raw of String(text).split('\n')) {
        const line = raw.trim();
        if (!line) continue;
        const at = line.indexOf('=');
        if (at < 1) return { error: `Cada línea es «/ruta = 127.0.0.1:puerto». No se entiende: ${line}` };
        const prefix = line.slice(0, at).trim();
        const target = line.slice(at + 1).trim();
        if (!prefix.startsWith('/') || !target) return { error: `Cada línea es «/ruta = 127.0.0.1:puerto». No se entiende: ${line}` };
        out.push({ prefix, target });
    }
    return { connections: out };
}

function ConnectionsDialog({ row, open, onClose, onSuccess, ctx }) {
    useRegisterGuiNode('Domains.connectionsDialog', 'ConnectionsDialog');
    const [text, setText] = useState('');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(null);
    useEffect(() => { if (row) { setText(connectionsToText(row.connections)); setError(null); } }, [row]);

    const handleSubmit = async () => {
        const parsed = textToConnections(text);
        if (parsed.error) { setError(parsed.error); return; }
        setSaving(true);
        setError(null);
        try {
            const declared = await updateDoorConnections(ctx, { row, connections: parsed.connections });
            onSuccess(row.domain, declared);
            onClose();
        } catch (err) {
            setError(err.message);
        } finally {
            setSaving(false);
        }
    };

    return (
        <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth data-gui-node-id="Domains.connectionsDialog" data-gui-component="ConnectionsDialog">
            <DialogTitle>Conexiones de {row?.domain}</DialogTitle>
            <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '16px !important' }}>
                <Typography variant="body2" sx={{ opacity: 0.7 }}>
                    La puerta sigue apuntando a <b style={{ fontFamily: 'monospace' }}>{row?.target || '—'}</b>. Estas rutas, en cambio,
                    las atiende el servidor propio de la app en otro puerto. El namespace no cambia: el puerto es transporte.
                </Typography>
                <TextField
                    label="Una por línea: /ruta = 127.0.0.1:puerto"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    multiline
                    minRows={3}
                    placeholder="/api/fuel = 127.0.0.1:4000"
                    inputProps={{ style: { fontFamily: 'monospace' }, 'data-gui-node-id': 'Domains.connectionsDialog.input' }}
                />
                <Typography variant="caption" sx={{ opacity: 0.6 }}>
                    Por ahora solo servidores locales (127.0.0.1). No pueden ocupar rutas del gateway ni del monad
                    (/api/v1, /me, /apps…) ni los puertos 80, 443 y 3000. Vacío quita todas las conexiones.
                </Typography>
                {error && <Alert severity="error">{error}</Alert>}
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>Cancelar</Button>
                <Button variant="contained" onClick={handleSubmit} disabled={saving}
                    startIcon={saving ? <CircularProgress size={14} /> : <CableIcon />}>
                    {saving ? 'Guardando…' : 'Guardar conexiones'}
                </Button>
            </DialogActions>
        </Dialog>
    );
}

// ─── Disconnect ─────────────────────────────────────────────────────────

function DisconnectDialog({ row, open, onClose, onConfirm }) {
    useRegisterGuiNode('Domains.disconnectDialog', 'DisconnectDialog');
    return (
        <Dialog open={open} onClose={onClose} maxWidth="xs" fullWidth data-gui-node-id="Domains.disconnectDialog" data-gui-component="DisconnectDialog">
            <DialogTitle>Desconectar {row?.domain}</DialogTitle>
            <DialogContent>
                <Typography variant="body2">
                    La puerta deja de existir: el dominio ya no abre. <b>No se borran archivos ni se detiene la app</b> a la que apuntaba
                    ({row?.target || 'sin destino'}); solo desaparece esta conexión.
                </Typography>
            </DialogContent>
            <DialogActions>
                <Button onClick={onClose}>Cancelar</Button>
                <Button color="error" variant="contained" onClick={() => onConfirm(row.domain)} startIcon={<LinkOffIcon />}>Desconectar</Button>
            </DialogActions>
        </Dialog>
    );
}

// ─── Provision Certificate Dialog ─────────────────────────────────────────────

function hasPublicCert(row) {
    const mode = String(row?.sslMode || '').trim().toLowerCase();
    return !!mode && mode !== 'none' && mode !== 'off';
}

function ProvisionCertDialog({ row, open, onClose, onSuccess, ctx }) {
    useRegisterGuiNode('Domains.provisionDialog', 'ProvisionCertDialog');
    const [email, setEmail] = useState('');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(null);

    useEffect(() => {
        if (open) {
            setEmail(String(row?.email || '').trim());
            setError(null);
        }
    }, [open, row]);

    const handleClose = () => {
        if (saving) return;
        setError(null);
        onClose();
    };

    const handleSubmit = async () => {
        const trimmedEmail = email.trim();
        if (!trimmedEmail) {
            setError('Email is required for Let’s Encrypt.');
            return;
        }

        setSaving(true);
        setError(null);
        try {
            await provisionCert(ctx, { domain: row.domain, email: trimmedEmail });
            await onSuccess(row.domain);
            onClose();
        } catch (err) {
            setError(err.message);
        } finally {
            setSaving(false);
        }
    };

    return (
        <Dialog
            open={open}
            onClose={handleClose}
            maxWidth="sm"
            fullWidth
            data-gui-node-id="Domains.provisionDialog"
            data-gui-component="ProvisionCertDialog"
        >
            <DialogTitle>
                {hasPublicCert(row) ? 'Renew Certificate' : 'Provision Certificate'}
            </DialogTitle>
            <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '16px !important' }}>
                <Typography variant="body2" sx={{ opacity: 0.65 }}>
                    {row?.domain}
                </Typography>
                <TextField
                    label="Let's Encrypt Email"
                    placeholder="admin@example.com"
                    helperText="Used by Let’s Encrypt for expiry and account notices."
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    autoFocus
                    fullWidth
                />
                {error && <Alert severity="error">{error}</Alert>}
            </DialogContent>
            <DialogActions>
                <Button onClick={handleClose} disabled={saving}>Cancel</Button>
                <Button
                    variant="contained"
                    onClick={handleSubmit}
                    disabled={saving}
                    startIcon={saving ? <CircularProgress size={14} /> : <HttpsIcon />}
                >
                    {saving ? 'Provisioning…' : hasPublicCert(row) ? 'Renew Cert' : 'Provision Cert'}
                </Button>
            </DialogActions>
        </Dialog>
    );
}

// ─── Edit Description Dialog ──────────────────────────────────────────────────
// Calls the one capability-gated write this page knows about. Whatever the
// server answers is shown as-is — no local guess at whether it'll succeed.

function EditDescriptionDialog({ row, open, onClose, onSuccess, session }) {
    useRegisterGuiNode('Domains.editDialog', 'EditDescriptionDialog');
    const [description, setDescription] = useState('');
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState(null);

    useEffect(() => {
        if (open) {
            setDescription('');
            setError(null);
        }
    }, [open]);

    const handleClose = () => {
        if (saving) return;
        setError(null);
        onClose();
    };

    const handleSubmit = async () => {
        setSaving(true);
        setError(null);
        try {
            const data = await editDomainMetadata(session, row.domain, description);
            await onSuccess(data.description);
            onClose();
        } catch (err) {
            setError(err.message);
        } finally {
            setSaving(false);
        }
    };

    return (
        <Dialog
            open={open}
            onClose={handleClose}
            maxWidth="sm"
            fullWidth
            data-gui-node-id="Domains.editDialog"
            data-gui-component="EditDescriptionDialog"
        >
            <DialogTitle>Edit Description</DialogTitle>
            <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2, pt: '16px !important' }}>
                <Typography variant="body2" sx={{ opacity: 0.65 }}>
                    {row?.domain}
                </Typography>
                <Typography variant="caption" sx={{ opacity: 0.5 }}>
                    Not shown in the table below yet — this writes to a separate metadata record,
                    read-back display is a follow-up.
                </Typography>
                <TextField
                    label="Description"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    autoFocus
                    fullWidth
                    multiline
                    minRows={2}
                />
                {error && <Alert severity="error">{error}</Alert>}
            </DialogContent>
            <DialogActions>
                <Button onClick={handleClose} disabled={saving}>Cancel</Button>
                <Button
                    variant="contained"
                    onClick={handleSubmit}
                    disabled={saving}
                    startIcon={saving ? <CircularProgress size={14} /> : <EditIcon />}
                >
                    {saving ? 'Saving…' : 'Save'}
                </Button>
            </DialogActions>
        </Dialog>
    );
}

// ─── Domains page ─────────────────────────────────────────────────────────────

export default function Domains() {
    useRegisterGuiNode('Domains.header', 'DomainsHeader');
    useRegisterGuiNode('Domains.sessionControl', 'DomainsSessionControl', 'Domains.header');
    useRegisterGuiNode('Domains.routesCard', 'DomainsRoutesCard');
    const [domains, setDomains] = useState([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const [addOpen, setAddOpen] = useState(false);
    const [deleting, setDeleting] = useState(null);   // domain string currently being deleted
    const [provisioning, setProvisioning] = useState(null);
    const [provisionOpen, setProvisionOpen] = useState(null);
    const [certNotice, setCertNotice] = useState(null);
    const [deleteError, setDeleteError] = useState(null);
    const [editOpen, setEditOpen] = useState(null);         // row currently being edited
    const [descriptionNotice, setDescriptionNotice] = useState(null);
    // Which gateway this screen is looking at: this netget, or one added by an explicit address. Its session is its own.
    const pageOrigin = typeof window !== 'undefined' ? window.location.origin : '';
    const store = typeof window !== 'undefined' ? window.localStorage : null;
    const [gatewayList, setGatewayList] = useState(() => (store ? loadGateways(store, pageOrigin) : []));
    const [gatewayId, setGatewayId] = useState(() => (store ? selectedGatewayId(store, pageOrigin) : LOCAL_ID));
    const gateway = gatewayList.find((g) => g.id === gatewayId) || gatewayList[0];
    const [sessionToken, setSessionToken] = useState(() => (store && gateway ? sessionFor(store, gateway) : null));
    const [report, setReport] = useState(null);
    const [probing, setProbing] = useState(false);
    const ctx = useMemo(() => ({ gateway, token: sessionToken }), [gateway, sessionToken]);
    // What is on screen belongs to ONE gateway + session. Every asynchronous answer (probe, lists, a write that was already
    // sent) is applied only if that scope is still the one on screen; a late answer from the gateway that was left must not
    // be shown as the state of the one that is selected now. An operation already sent keeps its original destination.
    const scopeRef = useRef(null);
    scopeRef.current = scopeKey(gateway, sessionToken);
    const canModify = report ? report.permissions.modify.state === 'yes' : null;   // null: not known yet
    const [statuses, setStatuses] = useState({});            // domain -> what the gateway says it is doing
    const [statusError, setStatusError] = useState(null);    // why the states are unknown, when they are
    const [apps, setApps] = useState([]);
    const [appsError, setAppsError] = useState(null);
    const [changeOpen, setChangeOpen] = useState(null);      // row whose destination is being changed
    const [connectionsOpen, setConnectionsOpen] = useState(null); // row whose API connections are being edited
    const [disconnectOpen, setDisconnectOpen] = useState(null);
    const [notice, setNotice] = useState(null);

    // The .me session lives in MeLauncher (sidebar bubble) now — this page
    // just reads it. candidateSession.node/hostname are re-derived from the
    // shared session's own `me` kernel instance (deriveCleakerNodeFromMe),
    // not a second independent identity: same seed, same cleaker binding
    // UnlockDialog used to compute locally, see docs/wild-bubbling-lemon.
    //
    // A monad claim/open success only proves identity (A) — it says nothing
    // about whether this gateway's own gateway-claims.json (a completely
    // separate store — "the jewel", see EncryptedAudienceCapabilityTests)
    // has ever heard of this identity or granted it anything (C). Gating
    // "Unlocked"/edit-capability on the monad session alone (without this
    // verify step) would show a false-positive Unlocked chip for any seed
    // that can open a monad session but was never registered as a gateway
    // admin — the real /domains/metadata write would still 403 server-side,
    // but the UI would have claimed otherwise. So: still call /check-auth
    // once, same as UnlockDialog always did, just with the session-derived
    // node instead of a freshly-typed one.
    const seedCtx = useOptionalSeedSessionContext();
    const [gatewayHostname, setGatewayHostname] = useState(null);
    useEffect(() => {
        fetchGatewayHostname().then(setGatewayHostname).catch(() => {});
    }, []);
    const candidateSession = useMemo(() => {
        if (!seedCtx?.authenticated || !seedCtx.me || !gatewayHostname) return null;
        return {
            node: deriveCleakerNodeFromMe(seedCtx.me, gatewayHostname),
            hostname: gatewayHostname,
            identityHash: seedCtx.identityHash || '',
        };
    }, [seedCtx?.authenticated, seedCtx?.me, seedCtx?.identityHash, gatewayHostname]);

    // null = no session / not checked yet, 'checking' = /check-auth in
    // flight, true = verified, false = checked and rejected (distinct from
    // 'checking' — collapsing these looked identical in the header chip,
    // which got stuck on "Verifying…" forever for a real 401).
    const [verified, setVerified] = useState(null);
    // What this netget answered to the signed proof (owner / administrator / scopes), kept whole: the permission block says it.
    const [recognition, setRecognition] = useState(null);
    useEffect(() => {
        if (!candidateSession) { setVerified(null); setRecognition(null); return undefined; }
        let cancelled = false;
        setVerified('checking');
        setRecognition(null);
        signedRequest(candidateSession.node, candidateSession.hostname, '/check-auth')
            .then((res) => res.json().catch(() => ({})))
            .then((data) => { if (!cancelled) { setVerified(!!data.authenticated); setRecognition(data && data.authenticated ? data : null); } })
            .catch(() => { if (!cancelled) { setVerified(false); setRecognition(null); } });
        return () => { cancelled = true; };
    }, [candidateSession]);

    const session = verified === true ? candidateSession : null;

    // Who signs a domain write here (utils/domainWrites.js): the .me session of this page's link, for THIS gateway's
    // root or a node of it. A gateway added by address is another monad: this session does not write there.
    const [rootNamespace, setRootNamespace] = useState(null);
    useEffect(() => {
        let cancelled = false;
        setRootNamespace(null);
        if (!gateway) return undefined;
        gwFetch({ gateway, token: null }, '/main-server-namespace', { headers: { Accept: 'application/json' } })
            .then((res) => (res.ok ? res.json() : null))
            .then((data) => { if (!cancelled) setRootNamespace(data?.namespace ? String(data.namespace) : null); })
            .catch(() => { if (!cancelled) setRootNamespace(null); });
        return () => { cancelled = true; };
    }, [gateway]);
    const writer = useMemo(() => (gateway?.local
        ? domainWriter(seedCtx, rootNamespace)
        : { ok: false, reason: 'REMOTE', message: 'Los dominios de un gateway añadido por dirección se escriben con una sesión de ese gateway.' }),
    [gateway, seedCtx, seedCtx?.authenticated, seedCtx?.semanticNamespace, seedCtx?.session, rootNamespace]);
    const writeCtx = useMemo(() => ({ ...ctx, writer, rootNamespace }), [ctx, writer, rootNamespace]);

    const probe = useCallback(async () => {
        if (!gateway) return;
        const mine = scopeKey(gateway, sessionToken);
        setProbing(true);
        try {
            const next = await probeGateway(gateway, { token: sessionToken });
            if (scopeRef.current === mine) setReport(next);
        } finally {
            if (scopeRef.current === mine) setProbing(false);
        }
    }, [gateway, sessionToken]);

    const load = useCallback(async () => {
        const mine = scopeKey(ctx.gateway, ctx.token);
        const current = () => scopeRef.current === mine;
        setLoading(true);
        setError(null);
        try {
            const rows = await fetchDomains(ctx);
            if (current()) setDomains(rows);
        } catch (err) {
            if (current()) setError(err.message);
        } finally {
            if (current()) setLoading(false);
        }
        // States and the apps to choose from are separate reads: when they fail the panel says "unknown", it does not
        // pretend, and the routes are still listed.
        try {
            const next = await fetchStatuses(ctx);
            if (current()) { setStatuses(next); setStatusError(null); }
        } catch (err) { if (current()) { setStatuses({}); setStatusError(err.message); } }
        try {
            const next = await fetchApps(ctx);
            if (current()) { setApps(next); setAppsError(null); }
        } catch (err) { if (current()) { setApps([]); setAppsError(err.message); } }
    }, [ctx]);

    // A write changes what the gateway reports about itself (door count, whether its configuration is readable): the
    // summary at the top asks again instead of keeping what it learned before the write.
    const reload = useCallback(async () => { await load(); probe(); }, [load, probe]);

    // Changing gateway (or its session) asks that gateway again; what was shown for the other is not kept.
    useEffect(() => { setReport(null); setDomains([]); setStatuses({}); probe(); }, [probe]);
    useEffect(() => { load(); }, [load]);
    // What a write said about one gateway is not said about another.
    useEffect(() => { setNotice(null); setCertNotice(null); setDeleteError(null); setDescriptionNotice(null); setDeleting(null); setProvisioning(null); }, [gatewayId]);

    // `list` is passed in because state set a moment ago is not yet what this closure sees.
    const selectFrom = (list, id) => {
        const next = list.find((g) => g.id === id) || list[0];
        if (store) selectGateway(store, next.id);
        setGatewayId(next.id);
        setSessionToken(store ? sessionFor(store, next) : null);
    };
    const handleSelectGateway = (id) => selectFrom(gatewayList, id);
    const handleAddGateway = (address, label) => {
        const result = addGateway(store, address, label, pageOrigin);
        if (result.ok) {
            const list = loadGateways(store, pageOrigin);
            setGatewayList(list);
            selectFrom(list, result.gateway.id);
        }
        return result;
    };
    const handleRemoveGateway = (id) => {
        removeGateway(store, id);
        const list = loadGateways(store, pageOrigin);
        setGatewayList(list);
        selectFrom(list, LOCAL_ID);
    };
    const handleSaveSession = (token) => {
        saveSession(store, gateway, token);
        setSessionToken(sessionFor(store, gateway));
    };

    // An operation is sent to the gateway that was selected when it was started. If another one is selected by the time it
    // answers, the answer is still shown, naming the gateway it belongs to, and nothing else on screen is touched by it.
    const handleDelete = async (domain) => {
        const mine = scopeKey(gateway, sessionToken);
        const where = gateway?.label || 'ese gateway';
        const here = () => scopeRef.current === mine;
        setDisconnectOpen(null);
        setDeleting(domain);
        setDeleteError(null);
        try {
            await deleteDomain(writeCtx, domains.find((d) => d.domain === domain) || { domain });
            setNotice(here()
                ? `${domain} desconectado. Sus archivos y la app a la que apuntaba siguen donde estaban.`
                : `${domain} desconectado en ${where}.`);
            await reload();
        } catch (err) {
            setDeleteError(here() ? err.message : `No se pudo desconectar ${domain} en ${where}: ${err.message}`);
        } finally {
            if (here()) setDeleting(null);
        }
    };

    const handleCertProvisioned = async (domain) => {
        const mine = scopeKey(gateway, sessionToken);
        const where = gateway?.label || 'ese gateway';
        const here = () => scopeRef.current === mine;
        setProvisioning(domain);
        setCertNotice(null);
        try {
            await reload();
            setCertNotice(here() ? `Certificate updated for ${domain}.` : `Certificate updated for ${domain} en ${where}.`);
        } finally {
            if (here()) setProvisioning(null);
        }
    };

    const handleDestinationChanged = async (domain) => {
        const mine = scopeKey(gateway, sessionToken);
        const where = gateway?.label || 'ese gateway';
        setNotice(scopeRef.current === mine
            ? `${domain} apunta a otro destino. Es el mismo registro; no se creó nada nuevo.`
            : `${domain} apunta a otro destino en ${where}.`);
        await reload();
    };

    const handleConnectionsSaved = async (domain, declared) => {
        const mine = scopeKey(gateway, sessionToken);
        const where = gateway?.label || 'ese gateway';
        const what = declared.length
            ? `${declared.length} conexión${declared.length !== 1 ? 'es' : ''}: ${declared.map((c) => `${c.prefix} → ${c.target}`).join(', ')}`
            : 'sin conexiones';
        setNotice(scopeRef.current === mine
            ? `${domain}: ${what}. La puerta y su destino no cambiaron.`
            : `${domain}: ${what} en ${where}.`);
        await reload();
    };

    const handleDescriptionSaved = async (description) => {
        setDescriptionNotice(`Description saved: "${description}"`);
    };

    return (
        <>
            <Box sx={{ px: 3, py: 2, maxWidth: 1100, mx: 'auto' }}>

                <GatewayBar
                    gateways={gatewayList}
                    selectedId={gateway?.id}
                    onSelect={handleSelectGateway}
                    onAdd={handleAddGateway}
                    onRemove={handleRemoveGateway}
                    report={report}
                    probing={probing}
                    onProbe={reload}
                    hasSession={Boolean(sessionToken)}
                    onSaveSession={handleSaveSession}
                    standing={report ? identityStanding({
                        gateway,
                        signedIn: Boolean(candidateSession),
                        checking: verified === 'checking',
                        recognition,
                        hasToken: Boolean(sessionToken),
                        modify: report.permissions.modify,
                    }) : null}
                />

                {/* Header */}
                <Box
                    data-gui-node-id="Domains.header"
                    data-gui-component="DomainsHeader"
                    sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 3 }}
                >
                    <Box>
                        <Typography variant="h5" fontWeight={700}>Domains</Typography>
                        <Typography variant="body2" sx={{ opacity: 0.5, mt: 0.25 }}>
                            Puertas: dominio → destino (app registrada, servicio en un puerto o carpeta). Los cambios se aplican al router en caliente.
                        </Typography>
                    </Box>
                    <Box
                        data-gui-node-id="Domains.sessionControl"
                        data-gui-component="DomainsSessionControl"
                        sx={{ display: 'flex', alignItems: 'center', gap: 1 }}
                    >
                        {session ? (
                            <Tooltip title={`Unlocked — ${session.identityHash ? session.identityHash.slice(0, 12) : 'identity'}… Signing key stays in memory for this tab only.`}>
                                <Chip
                                    size="small"
                                    icon={<LockOpenIcon fontSize="small" />}
                                    label="Unlocked"
                                    variant="outlined"
                                    color="success"
                                    onDelete={() => seedCtx?.logout()}
                                    deleteIcon={<LockIcon fontSize="small" />}
                                />
                            </Tooltip>
                        ) : verified === 'checking' ? (
                            <Chip size="small" icon={<LockIcon fontSize="small" />} label="Verifying…" variant="outlined" />
                        ) : verified === false && candidateSession ? (
                            <Tooltip title="This .me identity has no capability grant on this gateway (gateway-claims.json). Reads still work; writes will 403.">
                                <Chip size="small" icon={<LockIcon fontSize="small" />} label="Not registered" variant="outlined" color="warning" />
                            </Tooltip>
                        ) : (
                            <Tooltip title="Use the .me bubble in the sidebar to unlock a signing session.">
                                <Chip
                                    size="small"
                                    icon={<LockIcon fontSize="small" />}
                                    label="Locked"
                                    variant="outlined"
                                />
                            </Tooltip>
                        )}
                        <Tooltip title="Refresh">
                            <IconButton onClick={load} disabled={loading}>
                                <RefreshIcon />
                            </IconButton>
                        </Tooltip>
                        <Button
                            variant="contained"
                            startIcon={<AddIcon />}
                            onClick={() => setAddOpen(true)}
                            disabled={canModify === false}
                            title={canModify === false ? 'Este gateway no autoriza modificar con la sesión actual' : undefined}
                        >
                            Conectar puerta
                        </Button>
                    </Box>
                </Box>

                {descriptionNotice && (
                    <Alert severity="success" sx={{ mb: 2 }} onClose={() => setDescriptionNotice(null)}>
                        {descriptionNotice}
                    </Alert>
                )}

                {notice && (
                    <Alert severity="success" sx={{ mb: 2 }} onClose={() => setNotice(null)}>
                        {notice}
                    </Alert>
                )}

                {statusError && (
                    <Alert severity="warning" sx={{ mb: 2 }}>
                        Estado desconocido: el gateway no devolvió el estado de las puertas ({statusError}). Las rutas se listan,
                        pero no se sabe si responden ni si su TLS está configurado.
                    </Alert>
                )}

                {deleteError && (
                    <Alert severity="error" sx={{ mb: 2 }} onClose={() => setDeleteError(null)}>
                        {deleteError}
                    </Alert>
                )}

                {certNotice && (
                    <Alert severity="success" sx={{ mb: 2 }} onClose={() => setCertNotice(null)}>
                        {certNotice}
                    </Alert>
                )}

                {error && (
                    <Alert severity="error" sx={{ mb: 2 }}>
                        {error}
                    </Alert>
                )}

                {/* Table */}
                <Card
                    variant="outlined"
                    data-gui-node-id="Domains.routesCard"
                    data-gui-component="DomainsRoutesCard"
                >
                    <CardContent sx={{ p: 0, '&:last-child': { pb: 0 } }}>
                        {loading && domains.length === 0 ? (
                            <Box sx={{ display: 'flex', justifyContent: 'center', py: 6 }}>
                                <CircularProgress size={28} />
                            </Box>
                        ) : domains.length === 0 ? (
                            <Box sx={{ textAlign: 'center', py: 8 }}>
                                <Typography variant="body1" sx={{ opacity: 0.45, mb: 2 }}>
                                    No domain routes registered.
                                </Typography>
                                <Button variant="outlined" startIcon={<AddIcon />} onClick={() => setAddOpen(true)}>
                                    Conectar la primera puerta
                                </Button>
                            </Box>
                        ) : (
                            <TableContainer component={Paper} elevation={0}>
                                <Table size="small">
                                    <TableHead>
                                        <TableRow>
                                            {['Dominio', 'Destino', 'Tipo', 'TLS', 'Estado'].map((h) => (
                                                <TableCell key={h} sx={{ fontWeight: 700, opacity: 0.55, fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.08em' }}>{h}</TableCell>
                                            ))}
                                            <TableCell align="right" />
                                        </TableRow>
                                    </TableHead>
                                    <TableBody>
                                        {domains.map((row) => (
                                            <DomainRow
                                                key={row.domain}
                                                row={row}
                                                status={statusError ? undefined : statuses[row.domain]}
                                                session={gateway?.local ? session : null}
                                                provisioning={provisioning}
                                                deleting={deleting}
                                                hasPublicCert={hasPublicCert}
                                                onEdit={setEditOpen}
                                                onProvision={setProvisionOpen}
                                                onChangeDestination={setChangeOpen}
                                                onConnections={setConnectionsOpen}
                                                onDisconnect={setDisconnectOpen}
                                                canModify={canModify !== false}
                                            />
                                        ))}
                                    </TableBody>
                                </Table>
                            </TableContainer>
                        )}
                    </CardContent>
                </Card>

                <Typography variant="caption" sx={{ display: 'block', mt: 2, opacity: 0.3 }}>
                    {domains.length} route{domains.length !== 1 ? 's' : ''} · routes go live after Nginx hot-reload
                </Typography>
            </Box>

            <AddDomainDialog
                open={addOpen}
                onClose={() => setAddOpen(false)}
                onSuccess={(result) => { if (result?.message) setNotice(result.message); reload(); }}
                apps={apps}
                appsError={appsError}
                ctx={writeCtx}
            />
            <ChangeDestinationDialog
                row={changeOpen}
                open={!!changeOpen}
                onClose={() => setChangeOpen(null)}
                onSuccess={handleDestinationChanged}
                apps={apps}
                appsError={appsError}
                ctx={writeCtx}
            />
            <ConnectionsDialog
                row={connectionsOpen}
                open={!!connectionsOpen}
                onClose={() => setConnectionsOpen(null)}
                onSuccess={handleConnectionsSaved}
                ctx={writeCtx}
            />
            <DisconnectDialog
                row={disconnectOpen}
                open={!!disconnectOpen}
                onClose={() => setDisconnectOpen(null)}
                onConfirm={handleDelete}
            />
            <ProvisionCertDialog
                row={provisionOpen}
                open={!!provisionOpen}
                onClose={() => setProvisionOpen(null)}
                onSuccess={handleCertProvisioned}
                ctx={ctx}
            />
            <EditDescriptionDialog
                row={editOpen}
                open={!!editOpen}
                onClose={() => setEditOpen(null)}
                onSuccess={handleDescriptionSaved}
                session={gateway?.local ? session : null}
            />
        </>
    );
}
