import { ConsoleLogger, type ConsoleLoggerOptions } from '@mastra/core/logger';

const SECRET_KEYS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'client_secret',
  'code',
  'code_verifier',
  'state',
  'refresh_token',
  'access_token',
  'token',
  'simkl_client_secret',
  'token_encryption_key',
  'mcp_request_state_key',
]);

const MASK = '[REDACTED]';

function isSecretKey(key: string) {
  return SECRET_KEYS.has(key.toLowerCase().replace(/-/g, '_')) || SECRET_KEYS.has(key.toLowerCase());
}

/** Scrubs secret query params from any URL in a string, and the whole query of /oauth/* URLs. */
export function redactString(input: string): string {
  let out = input.replace(/(\/oauth\/[^\s?"'#]*)\?[^\s"'#]*/g, `$1?${MASK}`);
  out = out.replace(
    /([?&](?:client_secret|code|code_verifier|state|refresh_token|access_token|token)=)[^&\s"'#]*/gi,
    `$1${MASK}`,
  );
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g, `$1 ${MASK}`);
  // Server secrets are scrubbed wherever their values appear in log text.
  for (const value of [process.env.SIMKL_CLIENT_SECRET, process.env.TOKEN_ENCRYPTION_KEY, process.env.MCP_REQUEST_STATE_KEY]) {
    if (value && value.length >= 8) out = out.split(value).join(MASK);
  }
  return out;
}

export function redact(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (value instanceof Error) {
    const e = new Error(redactString(value.message));
    e.name = value.name;
    if (value.stack) e.stack = redactString(value.stack);
    return e;
  }
  if (Array.isArray(value)) return value.map(v => redact(v, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = isSecretKey(k) ? MASK : redact(v, seen);
  return out;
}

/** Console logger that scrubs secrets from every message and argument before printing. */
export class RedactingLogger extends ConsoleLogger {
  constructor(private readonly opts: ConsoleLoggerOptions = {}) {
    super(opts);
  }
  override child(component: Parameters<ConsoleLogger['child']>[0]): ConsoleLogger {
    if (typeof component === 'string') return new RedactingLogger({ ...this.opts, component });
    return this;
  }
  override debug(message: string, ...args: any[]) {
    super.debug(redactString(String(message)), ...args.map(a => redact(a)));
  }
  override info(message: string, ...args: any[]) {
    super.info(redactString(String(message)), ...args.map(a => redact(a)));
  }
  override warn(message: string, ...args: any[]) {
    super.warn(redactString(String(message)), ...args.map(a => redact(a)));
  }
  override error(message: string, ...args: any[]) {
    super.error(redactString(String(message)), ...args.map(a => redact(a)));
  }
}
