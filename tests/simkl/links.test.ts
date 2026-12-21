import { describe, expect, it } from 'vitest';
import { attachLinks, simklId, simklUrl } from '../../src/simkl/links';

// Shapes taken from the OpenAPI examples in tests/fixtures/simkl-openapi.json.
describe('links', () => {
  it('simklId prefers ids.simkl and falls back to ids.simkl_id', () => {
    expect(simklId({ simkl: 297, simkl_id: 1 })).toBe(297);
    expect(simklId({ simkl_id: 342994 })).toBe(342994);
    expect(simklId({ slug: 'charmed' })).toBeUndefined();
  });

  it('builds the URL with and without a slug', () => {
    expect(simklUrl('tv', { simkl: 297, slug: 'charmed' })).toBe('https://simkl.com/tv/297/charmed');
    expect(simklUrl('movies', { simkl_id: 342994 })).toBe('https://simkl.com/movies/342994/');
  });

  it('search results (ids.simkl_id, endpoint_type, empty type) link to the right section', () => {
    const search = [
      { title: 'John Wick', year: 2014, endpoint_type: 'movies', type: '', ids: { simkl_id: 342994, slug: 'john-wick' } },
      { title: 'Cowboy Bebop', type: '', ids: { simkl_id: 37089, slug: 'cowboy-bebop' } },
    ];
    const { value, missingLinks } = attachLinks(search, { section: 'anime' });
    expect(value[0]).toMatchObject({ simkl_url: 'https://simkl.com/movies/342994/john-wick' });
    expect(value[1]).toMatchObject({ simkl_url: 'https://simkl.com/anime/37089/cowboy-bebop' });
    expect(missingLinks).toBe(0);
  });

  it('type "show" takes the section from the request context; sync wrappers get the child link', () => {
    const allItems = {
      shows: [{ status: 'plantowatch', show: { title: 'Charmed', type: 'show', ids: { simkl: 297, slug: 'charmed' } } }],
      anime: [{ status: 'completed', show: { title: 'Cowboy Bebop', ids: { simkl: 37089, slug: 'cowboy-bebop' } } }],
      movies: [{ status: 'completed', movie: { title: 'Heat', ids: { simkl: 53536, slug: 'heat' } } }],
    };
    const tv = attachLinks(allItems.shows, { section: 'tv' }).value;
    expect(tv[0].show).toMatchObject({ simkl_url: 'https://simkl.com/tv/297/charmed' });
    expect(tv[0]).toMatchObject({ simkl_url: 'https://simkl.com/tv/297/charmed' });
    const whole = attachLinks(allItems, { section: 'tv' }).value;
    expect(whole.anime[0].show).toMatchObject({ simkl_url: 'https://simkl.com/anime/37089/cowboy-bebop' });
    expect(whole.movies[0]).toMatchObject({ simkl_url: 'https://simkl.com/movies/53536/heat' });
  });

  it('episodes nested in a show link under the show, never under their own episode id', () => {
    const show = {
      title: 'The Walking Dead',
      type: 'show',
      ids: { simkl: 2090, slug: 'the-walking-dead' },
      episodes: [
        { title: 'Days Gone Bye', season: 1, episode: 1, type: 'episode', ids: { simkl_id: 310766 } },
      ],
    };
    const { value, missingLinks } = attachLinks(show, { section: 'tv' });
    expect(value.simkl_url).toBe('https://simkl.com/tv/2090/the-walking-dead');
    expect(value.episodes[0].simkl_url).toBe('https://simkl.com/tv/2090/the-walking-dead/season-1/episode-1/');
    expect(missingLinks).toBe(0);
  });

  it('a bare episode list with a parent context links each episode; without one it is counted missing', () => {
    const eps = [{ title: 'Days Gone Bye', season: 1, episode: 1, type: 'episode', ids: { simkl_id: 310766 } }];
    expect(attachLinks(eps, { section: 'tv' }).missingLinks).toBe(1);
    expect(attachLinks(eps, { section: 'tv' }).value[0]).not.toHaveProperty('simkl_url');
  });

  it('calendar entries with a top-level simkl_id get a link', () => {
    const cal = { calendar: [{ simkl_id: 513266, date: '2026-10-29T21:00:00Z', episode: { season: 22, episode: 9 } }] };
    const { value } = attachLinks(cal, { section: 'tv' });
    expect(value.calendar[0].simkl_url).toBe('https://simkl.com/tv/513266/');
    expect((value.calendar[0].episode as { simkl_url?: string }).simkl_url).toBe(
      'https://simkl.com/tv/513266/season-22/episode-9/',
    );
  });

  it('items with ids but no Simkl id are left unlinked and counted', () => {
    const { value, missingLinks } = attachLinks([{ title: 'x', ids: { imdb: 'tt1' } }], { section: 'movies' });
    expect(value[0]).not.toHaveProperty('simkl_url');
    expect(missingLinks).toBe(1);
  });

  it('does not mutate its input', () => {
    const input = { title: 'Heat', ids: { simkl: 53536 } };
    attachLinks(input, { section: 'movies' });
    expect(input).not.toHaveProperty('simkl_url');
  });
});
