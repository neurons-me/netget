// Where certbot keeps the certificates on this machine: one answer for the provisioner (certbotProvision.ts) and the
// routing table (domainMap.ts), so a certificate issued where certbot was told to put it is the one the router serves.
//   NETGET_LETSENCRYPT_LIVE_DIR / NETGET_LETSENCRYPT_ARCHIVE_DIR: explicit;
//   NETGET_CERTBOT_DIR: certbot runs with its own directories (<dir>/config/live, <dir>/config/archive);
//   otherwise the system's /etc/letsencrypt.
import path from 'node:path';

export function certbotDir(): string {
  return String(process.env.NETGET_CERTBOT_DIR || '').trim();
}

export function letsEncryptLiveRoot(): string {
  return process.env.NETGET_LETSENCRYPT_LIVE_DIR || (certbotDir() ? path.join(certbotDir(), 'config', 'live') : '/etc/letsencrypt/live');
}

export function letsEncryptArchiveRoot(): string {
  return process.env.NETGET_LETSENCRYPT_ARCHIVE_DIR || (certbotDir() ? path.join(certbotDir(), 'config', 'archive') : '/etc/letsencrypt/archive');
}
