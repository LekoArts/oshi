import { describe, expect, it } from 'vitest';
import { seasonsText } from '../../../src/tools/write/plan';

const eps = (n: number) => Array.from({ length: n }, (_, i) => ({ number: i + 1 }));

describe('seasonsText: long season/episode previews say what they leave out', () => {
  it('short lists are shown in full, with no remainder', () => {
    expect(seasonsText([{ number: 1 }, { number: 2, episodes: eps(3) }])).toBe('seasons 1; 2 (episodes 1, 2, 3)');
  });

  it('a season with many episodes ends with the exact number left out', () => {
    const text = seasonsText([{ number: 1, episodes: eps(200) }]);
    expect(text.length).toBeLessThanOrEqual(340);
    const shown = text.match(/episodes ([\d, ]+)\)/)![1]!.split(', ').length;
    expect(text).toMatch(new RegExp(` …and ${200 - shown} more episodes$`));
  });

  it('later seasons are counted, split into episodes and whole seasons', () => {
    const text = seasonsText([{ number: 1, episodes: eps(150) }, { number: 2, episodes: eps(10) }, { number: 3 }, { number: 4 }]);
    const shown = text.match(/episodes ([\d, ]+)\)/)![1]!.split(', ').length;
    expect(text).toMatch(new RegExp(` …and ${150 - shown + 10} more episodes and 2 more whole seasons$`));
  });

  it('never cuts a number in half', () => {
    const text = seasonsText([{ number: 1, episodes: eps(500) }]);
    expect(text).not.toContain('…,');
    expect(text.replace(/ …and .*$/, '')).toMatch(/\d\)$/);
  });
});
