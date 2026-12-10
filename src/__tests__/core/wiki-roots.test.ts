import { describe, it, expect } from 'vitest';
import {
  globToRegExp,
  compileWikiFolderRow,
  computeWikiRoots,
  getWikiRoots,
  getWikiRootPaths,
  rootOf,
  unprefixOtherRootLinks,
  resolveWikiRelPath,
  wikiRelPath,
  claimingRow,
  rowMatchPreview,
  rowTwinPages,
  plannedPagePath,
} from '../../core/wiki-roots';
import type { WikiFolderRow } from '../../types';

const row = (type: WikiFolderRow['type'], value: string, description?: string, id = value): WikiFolderRow =>
  ({ id, type, value, ...(description !== undefined ? { description } : {}) });

describe('globToRegExp', () => {
  it('matches the whole path, not a part of it', () => {
    expect(globToRegExp('topics').test('topics')).toBe(true);
    expect(globToRegExp('topics').test('my-topics')).toBe(false);
    expect(globToRegExp('topics').test('topics/a')).toBe(false);
  });

  it('`*` matches inside one path segment only', () => {
    const re = globToRegExp('topics/*');
    expect(re.test('topics/music')).toBe(true);
    expect(re.test('topics/music/jazz')).toBe(false);
    expect(re.test('topics')).toBe(false);
  });

  it('`**` matches across segments', () => {
    const re = globToRegExp('topics/**');
    expect(re.test('topics/music')).toBe(true);
    expect(re.test('topics/music/jazz')).toBe(true);
  });

  it('`**/` also matches zero segments', () => {
    const re = globToRegExp('**/wiki');
    expect(re.test('wiki')).toBe(true);
    expect(re.test('a/b/wiki')).toBe(true);
    expect(re.test('a/b/wikis')).toBe(false);
  });

  it('`?` matches one character that is not a slash', () => {
    const re = globToRegExp('area-?');
    expect(re.test('area-1')).toBe(true);
    expect(re.test('area-12')).toBe(false);
    expect(re.test('area-/')).toBe(false);
  });

  it('escapes regex metacharacters in literal parts', () => {
    const re = globToRegExp('a.b (c)+');
    expect(re.test('a.b (c)+')).toBe(true);
    expect(re.test('aXb (c)+')).toBe(false);
  });
});

describe('compileWikiFolderRow', () => {
  // Review of PR #2, round 5, finding 9: slashes alone name no folder.
  it('an all-slashes value is empty for every row type', () => {
    for (const type of ['folder', 'glob', 'regex'] as const) {
      expect(compileWikiFolderRow(row(type, '///'))).toEqual({ ok: false, error: 'empty' });
      expect(compileWikiFolderRow(row(type, ' / '))).toEqual({ ok: false, error: 'empty' });
    }
  });

  it('a folder row matches exactly that folder, trailing slash ignored', () => {
    const c = compileWikiFolderRow(row('folder', 'notes/music/'));
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.test('notes/music')).toBe(true);
    expect(c.test('notes/music/jazz')).toBe(false);
    expect(c.test('notes')).toBe(false);
  });

  it('a glob row matches by glob', () => {
    const c = compileWikiFolderRow(row('glob', 'topics/*'));
    expect(c.ok && c.test('topics/music')).toBe(true);
  });

  it('a regex row is tested against the whole path', () => {
    const c = compileWikiFolderRow(row('regex', 'area-\\d+'));
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.test('area-12')).toBe(true);
    expect(c.test('x/area-12')).toBe(false);
    expect(c.test('area-12x')).toBe(false);
  });

  it('an invalid regex gives an error and matches nothing', () => {
    const c = compileWikiFolderRow(row('regex', 'area-('));
    expect(c.ok).toBe(false);
    if (c.ok) return;
    expect(c.error.length).toBeGreaterThan(0);
  });

  it('an empty value is an error', () => {
    expect(compileWikiFolderRow(row('folder', '  ')).ok).toBe(false);
    expect(compileWikiFolderRow(row('glob', '')).ok).toBe(false);
    expect(compileWikiFolderRow(row('regex', '')).ok).toBe(false);
  });
});

