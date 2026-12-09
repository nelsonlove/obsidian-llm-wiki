// One wiki across several folders: pages in every wiki folder are plugin
// output, so they are never offered or collected as sources (#502 for every
// wiki folder, not only the home folder).

import { describe, it, expect } from 'vitest';
import { isExcludedFromSourcePicker, isIngestableSource, isInSourceScope } from '../../core/folder-scope';

const roots = ['wiki', 'topics/music'];
const never = () => false;

describe('source scope across wiki folders', () => {
  it('a string keeps the old rule', () => {
    expect(isExcludedFromSourcePicker('topics/music/entities/x.md', 'wiki', '.obsidian')).toBe(false);
    expect(isExcludedFromSourcePicker('wiki/entities/x.md', 'wiki', '.obsidian')).toBe(true);
  });

  it('excludes the home folder and the page folders of every other wiki folder', () => {
    expect(isExcludedFromSourcePicker('wiki', roots, '.obsidian')).toBe(true);
    expect(isExcludedFromSourcePicker('topics/music/entities', roots, '.obsidian')).toBe(true);
    expect(isExcludedFromSourcePicker('topics/music/concepts/y.md', roots, '.obsidian')).toBe(true);
    expect(isExcludedFromSourcePicker('topics/music/entities/x.md', roots, '.obsidian')).toBe(true);
    expect(isExcludedFromSourcePicker('topics/notes.md', roots, '.obsidian')).toBe(false);
  });

  it('a vault-root ingest does not collect pages of another wiki folder', () => {
    expect(isIngestableSource('topics/music/entities/x.md', '/', true, roots, '.obsidian', never)).toBe(false);
    expect(isIngestableSource('topics/notes.md', '/', true, roots, '.obsidian', never)).toBe(true);
    expect(isInSourceScope('topics/music/concepts/y.md', 'topics', false, roots, '.obsidian')).toBe(false);
  });
});

describe('a user note in another wiki folder (shape 1)', () => {
  it('stays a source: only entities/ and concepts/ are wiki content there', () => {
    expect(isExcludedFromSourcePicker('topics/music', roots, '.obsidian')).toBe(false);
    expect(isExcludedFromSourcePicker('topics/music/practice log.md', roots, '.obsidian')).toBe(false);
    expect(isIngestableSource('topics/music/practice log.md', 'topics/music', false, roots, '.obsidian', never)).toBe(true);
    expect(isIngestableSource('topics/music/practice log.md', '/', true, roots, '.obsidian', never)).toBe(true);
  });
});
