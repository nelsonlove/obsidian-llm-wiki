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
});