describe('computeWikiRoots', () => {
  const folders = [
    'wiki', 'wiki/entities', 'wiki/concepts', 'wiki/sources', 'wiki/schema',
    'topics', 'topics/music', 'topics/music/entities', 'topics/music/concepts',
    'topics/music/jazz', 'topics/food', 'notes', 'notes/sources',
  ];

  it('with no rows, the home folder is the only root', () => {
    const roots = computeWikiRoots('wiki', '', [], folders);
    expect(roots).toEqual([{ path: 'wiki', home: true, description: '' }]);
  });

  it('the home folder comes first and carries its description', () => {
    const roots = computeWikiRoots('wiki', 'General pages', [row('folder', 'topics/food', 'Cooking')], folders);
    expect(roots.map(r => r.path)).toEqual(['wiki', 'topics/food']);
    expect(roots[0]).toMatchObject({ home: true, description: 'General pages' });
    expect(roots[1]).toMatchObject({ home: false, description: 'Cooking', rowId: 'topics/food' });
  });

  it('a glob row adds every folder it matches, in path order', () => {
    const roots = computeWikiRoots('wiki', '', [row('glob', 'topics/*')], folders);
    expect(roots.map(r => r.path)).toEqual(['wiki', 'topics/food', 'topics/music']);
  });

  it('drops folders inside another root, so no page is counted twice', () => {
    const roots = computeWikiRoots('wiki', '', [row('glob', 'topics/**')], folders);
    expect(roots.map(r => r.path)).toEqual(['wiki', 'topics/food', 'topics/music']);
  });

  it('drops the home folder, its subfolders and its parents', () => {
    const roots = computeWikiRoots('notes/wiki', '', [row('glob', '**')], ['notes', 'notes/wiki', 'notes/wiki/entities', 'other']);
    expect(roots.map(r => r.path)).toEqual(['notes/wiki', 'other']);
  });

  it('drops folders with a reserved name segment', () => {
    const roots = computeWikiRoots('wiki', '', [row('glob', '*/*')], folders);
    // notes/sources and wiki/* are dropped; topics/* kept
    expect(roots.map(r => r.path)).toEqual(['wiki', 'topics/food', 'topics/music']);
  });

  it('the first row wins when two rows overlap', () => {
    const roots = computeWikiRoots('wiki', '', [
      row('folder', 'topics/music', 'first'),
      row('glob', 'topics/**', 'second'),
    ], folders);
    expect(roots.find(r => r.path === 'topics/music')?.description).toBe('first');
    expect(roots.map(r => r.path)).toEqual(['wiki', 'topics/music', 'topics/food']);
  });

  it('a folder row counts even when the folder does not exist yet', () => {
    const roots = computeWikiRoots('wiki', '', [row('folder', 'new-area')], folders);
    expect(roots.map(r => r.path)).toEqual(['wiki', 'new-area']);
  });

  it('an invalid row matches nothing and does not throw', () => {
    const roots = computeWikiRoots('wiki', '', [row('regex', '('), row('folder', 'notes')], folders);
    expect(roots.map(r => r.path)).toEqual(['wiki', 'notes']);
  });

  it('drops the config folder', () => {
    const roots = computeWikiRoots('wiki', '', [row('glob', '*')], ['.obsidian', 'wiki', 'a'], '.obsidian');
    expect(roots.map(r => r.path)).toEqual(['wiki', 'a']);
  });
});

describe('getWikiRoots', () => {
  it('with no rows it does not list vault folders', () => {
    const app = { vault: { getAllFolders: () => { throw new Error('should not be called'); } } };
    expect(getWikiRootPaths(app, { wikiFolder: 'wiki', wikiFolderRows: [] })).toEqual(['wiki']);
  });

  it('tolerates a missing rows field (old data.json)', () => {
    const app = { vault: {} };
    expect(getWikiRootPaths(app, { wikiFolder: 'wiki' } as never)).toEqual(['wiki']);
  });

  it('uses getAllFolders when present', () => {
    const app = { vault: { getAllFolders: () => [{ path: 'topics' }, { path: 'topics/a' }], configDir: '.obsidian' } };
    const roots = getWikiRoots(app, { wikiFolder: 'wiki', wikiFolderRows: [row('glob', 'topics/*')] });
    expect(roots.map(r => r.path)).toEqual(['wiki', 'topics/a']);
  });

  it('falls back to folders derived from markdown files', () => {
    const app = { vault: { getMarkdownFiles: () => [{ path: 'topics/a/entities/x.md' }, { path: 'top.md' }] } };
    expect(getWikiRootPaths(app, { wikiFolder: 'wiki', wikiFolderRows: [row('glob', 'topics/*')] })).toEqual(['wiki', 'topics/a']);
  });

  // Review of PR #2, round 6: the home folder is the stored setting value
  // with rows and without, so a caller that compares a root with
  // `settings.wikiFolder` gets the same answer either way.
  it('keeps the home folder as stored, with rows and without', () => {
    const app = { vault: { getAllFolders: () => [{ path: 'topics' }] } };
    expect(getWikiRootPaths(app, { wikiFolder: 'wiki/', wikiFolderRows: [] })).toEqual(['wiki/']);
    const roots = getWikiRoots(app, { wikiFolder: 'wiki/', wikiHomeDescription: 'Main', wikiFolderRows: [row('folder', 'topics'), row('folder', 'wiki/sub')] });
    expect(roots).toEqual([
      { path: 'wiki/', home: true, description: 'Main' },
      expect.objectContaining({ path: 'topics', home: false }),
    ]);
  });
});

