/**
 * Simkl attribution: every displayed item links to https://simkl.com/{movies|tv|anime}/{id}/{slug},
 * where id = ids.simkl || ids.simkl_id. Slugs are not unique; the numeric ID is mandatory.
 */

export type Section = 'movies' | 'tv' | 'anime';

interface SimklIds {
  simkl?: number | string;
  simkl_id?: number | string;
  slug?: string;
}

const WEB = 'https://simkl.com';

/** A Simkl ID: a positive integer, or its plain decimal string. `true`, `[123]` and the like are not IDs. */
export function toSimklId(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^[1-9][0-9]*$/.test(v) ? Number(v) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export const simklId = (ids: SimklIds | undefined | null) => toSimklId(ids?.simkl ?? ids?.simkl_id);

export function simklUrl(section: Section, ids: SimklIds): string | undefined {
  const id = simklId(ids);
  if (id === undefined) return undefined;
  const slug = typeof ids.slug === 'string' ? encodeURIComponent(decodeSafe(ids.slug)) : '';
  return `${WEB}/${section}/${id}/${slug}`;
}

function decodeSafe(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Maps a Simkl type string to a section; returns undefined for ambiguous values ("show", "", missing). */
function sectionOf(type: unknown): Section | undefined {
  switch (type) {
    case 'movie':
    case 'movies':
      return 'movies';
    case 'tv':
      return 'tv';
    case 'anime':
      return 'anime';
    default:
      return undefined;
  }
}

/** Section implied by the key an object or array sits under. "show(s)" keeps the request context (anime uses it too). */
function sectionOfKey(key: string | undefined, inherited: Section): Section {
  if (key === 'movie' || key === 'movies') return 'movies';
  if (key === 'anime') return 'anime';
  if (key === 'tv') return 'tv';
  return inherited;
}

type Json = unknown;
const isObj = (v: Json): v is Record<string, Json> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `T` with an optional `simkl_url` on every object. */
type Linked<T> = T extends (infer U)[]
  ? Linked<U>[]
  : T extends object
    ? { [K in keyof T]: Linked<T[K]> } & { simkl_url?: string }
    : T;

interface LinkResult<T> {
  value: Linked<T>;
  missingLinks: number;
}

/**
 * Returns a copy of `value` with `simkl_url` added to every media object. The section comes from the item
 * (`type`, `endpoint_type`) when unambiguous, else from the key it sits under, else from `section` (the request
 * context). Episodes link under their parent item. Wrappers such as `{ status, show: {...} }` get their child's link.
 */
export function attachLinks<T>(value: T, { section }: { section: Section }): LinkResult<T> {
  let missing = 0;

  const walk = (v: Json, ctx: Section, key: string | undefined, parentUrl: string | undefined): Json => {
    if (Array.isArray(v)) return v.map(x => walk(x, sectionOfKey(key, ctx), key, parentUrl));
    if (!isObj(v)) return v;
    const here = sectionOf(v.type) ?? sectionOf(v.endpoint_type) ?? sectionOfKey(key, ctx);
    const out: Record<string, Json> = { ...v };

    let url: string | undefined;
    const isEpisode = v.type === 'episode' || (key === 'episode' && typeof v.episode === 'number');
    if (isEpisode) {
      if (parentUrl && typeof v.episode === 'number') {
        const base = parentUrl.endsWith('/') ? parentUrl : `${parentUrl}/`;
        url = `${base}${typeof v.season === 'number' ? `season-${v.season}/` : ''}episode-${v.episode}/`;
      } else if (!(typeof v.url === 'string' && v.url.startsWith(`${WEB}/`))) {
        missing++;
      }
    } else if (isObj(v.ids)) {
      url = simklUrl(here, v.ids as SimklIds);
      if (!url) missing++;
    } else if (v.simkl_id !== undefined) {
      url = simklUrl(here, { simkl_id: v.simkl_id as number });
    }
    if (url) out.simkl_url = url;

    for (const [k, child] of Object.entries(v)) {
      if (k === 'ids' || k === 'simkl_url') continue;
      if (typeof child === 'object' && child !== null) out[k] = walk(child, here, k, url ?? parentUrl);
    }
    if (!url) {
      for (const k of ['show', 'movie', 'anime']) {
        const child = out[k];
        if (isObj(child) && typeof child.simkl_url === 'string') {
          out.simkl_url = child.simkl_url;
          break;
        }
      }
    }
    return out;
  };

  return { value: walk(value, section, undefined, undefined) as Linked<T>, missingLinks: missing };
}
