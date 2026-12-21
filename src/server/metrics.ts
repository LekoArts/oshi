import { SpanType, type AnySpan, type SpanOutputProcessor } from '@mastra/core/observability';

const counts = new WeakMap<AnySpan, Record<string, number>>();
export function count(span: AnySpan | undefined, key: 'upstreamRequests' | 'cacheHits' | 'cacheMisses' | 'coalesced' | 'snapshotHits' | 'snapshotMisses' | 'cdnRequests') {
  if (!span) return;
  const metrics = counts.get(span) ?? {};
  metrics[key] = (metrics[key] ?? 0) + 1;
  counts.set(span, metrics);
}

export function recordQuery(span: AnySpan | undefined, input: Record<string, unknown>) {
  if (!span) return;
  const metrics = counts.get(span) ?? {};
  metrics.page = typeof input.page === 'number' ? input.page : 1;
  metrics.forceCheck = Number(input.refresh === true);
  metrics.fullDetail = Number(input.detail === 'full');
  metrics.dateFilter = Number(!!(input.from || input.period || input.year));
  metrics.libraryFilter = Number(input.only_my_library === true);
  metrics.idFilter = Number(input.id !== undefined);
  metrics.combined = Number(input.type === 'all');
  counts.set(span, metrics);
}

const targets = new Set([
  'simkl_show_calendar', 'simkl_show_item', 'simkl_show_library', 'simkl_show_list',
  'simkl_search', 'simkl_get_item', 'simkl_discover', 'simkl_calendar', 'simkl_get_library', 'simkl_get_lists',
  'simkl_get_profile', 'simkl_get_watch_history', 'simkl_update_library', 'simkl_manage_lists', 'simkl.library.changed', 'simkl.episode.airing',
  'ui://simkl/calendar', 'ui://simkl/item-card', 'ui://simkl/library-board', 'ui://simkl/custom-list',
]);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object';

// The processor runs on the same live span at start, updates and end. Never mutate the client's result.
export const operationalSpans: SpanOutputProcessor = {
  name: 'oshi-operational',
  async shutdown() {},
  process(span) {
    if (!span) return;
    if (span.errorInfo) span.errorInfo = { message: 'Request failed' };
    span.inputPreview = span.outputPreview = span.errorPreview = undefined;
    span.requestContext = undefined;
    if (span.type !== SpanType.MCP_SERVER_REQUEST) return span;
    const [method, target] = span.name.split(' ');
    span.name = targets.has(target) ? `${method} ${target}` : method;
    span.attributes = undefined;
    span.input = undefined;
    const output = span.output;
    span.output = undefined;
    span.stopReasonContext = undefined;
    const metrics = counts.get(span);
    span.metadata = { upstreamRequests: 0, cacheHits: 0, cacheMisses: 0, coalesced: 0, ...metrics };
    if (span.errorInfo) span.metadata.outcome = 'error';
    if (object(output)) {
      span.metadata.responseBytes = Buffer.byteLength(JSON.stringify(output));
      if (output.resultType === 'input_required') span.metadata.confirmation = 'requested';
      if (output.isError) span.metadata.outcome = 'error';
      const data = output.structuredContent;
      if (object(data)) {
        // Only successful tool outputs contain schema-validated action names.
        if (typeof data.action === 'string' && /^[a-z_]{1,32}$/.test(data.action)) span.metadata.action = data.action;
        if (['applied', 'partial', 'cancelled'].includes(String(data.status))) span.metadata.outcome = data.status;
        if (data.confirmation === 'server' || data.confirmation === 'none') span.metadata.confirmation = data.confirmation;
        const results = data.results;
        const items = object(results) ? results.items ?? results.lists ?? results : results;
        if ('results' in data) span.metadata.resultCount = Array.isArray(items) ? items.length : items == null ? 0 : 1;
      }
    }
    return span;
  },
};
