// Review of PR #2, round 2, finding 1: a dissent stub must not become a twin
// of a page that lives in another wiki folder (`core/wiki-roots.ts`).

import { describe, it, expect } from 'vitest';
import { buildStubIdentityResolver, createDissentStubs } from '../../../wiki/page-factory/stub-page';
import type { StubCandidate } from '../../../core/candidate-gate';

const stub = (name: string): StubCandidate => ({
  kind: 'entity',
  item: { name, type: 'person', summary: '', mentions_in_source: [], related_concepts: [] },
  cell: 'unnamed-but-present',
} as unknown as StubCandidate);

describe('dissent stubs across wiki folders', () => {
  it('the identity resolver knows a page in another wiki folder', () => {
    const resolve = buildStubIdentityResolver(
      [
        { path: 'topics/music/entities/Ada Quill.md', title: 'Ada Quill' },
        { path: 'topics/music/rehearsal notes.md', title: 'Rehearsal notes' },
      ],
      'wiki',
      ['topics/music'],
    );
    expect(resolve('Ada Quill')).toBe('match');
    expect(resolve('Rehearsal notes')).toBe('none');
  });

  // Review of PR #2, round 4, finding 7: the home page wins a tie with
  // another wiki folder; a tie inside one tier stays ambiguous.
  it('a name held by the home folder and another wiki folder is a match', () => {
    const resolve = buildStubIdentityResolver(
      [
        { path: 'topics/music/entities/Ada Quill.md', title: 'Ada Quill' },
        { path: 'wiki/entities/Ada Quill.md', title: 'Ada Quill' },
        { path: 'topics/music/entities/Bo Lantern.md', title: 'Bo Lantern' },
        { path: 'topics/food/entities/Bo Lantern.md', title: 'Bo Lantern' },
      ],
      'wiki',
      ['topics/music', 'topics/food'],
    );
    expect(resolve('Ada Quill')).toBe('match');
    expect(resolve('Bo Lantern')).toBe('ambiguous');
  });

  // Review of PR #2, round 5, finding 5: a home alias comes before the
  // other folders' titles.
  it('a home alias is a match even when two other folders share the title', () => {
    const resolve = buildStubIdentityResolver(
      [
        { path: 'wiki/entities/Ada Quill.md', title: 'Ada Quill', aliases: ['Bo Lantern'] },
        { path: 'topics/music/entities/Bo Lantern.md', title: 'Bo Lantern' },
        { path: 'topics/food/entities/Bo Lantern.md', title: 'Bo Lantern' },
      ],
      'wiki',
      ['topics/music', 'topics/food'],
    );
    expect(resolve('Bo Lantern')).toBe('match');
  });

  it('no stub is written when the slug is taken in another wiki folder', async () => {
    const existing = new Set(['topics/music/entities/Ada-Quill.md']);
    const written: string[] = [];
    const result = await createDissentStubs(
      {
        wikiFolder: 'wiki',
        otherRoots: ['topics/music'],
        preserveCase: true,
        normalizePath: p => p,
        fileExists: p => existing.has(p),
        createOrUpdateFile: async p => { written.push(p); },
      },
      [stub('Ada Quill'), stub('Bo Lantern')],
      'src',
    );
    expect(written).toEqual(['wiki/entities/Bo-Lantern.md']);
    expect(result.skipped).toEqual(['topics/music/entities/Ada-Quill.md']);
  });
});
