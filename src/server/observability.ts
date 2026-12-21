import { operationalSpans } from './metrics';
import type { ObservabilityExporter } from '@mastra/core/observability';
import { MastraPlatformExporter, MastraStorageExporter, Observability } from '@mastra/observability';

/**
 * Field names redacted from every exported span (matched case-insensitively, separators ignored). Mastra's
 * defaults plus the OAuth and Simkl names this server handles. Passing a list replaces the defaults, so they
 * are repeated here.
 */
const SENSITIVE_FIELDS = [
  'password', 'token', 'secret', 'apikey', 'secretkey', 'accesskey', 'auth', 'authorization', 'bearer',
  'bearertoken', 'jwt', 'credential', 'clientsecret', 'privatekey', 'refresh', 'ssn',
  'accesstoken', 'refreshtoken', 'idtoken', 'cookie', 'setcookie', 'code', 'codeverifier', 'state',
  'requeststate', 'simklaccessenc', 'simklrefreshenc', 'tokenencryptionkey', 'mcprequeststatekey',
];

/**
 * Traces MCP requests (Mastra's MCP_SERVER_REQUEST spans, with tools running beneath them) and Simkl upstream
 * calls. The Platform exporter reads MASTRA_PLATFORM_ACCESS_TOKEN / MASTRA_PROJECT_ID and disables itself when
 * they are absent; the storage exporter covers local runs and is skipped by Mastra on Platform.
 */
export function createObservability(
  exporters: ObservabilityExporter[] = [new MastraPlatformExporter(), new MastraStorageExporter()],
) {
  return new Observability({
    configs: { default: { serviceName: 'oshi', exporters, spanOutputProcessors: [operationalSpans] } },
    sensitiveDataFilter: { sensitiveFields: SENSITIVE_FIELDS },
  });
}
