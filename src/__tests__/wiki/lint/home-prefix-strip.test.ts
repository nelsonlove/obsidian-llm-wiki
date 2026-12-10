// Review of PR #2, round 2, finding 2: `path.replace(wikiFolder + '/', '')`
// strips the first occurrence ANYWHERE in the path, so a wiki folder such as
// `archive/wiki` (with the home folder `wiki`) became `archive/entities/x`.
// Only a leading home prefix is stripped.

import { describe, it, expect } from 'vitest';
import { stripHomePrefix, wikiRelPath } from '../../../core/wiki-roots';
import { scanOrphans, scanDeadLinks } from '../../../wiki/lint/scanners';
import { buildDeadLinkReplacement } from '../../../core/dead-link-detector';
import type { ScannerPage } from '../../../wiki/lint/types';

const page = (path: string, content: string): ScannerPage => ({
  path, content, basename: path.split('/').pop()!.replace(/\.md$/, ''),
});

describe('only a leading home prefix is stripped', () => {
  it('stripHomePrefix and wikiRelPath leave archive/wiki alone', () => {
    expect(stripHomePrefix('wiki/entities/x.md', 'wiki')).toBe('entities/x.md');
    expect(stripHomePrefix('archive/wiki/entities/x.md', 'wiki')).toBe('archive/wiki/entities/x.md');
    expect(wikiRelPath('archive/wiki/entities/x.md', 'wiki')).toBe('archive/wiki/entities/x');
  });

  it('scanOrphans: a page in archive/wiki linked by its full path is not an orphan', () => {
    const pages = new Map<string, ScannerPage>([
      ['wiki/entities/a.md', page('wiki/entities/a.md', '# A\n\nSee [[archive/wiki/entities/x]].')],
      ['archive/wiki/entities/x.md', page('archive/wiki/entities/x.md', '# X\n\nSee [[entities/a]].')],
    ]);
    expect(scanOrphans(pages, 'wiki')).not.toContain('archive/wiki/entities/x.md');
  });

  // Review of PR #2, round 8, finding 1: with more than one wiki folder a
  // home page is linked by its full vault path; that link counts too.
  it('scanOrphans: a home page linked by its full vault path is not an orphan', () => {
    const pages = new Map<string, ScannerPage>([
      ['wiki/entities/a.md', page('wiki/entities/a.md', '# A\n\nSee [[wiki/entities/b|B]].')],
      ['wiki/entities/b.md', page('wiki/entities/b.md', '# B\n\nSee [[entities/a]].')],
    ]);
    expect(scanOrphans(pages, 'wiki')).toEqual([]);
  });

  it('scanDeadLinks names a dead link\'s source by its own path', () => {
    const pages = new Map<string, ScannerPage>([
      ['archive/wiki/entities/x.md', page('archive/wiki/entities/x.md', '# X\n\nSee [[entities/nowhere]].')],
    ]);
    const dead = scanDeadLinks(pages, new Set<string>(), new Set<string>(), 'wiki');
    expect(dead.map(d => d.source)).toEqual(['archive/wiki/entities/x']);
  });

  it('buildDeadLinkReplacement keeps the full path of a page in archive/wiki', () => {
    expect(buildDeadLinkReplacement({ path: 'archive/wiki/entities/x.md', title: 'x' }, 'wiki'))
      .toBe('[[archive/wiki/entities/x|x]]');
  });
});
