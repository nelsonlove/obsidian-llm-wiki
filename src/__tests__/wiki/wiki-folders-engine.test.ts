// One wiki across several folders, through the real engine.
//
// Back-compat pin: with no extra rows the index is byte-identical to what the
// single-folder engine wrote. With a row, index.md in the home folder lists
// pages from every wiki folder, and the page index reads them all.

import { describe, it, expect } from 'vitest';
import { createWikiEngineHarness } from '../__support__/wiki-engine-harness';
import { buildCoCitationGraph } from '../../core/co-citation';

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

  // Review of PR #2, round 2, finding 7: between runs the wiki folders are
  // computed once, and computed again after a settings or folder change.
  it('caches the wiki folders until the rows or the vault folders change', () => {
    const h = createWikiEngineHarness({
      files: baseFiles,
      settings: { wikiFolderRows: [{ id: 'r1', type: 'folder', value: 'topics/music' }] },
    });
    const engine = h.engine as unknown as {
      settings: Record<string, unknown>;
      getWikiRootPaths(): string[];
      invalidateWikiRoots(): void;
      updateSettings(s: unknown): boolean;
    };
    const scans = () => h.stats.vaultMarkdownScans;
    expect(engine.getWikiRootPaths()).toEqual(['wiki', 'topics/music']);
    const afterFirst = scans();
    engine.getWikiRootPaths();
    expect(scans()).toBe(afterFirst);

    engine.invalidateWikiRoots();
    engine.getWikiRootPaths();
    expect(scans()).toBe(afterFirst + 1);

    engine.updateSettings({ ...engine.settings, wikiFolderRows: [] });
    expect(engine.getWikiRootPaths()).toEqual(['wiki']);
  });

  // Review of PR #2, finding 9: a page written in another wiki folder during a
  // run joins the run's co-citation graph, keyed by its link form.
  it('a page written in another wiki folder joins the co-citation run', () => {
    const h = createWikiEngineHarness({
      files: baseFiles,
      settings: { wikiFolderRows: [{ id: 'r1', type: 'folder', value: 'topics/music' }] },
    });
    const engine = h.engine as unknown as {
      coCitationRun: { key: object; graph: ReturnType<typeof buildCoCitationGraph>; paths: Set<string> } | null;
      recordCoCitationWrite(path: string, content: string): void;
    };
    engine.coCitationRun = { key: {}, graph: buildCoCitationGraph({ edges: new Map() } as never), paths: new Set() };
    engine.recordCoCitationWrite('topics/music/entities/delta.md', page('Delta', 'See [[entities/alpha]].'));
    engine.recordCoCitationWrite('topics/music/rehearsal notes.md', 'A user note.');
    expect([...engine.coCitationRun.paths]).toEqual(['topics/music/entities/delta']);
  });

  // Review of PR #2, round 4, finding 1: the summary is written before its
  // new pages are filed, so it links them by their home path. The end-of-run
  // pass re-points those links to where the pages landed.
  it('the end-of-run pass re-points the summary to a new page filed in another folder', async () => {
    const h = createWikiEngineHarness({
      files: {
        ...baseFiles,
        'wiki/sources/session.md': '---\ntype: source\n---\n# Session\n\n## Pages\n\n- [[entities/delta|delta]]\n- [[entities/alpha|alpha]]\n',
        'topics/music/entities/delta.md': page('Delta', 'Delta summary.'),
      },
      settings: { wikiFolderRows: [{ id: 'r1', type: 'folder', value: 'topics/music' }] },
    });
    await h.engine.repointLinksAfterRun(['wiki/sources/session.md', 'topics/music/entities/delta.md', 'wiki/entities/alpha.md']);
    const summary = h.files.get('wiki/sources/session.md')!;
    expect(summary).toContain('- [[topics/music/entities/delta|delta]]');
    expect(summary).toContain('- [[entities/alpha|alpha]]');
  });
});
