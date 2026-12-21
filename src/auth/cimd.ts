import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { isAllowedRedirectUri, validateClientMetadata, type ClientMetadata } from './policy';

/** Client ID Metadata Documents: an https `client_id` URL whose JSON document describes the client. */

const CIMD_TIMEOUT_MS = 5_000;
const CIMD_MAX_BYTES = 64 * 1024;

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96], // NAT64
  ['100::', 64],
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4 embeds an IPv4 address
  ['fc00::', 7], // unique-local
  ['fe80::', 10], // link-local
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, prefix, 'ipv6');
}

/** True only for globally routable unicast addresses. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family !== 6) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isPublicAddress(mapped[1]!);
  if (/^::ffff:/i.test(address)) return false;
  return !blocked.check(address, 'ipv6');
}

export type Resolver = (hostname: string) => Promise<{ address: string; family: number }[]>;
export type CimdResponse = { status: number; contentType: string | undefined; body: string };
/** Fetches `url` connecting only to `address`. Must not follow redirects and must enforce the size cap and `timeoutMs`. */
export type CimdTransport = (url: URL, address: { address: string; family: number }, timeoutMs: number) => Promise<CimdResponse>;

export class CimdError extends Error {}

const defaultResolver: Resolver = hostname => dnsLookup(hostname, { all: true, verbatim: true });

const httpsTransport: CimdTransport = (url, pinned, timeoutMs) =>
  new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: 'GET',
        headers: { accept: 'application/json' },
        timeout: timeoutMs,
        // Connect to the vetted address only; TLS still verifies the certificate for url.hostname.
        lookup: ((_host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
          if (opts?.all) cb(null, [pinned]);
          else cb(null, pinned.address, pinned.family);
        }) as never,
      },
      res => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > CIMD_MAX_BYTES) {
            req.destroy(new CimdError('Client metadata document is too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            contentType: res.headers['content-type'],
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        res.on('error', reject);
      },
    );
    const timer = setTimeout(() => req.destroy(new CimdError('Client metadata document timed out')), timeoutMs);
    req.on('close', () => clearTimeout(timer));
    req.on('timeout', () => req.destroy(new CimdError('Client metadata document timed out')));
    req.on('error', reject);
    req.end();
  });

export const isCimdClientId = (clientId: string) => clientId.startsWith('https://');

/** Validates a CIMD client_id URL's shape (https, a path, no fragment/credentials). IP literals pass here and face the public-address check. */
function parseCimdUrl(clientId: string): URL {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    throw new CimdError('client_id is not a valid URL');
  }
  if (url.protocol !== 'https:') throw new CimdError('client_id URL must be https');
  if (url.hash || url.username || url.password) throw new CimdError('client_id URL must not have a fragment or credentials');
  if (url.pathname === '/' || !url.pathname) throw new CimdError('client_id URL must have a path');
  return url;
}

export async function fetchClientMetadata(
  clientId: string,
  { resolve = defaultResolver, transport = httpsTransport }: { resolve?: Resolver; transport?: CimdTransport } = {},
): Promise<ClientMetadata> {
  const url = parseCimdUrl(clientId);
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  // One deadline covers DNS resolution, connecting and reading; once it passes, no later step may start.
  const deadline = Date.now() + CIMD_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CimdError('Client metadata document timed out')), CIMD_TIMEOUT_MS);
  });
  expired.catch(() => {});
  let res: CimdResponse;
  try {
    const addresses = isIP(hostname)
      ? [{ address: hostname, family: isIP(hostname) }]
      : await Promise.race([resolve(hostname).catch(() => []), expired]);
    if (addresses.length === 0) throw new CimdError('client_id host does not resolve');
    if (!addresses.every(a => isPublicAddress(a.address))) throw new CimdError('client_id host resolves to a non-public address');
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new CimdError('Client metadata document timed out');
    try {
      res = await Promise.race([transport(url, addresses[0]!, remaining), expired]);
    } catch (err) {
      throw err instanceof CimdError ? err : new CimdError('Could not fetch the client metadata document');
    }
  } finally {
    clearTimeout(timer);
  }
  if (res.status !== 200) throw new CimdError(`Client metadata document returned HTTP ${res.status}`);
  if (Buffer.byteLength(res.body) > CIMD_MAX_BYTES) throw new CimdError('Client metadata document is too large');
  let doc: unknown;
  try {
    doc = JSON.parse(res.body);
  } catch {
    throw new CimdError('Client metadata document is not JSON');
  }
  if (!doc || typeof doc !== 'object' || (doc as { client_id?: unknown }).client_id !== clientId) {
    throw new CimdError('Client metadata document client_id does not match its URL');
  }
  const uris = (doc as { redirect_uris?: unknown }).redirect_uris;
  if (Array.isArray(uris) && uris.some(u => !isAllowedRedirectUri(u))) {
    throw new CimdError('Client metadata document lists a disallowed redirect URI');
  }
  const checked = validateClientMetadata(doc, 'cimd');
  if (!checked.ok) throw new CimdError(`Client metadata document is invalid: ${checked.error}`);
  return checked.value;
}