// The query prompt tells the model to put the home folder in front of every
// link. A page in another wiki folder is shown by its full vault path, and a
// model that follows the rule writes the home folder in front of that path.
describe('unprefixOtherRootLinks', () => {
  it('drops a home prefix put in front of another wiki folder\'s page', () => {
    const answer = 'See [[wiki/topics/music/entities/beta|Beta]] and [[wiki/entities/alpha|Alpha]], also [[wiki/topics/music/concepts/gamma]].';
    expect(unprefixOtherRootLinks(answer, 'wiki', ['topics/music']))
      .toBe('See [[topics/music/entities/beta|Beta]] and [[wiki/entities/alpha|Alpha]], also [[topics/music/concepts/gamma]].');
  });

  it('leaves a link alone with one wiki folder, and a folder that only shares a name prefix', () => {
    const answer = '[[wiki/topics/music/entities/beta]] [[wiki/topics/musical/entities/x]]';
    expect(unprefixOtherRootLinks(answer, 'wiki', [])).toBe(answer);
    expect(unprefixOtherRootLinks(answer, 'wiki', ['topics/music']))
      .toBe('[[topics/music/entities/beta]] [[wiki/topics/musical/entities/x]]');
  });

  it('takes a folder name with regex characters as it is', () => {
    expect(unprefixOtherRootLinks('[[wiki/a.b (c)/entities/x]] [[wiki/aXb (c)/entities/x]]', 'wiki', ['a.b (c)']))
      .toBe('[[a.b (c)/entities/x]] [[wiki/aXb (c)/entities/x]]');
  });
});

describe('rootOf', () => {
  const roots = ['wiki', 'topics/music'];
  it('names the root a path is inside', () => {
    expect(rootOf('wiki/entities/a.md', roots)).toBe('wiki');
    expect(rootOf('topics/music/concepts/b.md', roots)).toBe('topics/music');
    expect(rootOf('topics/musical/b.md', roots)).toBeNull();
    expect(rootOf('other/x.md', roots)).toBeNull();
  });
});

describe('wiki-relative paths', () => {
  const roots = ['wiki', 'topics/music'];
  it('a home page keeps its home-relative form', () => {
    expect(wikiRelPath('wiki/entities/a.md', 'wiki')).toBe('entities/a');
  });
  it('a page in another root keeps its full vault path', () => {
    expect(wikiRelPath('topics/music/entities/a.md', 'wiki')).toBe('topics/music/entities/a');
  });
  it('resolves a home-relative path into the home folder', () => {
    expect(resolveWikiRelPath('entities/a', 'wiki', roots)).toBe('wiki/entities/a');
  });
  it('resolves a path in another root as is', () => {
    expect(resolveWikiRelPath('topics/music/entities/a', 'wiki', roots)).toBe('topics/music/entities/a');
  });
  it('keeps a path that already carries the home prefix', () => {
    expect(resolveWikiRelPath('wiki/entities/a', 'wiki', roots)).toBe('wiki/entities/a');
  });
});

