// One wiki across several folders, through the real engine.
//
// Back-compat pin: with no extra rows the index is byte-identical to what the
// single-folder engine wrote. With a row, index.md in the home folder lists
// pages from every wiki folder, and the page index reads them all.

import { describe, it, expect } from 'vitest';
import { createWikiEngineHarness } from '../__support__/wiki-engine-harness';

const page = (title: string, summary: string) =>
  `---\ntype: entity\naliases: []\n---\n# ${title}\n\n${summary}\n`;

const baseFiles = {
  'wiki/entities/alpha.md': page('Alpha', 'Alpha summary.'),
  'wiki/concepts/theta.md': page('Theta', 'Theta summary.'),
  'topics/music/entities/beta.md': page('Beta', 'Beta summary.'),
  'topics/music/concepts/gamma.md': page('Gamma', 'Gamma summary.'),
};

describe('wiki folders through the engine', () => {
  it('with no extra rows, index.md lists the home folder only, as before', async () => {
    const h = createWikiEngineHarness({ files: baseFiles });
    await h.engine.generateIndexFromEngine();
    const index = h.files.get('wiki/index.md')!;
    expect(index).toBe(
      '# Wiki Index\n\n' +
      '> ' + index.split('\n')[2].slice(2) + '\n\n' +
      '> Note: Text in backticks after page names shows aliases — alternative names, abbreviations, or translations.\n\n' +
      '\n## Entities\n\n- [[entities/alpha|alpha]] - Alpha summary.\n' +
      '\n## Concepts\n\n- [[concepts/theta|theta]] - Theta summary.\n' +
      '\n## Sources\n\n',
    );
    const pages = await h.engine.getExistingWikiPages();
    expect(pages.map(p => p.path).sort()).toEqual(['wiki/concepts/theta.md', 'wiki/entities/alpha.md']);
  });

  it('with a folder row, one index in the home folder lists pages from both folders', async () => {
    const h = createWikiEngineHarness({
      files: baseFiles,
      settings: { wikiFolderRows: [{ id: 'r1', type: 'folder', value: 'topics/music' }] },
    });
    await h.engine.generateIndexFromEngine();
    const index = h.files.get('wiki/index.md')!;
    expect(index).toContain('- [[entities/alpha|alpha]] - Alpha summary.');
    expect(index).toContain('- [[topics/music/entities/beta|beta]] - Beta summary.');
    expect(index).toContain('- [[topics/music/concepts/gamma|gamma]] - Gamma summary.');
    expect(h.files.has('topics/music/index.md')).toBe(false);

    const pages = await h.engine.getExistingWikiPages();
    expect(pages.map(p => p.path).sort()).toEqual([
      'topics/music/concepts/gamma.md',
      'topics/music/entities/beta.md',
      'wiki/concepts/theta.md',
      'wiki/entities/alpha.md',
    ]);
  });
});
