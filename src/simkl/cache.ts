/** Simple in-process TTL cache for catalog responses. Keys are request URLs (numeric Simkl IDs, never slugs). */
export const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
export const CALENDAR_TTL_MS = 60 * 60 * 1000;

export class TtlCache<V = unknown> {
  private readonly entries = new Map<string, { value: V; expires: number }>();

  constructor(private readonly maxEntries = 2_000) {}

  get(key: string): V | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.expires <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key: string, value: V, ttlMs: number) {
    this.entries.delete(key);
    this.entries.set(key, { value, expires: Date.now() + ttlMs });
    if (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value as string);
  }
}