describe('claimingRow (the "test a folder" box)', () => {
  const rows = [row('folder', 'topics/music', undefined, 'r1'), row('glob', 'topics/*', undefined, 'r2')];
  it('names the home folder for a path inside it', () => {
    expect(claimingRow('wiki', rows, 'wiki/entities')).toEqual({ kind: 'home' });
  });
  it('names the first row that matches', () => {
    expect(claimingRow('wiki', rows, 'topics/music')).toEqual({ kind: 'row', index: 0 });
    expect(claimingRow('wiki', rows, 'topics/food')).toEqual({ kind: 'row', index: 1 });
  });
  it('a path inside a matched folder is claimed by that row', () => {
    expect(claimingRow('wiki', rows, 'topics/food/entities')).toEqual({ kind: 'row', index: 1 });
  });
  it('says none when nothing matches', () => {
    expect(claimingRow('wiki', rows, 'elsewhere')).toEqual({ kind: 'none' });
  });
  it('says reserved for a reserved folder name', () => {
    expect(claimingRow('wiki', [row('folder', 'x/sources')], 'x/sources')).toEqual({ kind: 'reserved' });
  });

  // Review of PR #2, finding 8: the box agrees with the roots the wiki uses.
  it('nested rows: the row whose folder is the root claims, as computeWikiRoots decides', () => {
    const nested = [row('glob', 'topics/*/*', undefined, 'r1'), row('folder', 'topics/music', undefined, 'r2')];
    const folders = ['topics', 'topics/music', 'topics/music/jazz'];
    // Row 1's folder holds row 0's root, so computeWikiRoots drops it.
    expect(claimingRow('wiki', nested, 'topics/music/jazz', folders)).toEqual({ kind: 'row', index: 0 });
    expect(claimingRow('wiki', nested, 'topics/music/jazz/entities', folders)).toEqual({ kind: 'row', index: 0 });
    // Review of PR #2, round 4, finding 4: the box says why row 1 is refused.
    expect(claimingRow('wiki', nested, 'topics/music', folders)).toEqual({ kind: 'refused', index: 1, reason: 'nested' });
  });

  it('the config folder is never claimed, and the box says why', () => {
    expect(claimingRow('wiki', [row('glob', '*')], '.obsidian', ['.obsidian'], '.obsidian'))
      .toEqual({ kind: 'refused', index: 0, reason: 'config' });
  });

  it('a row that names a parent of the home folder is refused for that', () => {
    expect(claimingRow('notes/wiki', [row('folder', 'notes')], 'notes')).toEqual({ kind: 'refused', index: 0, reason: 'home' });
  });
});

describe('computeWikiRoots refusals (review of PR #2, round 4, finding 4)', () => {
  it('tells the caller each candidate it refuses, with the reason', () => {
    const refused: Array<{ path: string; rowIndex: number; reason: string }> = [];
    computeWikiRoots(
      'notes/wiki', '',
      [row('folder', 'topics/music'), row('glob', '**')],
      ['.obsidian', 'notes', 'notes/wiki', 'topics', 'topics/music', 'topics/music/jazz', 'x', 'x/sources'],
      '.obsidian',
      (path, rowIndex, reason) => { refused.push({ path, rowIndex, reason }); },
    );
    // Review of PR #2, round 7, finding 7: a pattern row is not told about a
    // reserved folder it matched, nor about a folder inside a root it added
    // itself (`x/sources` is both); a folder that clashes with another row's
    // root is still reported.
    expect(refused).toEqual([
      { path: '.obsidian', rowIndex: 1, reason: 'config' },
      { path: 'notes', rowIndex: 1, reason: 'home' },
      { path: 'notes/wiki', rowIndex: 1, reason: 'home' },
      { path: 'topics', rowIndex: 1, reason: 'nested' },
      { path: 'topics/music/jazz', rowIndex: 1, reason: 'nested' },
    ]);
  });

  it('a folder row still hears about a reserved segment', () => {
    const refused: string[] = [];
    computeWikiRoots('wiki', '', [row('folder', 'x/sources')], ['x', 'x/sources'], undefined,
      (_path, _rowIndex, reason) => { refused.push(reason); });
    expect(refused).toEqual(['reserved']);
  });

  it('a regex row is not told about folders inside a root it added', () => {
    const refused: string[] = [];
    computeWikiRoots('wiki', '', [row('regex', 'y(/.*)?')], ['y', 'y/z', 'y/z/w'], undefined,
      (path) => { refused.push(path); });
    expect(refused).toEqual([]);
  });
});

