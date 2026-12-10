// One wiki across several folders: the query loader reads a page in another
// wiki folder by its full vault path, not under the home folder.

import { describe, it, expect } from 'vitest';
import { loadRelevantPagesForQueryWithPaths } from '../../../wiki/query-engine/pipeline/load-pages';

const files: Record<string, string> = {
  'wiki/entities/Alpha.md': '# Alpha\n\nHome body.',
  'topics/music/entities/Beta.md': '# Beta\n\nOther body.',
};
const reader = { tryReadFile: async (p: string) => files[p] ?? null };

describe('loadRelevantPagesForQueryWithPaths across wiki folders', () => {
  it('a string folder keeps the old behaviour', async () => {
    const out = await loadRelevantPagesForQueryWithPaths(['entities/Alpha'], 'wiki', reader, null);
    expect(out).toHaveLength(1);
    expect(out[0].path).toBe('entities/Alpha');
    expect(out[0].body.startsWith('## wiki/entities/Alpha\n')).toBe(true);
  });

  it('reads a page in another wiki folder by its full path', async () => {
    const out = await loadRelevantPagesForQueryWithPaths(
      ['entities/Alpha', 'topics/music/entities/Beta'], ['wiki', 'topics/music'], reader, null,
    );
    expect(out.map(p => p.path)).toEqual(['entities/Alpha', 'topics/music/entities/Beta']);
    expect(out[1].body).toContain('## topics/music/entities/Beta');
    expect(out[1].body).toContain('Other body.');
  });

  it('extracts the summary section for an entity page in another folder', async () => {
    const withSection = {
      tryReadFile: async (p: string) => p === 'topics/music/entities/Beta.md'
        ? '# Beta\n\n## Description\n\nShort description.\n\n## Details\n\nLong text.'
        : null,
    };
    const out = await loadRelevantPagesForQueryWithPaths(
      ['topics/music/entities/Beta'], ['wiki', 'topics/music'], withSection,
      { description: 'Description', definition: 'Definition' },
    );
    expect(out[0].body).toContain('Short description.');
    expect(out[0].body).not.toContain('Long text.');
  });
});
