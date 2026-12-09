// One wiki across several folders: the page index reads every root.

import { describe, it, expect } from 'vitest';
import { WikiPageIndex, getExistingWikiPages } from '../../../wiki/lint/get-existing-pages';
import type { App } from 'obsidian';

function makeApp(files: Record<string, string>): App {
  return {
    vault: {
      getMarkdownFiles: () => Object.keys(files).map(path => ({
        path,
        basename: path.split('/').pop()!.replace(/\.md$/, ''),
        stat: { ctime: 0, mtime: 1, size: files[path].length },
      })),
      read: async (f: { path: string }) => files[f.path],
    },
  } as unknown as App;
}

const page = (title: string) => `---\ntype: entity\n---\n# ${title}\n\nBody.`;

const files = {
  'wiki/entities/alpha.md': page('Alpha'),
  'wiki/index.md': '# Wiki Index',
  'topics/music/entities/beta.md': page('Beta'),
  'topics/music/concepts/gamma.md': page('Gamma'),
  'topics/other/entities/delta.md': page('Delta'),
  // The user's own note in a wiki folder: not a wiki page (shape 1).
  'topics/music/rehearsal notes.md': page('Rehearsal notes'),
};

describe('WikiPageIndex across roots', () => {
  it('with a string it reads only that folder, as before', async () => {
    const pages = await getExistingWikiPages(makeApp(files), 'wiki');
    expect(pages.map(p => p.path)).toEqual(['wiki/entities/alpha.md']);
    expect(pages[0].wikiLink).toBe('[[entities/alpha|alpha]]');
  });

  it('with roots it reads every root, home first in the roots list', async () => {
    const idx = new WikiPageIndex(makeApp(files), () => ['wiki', 'topics/music']);
    const pages = await idx.pages();
    expect(pages.map(p => p.path).sort()).toEqual([
      'topics/music/concepts/gamma.md',
      'topics/music/entities/beta.md',
      'wiki/entities/alpha.md',
    ]);
  });

  it('a page in another root links by its full vault path', async () => {
    const pages = await getExistingWikiPages(makeApp(files), 'wiki', ['wiki', 'topics/music']);
    const beta = pages.find(p => p.title === 'beta')!;
    expect(beta.wikiLink).toBe('[[topics/music/entities/beta|beta]]');
    const alpha = pages.find(p => p.title === 'alpha')!;
    expect(alpha.wikiLink).toBe('[[entities/alpha|alpha]]');
  });
});

describe('a user note in another wiki folder', () => {
  it('is not in the page index: only entities/ and concepts/ are wiki content there', async () => {
    const pages = await getExistingWikiPages(makeApp(files), 'wiki', ['wiki', 'topics/music']);
    expect(pages.map(p => p.path)).not.toContain('topics/music/rehearsal notes.md');
  });
});
