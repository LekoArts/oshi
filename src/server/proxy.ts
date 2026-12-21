/**
 * Proxy-set headers (X-Forwarded-For, X-Forwarded-Host, x-mastra-public-host) are honoured only when the operator
 * says a proxy that overwrites them sits in front of every request (TRUST_PROXY_HEADERS=1, as on Mastra Platform,
 * whose edge overwrites x-mastra-public-host and appends to X-Forwarded-For), and never for a loopback
 * PUBLIC_BASE_URL. A server reachable directly must leave it unset, or clients could pick these values themselves.
 * (The socket peer cannot be used instead: Mastra hands public custom routes to an inner app without it.)
 */
export function trustProxyHeaders(publicBaseUrl: string, flag = process.env.TRUST_PROXY_HEADERS): boolean {
  if (flag !== '1' && flag !== 'true') return false;
  const base = new URL(publicBaseUrl);
  return !['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
}
