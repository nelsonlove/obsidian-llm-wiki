// Fork, manual merge review rounds 2 and 3: an ingest that starts while a
// manual merge is writing waits for the merge before it does any work, and
// the merge's own writes do not stop on that waiting ingest's cancel.

import { describe, it, expect, vi } from 'vitest';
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

type Spyable = { maybeRunConversion: (...args: unknown[]) => Promise<boolean> };

describe('WikiEngine merge lock', () => {
  it('marks an ingest as running at once, but holds its work until a running merge has finished (round 3, finding 5)', async () => {
    const h = createWikiEngineHarness();
    const work = vi.spyOn(h.engine as unknown as Spyable, 'maybeRunConversion');

    let release: () => void = () => {};
    const merge = h.engine.runMerge(() => new Promise<void>(resolve => { release = resolve; }));
    expect(h.engine.isMerging()).toBe(true);

    const ingest = h.engine.ingestSource(mdFile('sources/note.md')).catch(() => undefined);
    expect(h.engine.isIngesting()).toBe(true);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(work).not.toHaveBeenCalled();

    release();
    await merge;
    await ingest;
    expect(h.engine.isMerging()).toBe(false);
    expect(work).toHaveBeenCalled();
  });

  it('marks a conversation save as running, and holds its work until a running merge has finished (round 6, finding 1)', async () => {
    const h = createWikiEngineHarness();
    const ingestor = (h.engine as unknown as { conversationIngestor: { ingestConversation: (...a: unknown[]) => Promise<unknown> } }).conversationIngestor;
    const work = vi.spyOn(ingestor, 'ingestConversation').mockResolvedValue({ success: true });

    let release: () => void = () => {};
    const merge = h.engine.runMerge(() => new Promise<void>(resolve => { release = resolve; }));
    expect(h.engine.isSavingConversation()).toBe(false);

    const save = h.engine.ingestConversation({ messages: [] });
    expect(h.engine.isSavingConversation()).toBe(true);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(work).not.toHaveBeenCalled();

    release();
    await merge;
    await save;
    expect(work).toHaveBeenCalled();
    expect(h.engine.isSavingConversation()).toBe(false);
  });

  it('a conversation save that throws is no longer marked as running', async () => {
    const h = createWikiEngineHarness();
    const ingestor = (h.engine as unknown as { conversationIngestor: { ingestConversation: (...a: unknown[]) => Promise<unknown> } }).conversationIngestor;
    vi.spyOn(ingestor, 'ingestConversation').mockRejectedValue(new Error('no client'));
    await expect(h.engine.ingestConversation({ messages: [] })).rejects.toThrow('no client');
    expect(h.engine.isSavingConversation()).toBe(false);
  });

  it('starts an ingest at once when no merge runs', () => {
    const h = createWikiEngineHarness();
    void h.engine.ingestSource(mdFile('sources/note.md')).catch(() => undefined);
    expect(h.engine.isIngesting()).toBe(true);
  });

  it('a merged-page write does not stop on a waiting ingest\'s cancel (round 3, finding 5)', async () => {
    const h = createWikiEngineHarness();
    let release: () => void = () => {};
    const merge = h.engine.runMerge(() => new Promise<void>(resolve => { release = resolve; }));
    const ingest = h.engine.ingestSource(mdFile('sources/note.md')).catch(() => undefined);
    h.engine.cancelIngestion();
    await expect(h.engine.writeMergedPage('wiki/entities/Alpha.md', '# Alpha\n')).resolves.toBeUndefined();
    release();
    await merge;
    await ingest;
  });

  it('the merge\'s log and index writes do not stop on a waiting ingest\'s cancel (round 5, finding 2)', async () => {
    const h = createWikiEngineHarness();
    let release: () => void = () => {};
    const merge = h.engine.runMerge(() => new Promise<void>(resolve => { release = resolve; }));
    const ingest = h.engine.ingestSource(mdFile('sources/note.md')).catch(() => undefined);
    h.engine.cancelIngestion();
    await expect(h.engine.logLintFix('Manual merge', '- Beta → Alpha: merged')).resolves.toBeUndefined();
    await expect(h.engine.generateIndexFromEngine()).resolves.toBeUndefined();
    release();
    await merge;
    await ingest;
  });

  it('a write outside a merge still stops on the ingest\'s cancel', async () => {
    const h = createWikiEngineHarness();
    const ingest = h.engine.ingestSource(mdFile('sources/note.md')).catch(() => undefined);
    h.engine.cancelIngestion();
    await expect(h.engine.logLintFix('Lint', '- x')).rejects.toThrow(/cancelled/);
    await ingest;
  });

  it('tells the file watcher about a write the merge makes outside the write gate (round 3, finding 4)', () => {
    const h = createWikiEngineHarness();
    const seen: string[] = [];
    h.engine.setFileWriteCallback(p => { seen.push(p); });
    h.engine.notifyExternalWrite('Notes/Gamma.md');
    expect(seen).toEqual(['Notes/Gamma.md']);
  });
});
