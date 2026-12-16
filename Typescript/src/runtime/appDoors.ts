// appDoors.ts -- names on the admin block that belong to a door of this installation, not to the tree
// (docs/AppsInTheTree.md, "Doors and the tree on the admin block").
//
// On the admin block (localhost / 127.0.0.1), `/apps/<name>` is also how a monad is reached: its door. Which of the two
// answers a name must not depend on whether the gateway's API is up, so it is decided by the installation's own
// records, read by nginx without asking anyone:
//
//   the gateway's own monad   NETGET_MONAD_NAME (default `netget`), written into the generated configuration
//   the monad catalog         <dataDir>/runtime/monad-catalog.json: written only with the signed capability
//                             gateway:control:apps-catalog-upsert (lua/handlers/apps.lua)
//
// A live announcement in the registry (apps.json, any local process's heartbeat; its trust comes from an identity the
// process states and nobody verifies, CLAUDE.md gap #2) reserves nothing: being registered is not being authorized.
// A catalog that exists but cannot be read means the reservations are unknown: never assumed free.
// Doors apply to the admin block only: `<handle>.<root>/apps/<name>` is always the tree's.
import fs from 'node:fs';
import path from 'node:path';

/** The same normalisation monad_proxy.lua and app_tree.lua apply to a door name. */
export function doorName(value: unknown): string {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+/, '').replace(/-+$/, '');
}

export type DoorReservations = { known: true; names: string[] } | { known: false; why: string };

/** The names reserved on the admin block: the gateway's own monad plus the catalog's entries. */
export function readDoorReservations(dataDir: string, ownMonad: string): DoorReservations {
  const names = new Set<string>();
  const own = doorName(ownMonad);
  if (own) names.add(own);
  const file = path.join(dataDir, 'runtime', 'monad-catalog.json');
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error: any) {
    if (error?.code === 'ENOENT') return { known: true, names: [...names].sort() };
    return { known: false, why: `monad catalog unreadable: ${error?.code ?? error}` };
  }
  if (raw.trim() === '') return { known: true, names: [...names].sort() };
  let catalog: unknown;
  try { catalog = JSON.parse(raw); } catch { return { known: false, why: 'monad catalog is not JSON' }; }
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) return { known: false, why: 'monad catalog is not an object' };
  for (const key of Object.keys(catalog)) { const n = doorName(key); if (n) names.add(n); }
  return { known: true, names: [...names].sort() };
}
