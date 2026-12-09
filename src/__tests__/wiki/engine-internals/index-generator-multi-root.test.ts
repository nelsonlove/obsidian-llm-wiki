// One wiki across several folders: index.md in the home folder lists pages
// from every wiki folder. Home pages keep their home-relative link; a page in
// another folder links by its full vault path.

import { describe, it, expect, vi } from 'vitest';
import { TFile } from 'obsidian';
import { IndexGenerator } from '../../../wiki/engine-internals/index-generator';
import { parseIndexForPages } from '../../../core/index-search';

function fileAt(path: string): { path: string; basename: string } {
  return { path, basename: path.split('/').pop()!.replace(/\.md$/, '') };
}

describe('IndexGenerator across wiki folders', () => {
  it('lists pages from two roots in one index in the home folder', async () => {
    const writeFile = vi.fn().mockResolvedValue(undefined);
    const gen = new IndexGenerator({
      wikiFolder: 'wiki',
      wikiLanguage: 'en',
      readFile: vi.fn().mockResolvedValue('# T\n\nSummary line.'),
      writeFile,
    });
    await gen.generateFlatIndex(
      // eslint-disable-next-line obsidianmd/no-tfile-tfolder-cast -- test stub: object structurally matches TFile
      [fileAt('wiki/entities/Alpha.md') as unknown as TFile, fileAt('topics/music/entities/Beta.md') as unknown as TFile],
      // eslint-disable-next-line obsidianmd/no-tfile-tfolder-cast -- test stub: object structurally matches TFile
      [fileAt('topics/music/concepts/Gamma.md') as unknown as TFile],
      [],
    );
    const [path, content] = writeFile.mock.calls[0] as [string, string];
    expect(path).toBe('wiki/index.md');
    expect(content).toContain('- [[entities/Alpha|Alpha]] - Summary line.');
    expect(content).toContain('- [[topics/music/entities/Beta|Beta]] - Summary line.');
    expect(content).toContain('- [[topics/music/concepts/Gamma|Gamma]] - Summary line.');
    // The query path parses the same lines back.
    const parsed = parseIndexForPages(content).map(p => p.path);
    expect(parsed).toEqual(['entities/Alpha', 'topics/music/entities/Beta', 'topics/music/concepts/Gamma']);
  });
});