describe('rowMatchPreview', () => {
  it('counts the folders one row adds and lists the first few', () => {
    const folders = ['topics', 'topics/a', 'topics/b', 'topics/c', 'topics/d', 'wiki'];
    const p = rowMatchPreview('wiki', [row('glob', 'topics/*')], 0, folders, 3);
    expect(p).toEqual({ ok: true, count: 4, sample: ['topics/a', 'topics/b', 'topics/c'], refused: [] });
  });
  // Review of PR #2, round 4, finding 4: the row status says why a match is
  // not a wiki folder.
  it('lists the folders the row matched but could not add, with the reason', () => {
    const p = rowMatchPreview('notes/wiki', [row('folder', 'notes')], 0, ['notes', 'notes/wiki']);
    expect(p).toEqual({ ok: true, count: 0, sample: [], refused: [{ path: 'notes', reason: 'home' }] });
  });
  it('reports the error of an invalid row', () => {
    const p = rowMatchPreview('wiki', [row('regex', '[')], 0, ['a']);
    expect(p.ok).toBe(false);
  });
  it('does not count folders an earlier row already took', () => {
    const p = rowMatchPreview('wiki', [row('folder', 'topics/a'), row('glob', 'topics/*')], 1, ['topics/a', 'topics/b']);
    expect(p).toEqual({ ok: true, count: 1, sample: ['topics/b'], refused: [] });
  });
});

// Review of PR #2, round 9, item 2: a row over a folder that already holds
// `entities|concepts/<slug>` while home (or another wiki folder) holds the
// same is the one way left to get the same page name twice; the row status
// names those pages.
describe('rowTwinPages', () => {
  const folders = ['wiki', 'topics', 'topics/music', 'topics/art'];
  const pages = [
    'wiki/entities/alpha.md', 'wiki/concepts/beta.md', 'wiki/sources/s.md',
    'topics/music/entities/alpha.md', 'topics/music/concepts/beta.md', 'topics/music/entities/gamma.md',
    'topics/music/sources/s.md', 'topics/music/notes/alpha.md',
    'topics/art/entities/gamma.md', 'topics/art/entities/delta.md',
  ];
  it('names the entity and concept pages a row folder shares with home', () => {
    const rows = [row('folder', 'topics/music')];
    expect(rowTwinPages('wiki', rows, 0, folders, pages)).toEqual(['concepts/beta', 'entities/alpha']);
  });
  it('names a page shared with another row folder, from either row', () => {
    const rows = [row('folder', 'topics/music'), row('folder', 'topics/art')];
    expect(rowTwinPages('wiki', rows, 0, folders, pages)).toEqual(['concepts/beta', 'entities/alpha', 'entities/gamma']);
    expect(rowTwinPages('wiki', rows, 1, folders, pages)).toEqual(['entities/gamma']);
  });
  it('is empty with no shared page, and for an invalid row', () => {
    expect(rowTwinPages('wiki', [row('folder', 'topics/art')], 0, folders, pages)).toEqual([]);
    expect(rowTwinPages('wiki', [row('regex', '[')], 0, folders, pages)).toEqual([]);
  });
});

// Review of PR #2, round 3, finding 6: a regex row cannot break out of the
// whole-path anchor.
describe('regex rows stay anchored', () => {
  it('rejects a value that closes the anchor group', () => {
    expect(compileWikiFolderRow(row('regex', 'music)|(.*')).ok).toBe(false);
  });
  it('an alternation matches whole paths only', () => {
    const c = compileWikiFolderRow(row('regex', 'topics/a|topics/b'));
    expect(c.ok).toBe(true);
    if (!c.ok) return;
    expect(c.test('topics/a')).toBe(true);
    expect(c.test('topics/b')).toBe(true);
    expect(c.test('topics/abc')).toBe(false);
    expect(c.test('x/topics/b')).toBe(false);
  });
});

// Round 3 sweep: the summary page links each planned page where it will be
// found: an existing page in another wiki folder is linked there.
describe('plannedPagePath', () => {
  const exists = (p: string) => p === 'topics/music/entities/Bass.md';
  it('keeps the home path for a new page', () => {
    expect(plannedPagePath('wiki', ['wiki', 'topics/music'], 'entities', 'Drum', exists)).toBe('wiki/entities/Drum.md');
  });
  it('uses the page in another wiki folder when only it exists', () => {
    expect(plannedPagePath('wiki', ['wiki', 'topics/music'], 'entities', 'Bass', exists)).toBe('topics/music/entities/Bass.md');
  });
  it('the home page wins when both exist', () => {
    expect(plannedPagePath('wiki', ['wiki', 'topics/music'], 'entities', 'Bass', () => true)).toBe('wiki/entities/Bass.md');
  });
});
