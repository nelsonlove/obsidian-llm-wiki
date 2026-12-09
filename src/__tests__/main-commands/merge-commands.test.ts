// The "Merge this page into…" flow: pick, preview, apply, then index and log.
// The UI is a set of callbacks here, so the flow runs without Obsidian.

import { describe, it, expect, vi } from 'vitest';
import { mergePageInto, type MergeEngine, type MergeHost, type MergeUi } from '../../main-commands/merge-commands';
import { createFakeLinkVault } from '../__support__/link-vault';
import type { LLMWikiSettings, WikiPageRef } from '../../types';

const SRC = 'wiki/entities/Beta.md';
const TGT = 'wiki/entities/Alpha.md';

function setup(opts: { busy?: boolean } = {}) {
  const fake = createFakeLinkVault({
    [SRC]: '# Beta\n\nBeta text.\n',
    [TGT]: '# Alpha\n\nAlpha text.\n',
    'Notes/Gamma.md': 'See [[Beta]].\n',
  });
  const exists = (p: string) => fake.vault.getMarkdownFiles().some(f => f.path === p);
  const page = (path: string): WikiPageRef => ({ path, title: path, wikiLink: path });
  const engine: MergeEngine & { getLLMClient: ReturnType<typeof vi.fn> } = {
    isIngesting: () => !!opts.busy,
    isLintRunning: () => false,
    getExistingWikiPages: async () => [SRC, TGT].filter(exists).map(page),
    tryReadFile: async p => (exists(p) ? fake.read(p) : null),
    createOrUpdateFile: vi.fn(async (p: string, c: string) => { fake.write(p, c); }),
    deleteFile: vi.fn(async (p: string) => { fake.remove(p); }),
    generateIndexFromEngine: vi.fn(async () => {}),
    logLintFix: vi.fn(async () => {}),
    getLLMClient: vi.fn(() => { throw new Error('manual merge must not reach an LLM'); }),
  };
  const host: MergeHost = {
    settings: { language: 'en', wikiLanguage: 'en', wikiFolder: 'wiki' } as LLMWikiSettings,
    wikiEngine: engine,
    app: { vault: fake.vault, metadataCache: fake.metadataCache },
  };
  const notices: string[] = [];
  const ui = (confirm: boolean, pick: string | null = TGT): MergeUi => ({
    pickTarget: vi.fn(async (pages: WikiPageRef[]) => pages.find(p => p.path === pick) ?? null),
    confirm: vi.fn(async () => confirm),
    notice: (m: string) => { notices.push(m); },
  });
  return { fake, engine, host, notices, ui };
}

describe('mergePageInto', () => {
  it('merges after confirm, then logs and regenerates the index, with no LLM call', async () => {
    const { fake, engine, host, notices, ui } = setup();
    const u = ui(true);
    await mergePageInto(host, SRC, u);
    expect(u.pickTarget).toHaveBeenCalledWith([expect.objectContaining({ path: TGT })]);
    expect(fake.read(TGT)).toContain('## Beta\n\nBeta text.');
    expect(fake.read('Notes/Gamma.md')).toBe('See [[Alpha#Beta|Beta]].\n');
    expect(engine.deleteFile).toHaveBeenCalledWith(SRC);
    expect(engine.logLintFix).toHaveBeenCalledWith('Manual merge', expect.stringContaining('merged'));
    expect(engine.generateIndexFromEngine).toHaveBeenCalled();
    expect(engine.getLLMClient).not.toHaveBeenCalled();
    expect(notices).toEqual(['Merged wiki/entities/Beta into wiki/entities/Alpha. Links rewritten: 1.']);
  });

  it('still logs and regenerates the index when a step after the target write fails (finding 3)', async () => {
    const { fake, engine, host, notices, ui } = setup();
    fake.vault.process = async () => { throw new Error('disk full'); };
    await mergePageInto(host, SRC, ui(true));
    expect(engine.logLintFix).toHaveBeenCalledWith('Manual merge', expect.stringContaining('source-kept'));
    expect(engine.generateIndexFromEngine).toHaveBeenCalled();
    expect(engine.deleteFile).not.toHaveBeenCalled();
    expect(notices).toEqual([
      'Merged into wiki/entities/Alpha, but a later step failed (disk full), so wiki/entities/Beta was kept.',
    ]);
  });

  it('writes nothing when the preview is cancelled', async () => {
    const { fake, engine, host, notices, ui } = setup();
    await mergePageInto(host, SRC, ui(false));
    expect(engine.createOrUpdateFile).not.toHaveBeenCalled();
    expect(engine.deleteFile).not.toHaveBeenCalled();
    expect(engine.logLintFix).not.toHaveBeenCalled();
    expect(fake.read('Notes/Gamma.md')).toBe('See [[Beta]].\n');
    expect(notices).toEqual([]);
  });

  it('writes nothing when no target is picked', async () => {
    const { engine, host, ui } = setup();
    const u = ui(true, null);
    await mergePageInto(host, SRC, u);
    expect(u.confirm).not.toHaveBeenCalled();
    expect(engine.createOrUpdateFile).not.toHaveBeenCalled();
  });

  it('refuses while an ingest runs', async () => {
    const { engine, host, notices, ui } = setup({ busy: true });
    const u = ui(true);
    await mergePageInto(host, SRC, u);
    expect(u.pickTarget).not.toHaveBeenCalled();
    expect(engine.createOrUpdateFile).not.toHaveBeenCalled();
    expect(notices).toEqual(['Wait until the current ingest or lint finishes.']);
  });

  it('refuses a page that is not a wiki page', async () => {
    const { host, notices, ui } = setup();
    const u = ui(true);
    await mergePageInto(host, 'Notes/Gamma.md', u);
    expect(u.pickTarget).not.toHaveBeenCalled();
    expect(notices).toEqual(['This page is not a wiki page, so it cannot be merged.']);
  });
});
