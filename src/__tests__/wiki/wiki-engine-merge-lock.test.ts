// Fork, manual merge review round 2, finding 7: an ingest that starts while a
// manual merge is writing waits for the merge before it starts.

import { describe, it, expect } from 'vitest';
import { TFile } from 'obsidian';
import { createWikiEngineHarness } from '../__support__/wiki-engine-harness';

function mdFile(path: string): TFile {
  return Object.assign(new TFile(), {
    path,
    name: path.split('/').pop() ?? path,
    basename: (path.split('/').pop() ?? path).replace(/\.md$/, ''),
    extension: 'md',
  });
}

describe('WikiEngine merge lock', () => {
  it('holds an ingest until a running merge has finished', async () => {
    const h = createWikiEngineHarness();
    const started: string[] = [];
    h.engine.setIngestionCallbacks(() => { started.push('ingest'); }, () => {});

    let release: () => void = () => {};
    const merge = h.engine.runMerge(() => new Promise<void>(resolve => { release = resolve; }));
    expect(h.engine.isMerging()).toBe(true);

    const ingest = h.engine.ingestSource(mdFile('sources/note.md')).catch(() => undefined);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(started).toEqual([]);
    expect(h.engine.isIngesting()).toBe(false);

    release();
    await merge;
    await ingest;
    expect(h.engine.isMerging()).toBe(false);
    expect(started).toEqual(['ingest']);
  });

  it('starts an ingest at once when no merge runs', () => {
    const h = createWikiEngineHarness();
    void h.engine.ingestSource(mdFile('sources/note.md')).catch(() => undefined);
    expect(h.engine.isIngesting()).toBe(true);
  });
});
