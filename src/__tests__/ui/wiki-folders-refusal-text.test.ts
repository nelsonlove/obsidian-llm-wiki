// Review of PR #2, round 4, finding 4: the row status and the "test a
// folder" box say why a matched folder is not a wiki folder.

import { describe, it, expect, vi } from 'vitest';

vi.mock('obsidian', () => ({
  AbstractInputSuggest: class {},
  App: class {},
  Setting: class {},
  TFolder: class {},
}));

import { refusedStatusText, twinStatusText, claimText, createTestBox } from '../../ui/settings-sections/wiki-folders-section';
import { TEXTS } from '../../texts';

const getText = (key: keyof typeof TEXTS.en): string => String(TEXTS.en[key]);

describe('wiki folders: refusal text', () => {
  it('the row status names the first refused folder and the reason', () => {
    expect(refusedStatusText(getText, [{ path: 'notes', reason: 'home' }]))
      .toBe('notes is not added: it is the home wiki folder, inside it, or a parent of it');
  });

  it('the row status counts the other refused folders', () => {
    expect(refusedStatusText(getText, [
      { path: '.obsidian', reason: 'config' },
      { path: 'x/sources', reason: 'reserved' },
      { path: 'topics', reason: 'nested' },
    ])).toBe('.obsidian is not added: it is in the Obsidian config folder (+2)');
  });

  // Review of PR #2, round 9, item 2: the row status warns of page names the
  // row's folders share with another wiki folder, the first few and a count.
  it('the row status names the shared page names, and is empty with none', () => {
    expect(twinStatusText(getText, [])).toBe('');
    expect(twinStatusText(getText, ['concepts/beta', 'entities/alpha']))
      .toBe('Also in another wiki folder: concepts/beta, entities/alpha');
    expect(twinStatusText(getText, ['concepts/a', 'concepts/b', 'concepts/c', 'concepts/d', 'concepts/e']))
      .toBe('Also in another wiki folder: concepts/a, concepts/b, concepts/c (+2)');
  });

  // Review of PR #2, round 5, finding 8: a path is put in as it is.
  it('puts a path with $ patterns or a placeholder in as it is', () => {
    expect(refusedStatusText(getText, [{ path: 'a$&b/{reason}', reason: 'home' }]))
      .toBe('a$&b/{reason} is not added: it is the home wiki folder, inside it, or a parent of it');
  });

  // Review of PR #2, round 8, finding 6: a row edit, move or delete updates
  // the answer for the path already typed in the test box.
  it('the test box answers again for the typed path when the rows change', () => {
    let rows = ['a'];
    const shown: string[] = [];
    const box = createTestBox(value => `${value} by ${rows.join(',')}`, text => { shown.push(text); });
    box.query('x');
    rows = ['b', 'a'];
    box.refresh();
    box.query('  ');
    box.refresh();
    expect(shown).toEqual(['x by a', 'x by b,a', '', '']);
  });

  it('no refused folder, no text', () => {
    expect(refusedStatusText(getText, [])).toBe('');
  });

  // Review of PR #2, round 7, finding 6: the row is named by its value and
  // its description, not by a number.
  it('the test box names the row by its value and description, and the reason', () => {
    const rows = [
      { id: 'a', type: 'folder' as const, value: 'topics/music', description: 'Music notes' },
      { id: 'b', type: 'glob' as const, value: 'projects/*' },
    ];
    expect(claimText(getText, { kind: 'refused', index: 1, reason: 'nested' }, rows))
      .toBe('Row "projects/*" matches this folder, but it is not added: it is inside another wiki folder, or holds one');
    expect(claimText(getText, { kind: 'home' }, rows)).toBe(TEXTS.en.wikiFoldersTestHome);
    expect(claimText(getText, { kind: 'row', index: 0 }, rows)).toBe('Claimed by row "topics/music" (Music notes)');
    expect(claimText(getText, { kind: 'reserved' }, rows)).toBe(TEXTS.en.wikiFoldersTestReserved);
    expect(claimText(getText, { kind: 'none' }, rows)).toBe(TEXTS.en.wikiFoldersTestNone);
  });
});
