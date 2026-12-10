import { describe, it, expect } from 'vitest';
import { buildVaultResolver, repointFolderTypedLinks } from '../../core/related-link-corrector';
import { kindOf } from '../../core/related-shaping';

describe('kindOf across wiki folders', () => {
  it('reads the kind from the segment after another wiki folder', () => {
    expect(kindOf('concepts/x')).toBe('concept');
    expect(kindOf('topics/music/concepts/x')).toBe('concept');
    expect(kindOf('topics/music/entities/x')).toBe('entity');
  });
});

const pages = [
  { path: 'wiki/entities/alpha.md', title: 'alpha', aliases: [] },
  { path: 'topics/music/entities/beta.md', title: 'beta', aliases: ['B-Prime'] },
  { path: 'topics/music/schema-notes.md', title: 'schema-notes', aliases: [] },
];

describe('buildVaultResolver across wiki folders', () => {
  it('resolves a home page to its home-relative path, as before', () => {
    const resolve = buildVaultResolver({ wikiFolder: 'wiki', pages });
    expect(resolve('alpha')).toBe('entities/alpha');
  });

  it('resolves a page in another wiki folder to its full vault path', () => {
    const resolve = buildVaultResolver({ wikiFolder: 'wiki', pages });
    expect(resolve('beta')).toBe('topics/music/entities/beta');
    expect(resolve('B-Prime')).toBe('topics/music/entities/beta');
  });

  it('ignores a page outside entities/ and concepts/', () => {
    const resolve = buildVaultResolver({ wikiFolder: 'wiki', pages });
    expect(resolve('schema-notes')).toBeUndefined();
  });

  it('re-points a folder-typed link to the page in the other folder', () => {
    const r = repointFolderTypedLinks('See [[entities/beta]].', { wikiFolder: 'wiki', pages });
    expect(r.content).toBe('See [[topics/music/entities/beta|beta]].');
    expect(r.moved).toBe(1);
  });

  // Review of PR #2, round 4, finding 7: a title that is ambiguous only
  // because another wiki folder has it too resolves to the home page.
  it('prefers the home page when another wiki folder has the same title', () => {
    const resolve = buildVaultResolver({
      wikiFolder: 'wiki',
      pages: [
        { path: 'topics/music/entities/bass.md', title: 'bass', aliases: ['Low End'] },
        { path: 'wiki/entities/bass.md', title: 'bass', aliases: ['Low End'] },
      ],
    });
    expect(resolve('bass')).toBe('entities/bass');
    expect(resolve('Low End')).toBe('entities/bass');
    const r = repointFolderTypedLinks('See [[concepts/bass]].', {
      wikiFolder: 'wiki',
      pages: [
        { path: 'topics/music/entities/bass.md', title: 'bass', aliases: [] },
        { path: 'wiki/entities/bass.md', title: 'bass', aliases: [] },
      ],
    });
    expect(r.content).toBe('See [[entities/bass|bass]].');
  });

  // Review of PR #2, round 5, finding 5: the order is home titles, home
  // aliases, other titles, other aliases.
  it('a home alias wins over a title in another wiki folder', () => {
    const resolve = buildVaultResolver({
      wikiFolder: 'wiki',
      pages: [
        { path: 'topics/music/entities/Low End.md', title: 'Low End', aliases: [] },
        { path: 'wiki/entities/bass.md', title: 'bass', aliases: ['Low End'] },
      ],
    });
    expect(resolve('Low End')).toBe('entities/bass');
  });

  it('two pages of one name in two other wiki folders stay ambiguous', () => {
    const resolve = buildVaultResolver({
      wikiFolder: 'wiki',
      pages: [
        { path: 'topics/music/entities/bass.md', title: 'bass', aliases: [] },
        { path: 'topics/fish/entities/bass.md', title: 'bass', aliases: [] },
      ],
    });
    expect(resolve('bass')).toBeUndefined();
  });

  it('two home pages of one name stay ambiguous, whatever another folder holds', () => {
    const resolve = buildVaultResolver({
      wikiFolder: 'wiki',
      pages: [
        { path: 'wiki/entities/bass.md', title: 'bass', aliases: [] },
        { path: 'wiki/concepts/bass.md', title: 'bass', aliases: [] },
        { path: 'topics/music/entities/bass.md', title: 'bass', aliases: [] },
      ],
    });
    expect(resolve('bass')).toBeUndefined();
  });
});
