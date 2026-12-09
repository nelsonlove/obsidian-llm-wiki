// Review of PR #2, round 8, finding 1: with more than one wiki folder, the
// polluted-page rename must not make the same entities|concepts/<slug> path
// in two folders (a home-relative link to it would resolve by suffix to
// either), and it rewrites links in both forms a home page is linked by.

import { describe, it, expect } from 'vitest';
import { fixPollutedPage } from '../../../wiki/lint/fix-polluted-page';
import type { EngineContext } from '../../../types';

function makeCtx(files: Record<string, string>, roots: string[]) {
  const store = new Map(Object.entries(files));
  const deleted: string[] = [];
  const ctx = {
    settings: { wikiFolder: 'wiki' },
    tryReadFile: async (p: string) => store.get(p) ?? null,
    createOrUpdateFile: async (p: string, c: string) => { store.set(p, c); },
    deleteFile: async (p: string) => { deleted.push(p); store.delete(p); },
    getExistingWikiPages: async () => [...store.keys()].map(path => ({ path, title: '', wikiLink: '' })),
    getWikiRoots: () => roots.map((path, i) => ({ path, home: i === 0, description: '' })),
  } as unknown as EngineContext;
  return { ctx, store, deleted };
}

describe('fixPollutedPage across wiki folders', () => {
  it('refuses a rename to a slug another wiki folder already holds', async () => {
    const { ctx, store, deleted } = makeCtx({
      'wiki/entities/entitiesx.md': '# X',
      'topics/music/entities/x.md': '# X there',
    }, ['wiki', 'topics/music']);
    const result = await fixPollutedPage(ctx, 'wiki/entities/entitiesx.md', 'x');
    expect(result).toMatch(/^cannot fix/);
    expect(store.has('wiki/entities/x.md')).toBe(false);
    expect(deleted).toEqual([]);
  });

  it('rewrites links in the home-relative and the full-path form', async () => {
    const { ctx, store } = makeCtx({
      'wiki/entities/entitiesy.md': '# Y',
      'wiki/concepts/c.md': 'See [[entities/entitiesy|Y]] and [[wiki/entities/entitiesy|Y]].',
    }, ['wiki', 'topics/music']);
    await fixPollutedPage(ctx, 'wiki/entities/entitiesy.md', 'y');
    expect(store.get('wiki/concepts/c.md')).toBe('See [[entities/y|Y]] and [[entities/y|Y]].');
  });
});
