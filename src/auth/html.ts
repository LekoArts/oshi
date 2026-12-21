/** Server-rendered pages for the OAuth flow. Every interpolated value goes through `esc`. */
import { isCspSafeOrigin } from './policy';

const esc = (s: string) =>
  s.replace(/[&<>"'`]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' })[c]!);

export const PAGE_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
};

/**
 * Browsers apply `form-action` to the redirects that follow a form submission, so the consent form must
 * also allow the origins its POST redirects to: Simkl's consent page (approve) and the client (deny).
 */
export function consentCsp(redirectOrigins: string[]): string {
  const safe = redirectOrigins.filter(isCspSafeOrigin); // defense in depth: registration already enforces this
  return PAGE_HEADERS['content-security-policy']!.replace("form-action 'self'", ["form-action 'self'", ...safe].join(' '));
}

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a}
h1{font-size:1.4rem}dl{display:grid;grid-template-columns:max-content 1fr;gap:.4rem 1rem}dt{color:#555}dd{margin:0;word-break:break-word}
.warn{border:2px solid #b42318;background:#fef3f2;color:#7a271a;padding:.8rem 1rem;border-radius:.5rem;font-weight:600}
.muted{color:#555;font-size:.9rem}form{display:flex;gap:.75rem;margin-top:1.5rem}
button{font:inherit;padding:.6rem 1.2rem;border-radius:.5rem;border:1px solid #888;background:#fff;cursor:pointer}
button[value=approve]{background:#1a1a1a;color:#fff;border-color:#1a1a1a}`;

export function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body>${body}</body></html>`;
}

export function errorPage(title: string, message: string): string {
  return page(title, `<h1>${esc(title)}</h1><p>${esc(message)}</p><p class="muted">You can close this window.</p>`);
}

type ConsentView = {
  requestId: string;
  csrf: string;
  clientName: string | null;
  clientOrigin: { kind: 'cimd'; host: string } | { kind: 'dcr' };
  redirectHost: string;
  modeLabel: string;
  unconfirmedWrites: boolean;
  writes: boolean;
};

export function consentPage(v: ConsentView): string {
  const who =
    v.clientOrigin.kind === 'cimd'
      ? `identified by its metadata document at ${esc(v.clientOrigin.host)}`
      : 'unverified, dynamically registered client';
  const warning = v.unconfirmedWrites
    ? `<p class="warn">Writes will happen without a confirmation from this server. The app can add, change and remove items in your Simkl library; only the app's own approval prompts (if any) stand in the way.</p>`
    : '';
  return page(
    'Allow access to your Simkl library?',
    `<h1>Allow access to your Simkl library?</h1>
<p>An MCP client is asking to connect to your Simkl account through this server.</p>
<dl>
<dt>App</dt><dd>${esc(v.clientName ?? 'Unnamed app')} <span class="muted">(${who})</span></dd>
<dt>Returns to</dt><dd>${esc(v.redirectHost)}</dd>
<dt>Access</dt><dd>${esc(v.modeLabel)}</dd>
</dl>
${warning}
<p class="muted">Only continue if you started this connection yourself. ${v.writes ? 'Next, Simkl will ask you to allow reading and changing your library.' : 'Next, Simkl will ask you to allow read-only access.'}</p>
<form method="post" action="/oauth/authorize/consent">
<input type="hidden" name="request_id" value="${esc(v.requestId)}">
<input type="hidden" name="csrf" value="${esc(v.csrf)}">
<button type="submit" name="decision" value="approve">Continue to Simkl</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form>`,
  );
}
