// The "Merge this page into…" flow: pick, preview, apply, then index and log.
// The UI is a set of callbacks here, so the flow runs without Obsidian.

import { describe, it, expect, vi } from 'vitest';
import { mergePageInto, type MergeEngine, type MergeHost, type MergeUi } from '../../main-commands/merge-commands';
import { createFakeLinkVault } from '../__support__/link-vault';
import { MergeLock } from '../../core/merge-lock';
import { TFile } from 'obsidian'; // mocked in setup.ts
import { AutoMaintainManager } from '../../schema/auto-maintain';
import type { WikiEngine } from '../../wiki/wiki-engine';
import type { LLMWikiSettings, WikiPageRef } from '../../types';

const SRC = 'wiki/entities/Beta.md';
const TGT = 'wiki/entities/Alpha.md';

function setup(opts: { busy?: boolean; files?: Record<string, string>; pages?: string[] } = {}) {
  const fake = createFakeLinkVault({
    [SRC]: '# Beta\n\nBeta text.\n',
    [TGT]: '# Alpha\n\nAlpha text.\n',
    'Notes/Gamma.md': 'See [[Beta]].\n',
    ...opts.files,
  });
  const exists = (p: string) => fake.vault.getMarkdownFiles().some(f => f.path === p);
  const page = (path: string): WikiPageRef => ({ path, title: path, wikiLink: path });
  const lock = new MergeLock();
  const engine: MergeEngine & { getLLMClient: ReturnType<typeof vi.fn> } = {
    isIngesting: () => !!opts.busy,
    isLintRunning: () => false,
    isSavingConversation: () => false,
    isMerging: () => lock.isHeld(),
    getWikiFolder: () => 'wiki',
    isWikiContentPage: (p: string) => ['entities', 'concepts', 'sources'].some(d => p.startsWith(`wiki/${d}/`)),
    runMerge: fn => lock.run(fn),
    notifyExternalWrite: vi.fn(),
    getExistingWikiPages: async () => (opts.pages ?? [SRC, TGT]).filter(exists).map(page),
    tryReadFile: async p => (exists(p) ? fake.read(p) : null),
    writeMergedPage: vi.fn(async (p: string, c: string) => { fake.write(p, c); }),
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
    expect(engine.writeMergedPage).not.toHaveBeenCalled();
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
    expect(engine.writeMergedPage).not.toHaveBeenCalled();
  });

  it('refuses while an ingest runs', async () => {
    const { engine, host, notices, ui } = setup({ busy: true });
    const u = ui(true);
    await mergePageInto(host, SRC, u);
    expect(u.pickTarget).not.toHaveBeenCalled();
    expect(engine.writeMergedPage).not.toHaveBeenCalled();
    expect(notices).toEqual(['Wait until the current ingest, lint or merge finishes.']);
  });

  it('refuses while a conversation is being saved to the wiki (round 6, finding 1)', async () => {
    const { engine, host, notices, ui } = setup();
    engine.isSavingConversation = () => true;
    const u = ui(true);
    await mergePageInto(host, SRC, u);
    expect(u.pickTarget).not.toHaveBeenCalled();
    expect(engine.writeMergedPage).not.toHaveBeenCalled();
    expect(notices).toEqual(['Wait until the current ingest, lint or merge finishes.']);
  });

  it('refuses when a conversation save starts while the preview is open (round 6, finding 1)', async () => {
    const { engine, host, notices, ui } = setup();
    const u = ui(true);
    u.confirm = vi.fn(async () => { engine.isSavingConversation = () => true; return true; });
    await mergePageInto(host, SRC, u);
    expect(engine.writeMergedPage).not.toHaveBeenCalled();
    expect(notices).toEqual(['Wait until the current ingest, lint or merge finishes.']);
  });

  it('holds the merge lock while it writes, and refuses a second merge then (round 2, finding 7)', async () => {
    const { engine, host, notices, ui } = setup();
    const seen: boolean[] = [];
    const write = engine.writeMergedPage;
    engine.writeMergedPage = vi.fn(async (p: string, c: string) => {
      seen.push(engine.isMerging());
      await mergePageInto(host, SRC, ui(true));
      return write(p, c);
    });
    await mergePageInto(host, SRC, ui(true));
    expect(seen).toEqual([true]);
    expect(engine.isMerging()).toBe(false);
    expect(notices[0]).toBe('Wait until the current ingest, lint or merge finishes.');
  });

  it('releases the merge lock after a throw', async () => {
    const { engine, host, ui } = setup();
    engine.writeMergedPage = vi.fn(async () => { throw new Error('locked'); });
    await mergePageInto(host, SRC, ui(true));
    expect(engine.isMerging()).toBe(false);
  });

  it('shows a blocked preview and writes nothing when a link cannot be rewritten (round 2, finding 1)', async () => {
    const { engine, host, notices, ui } = setup({ files: { 'Notes/Prop.md': '---\nup: "[[Beta]]"\n---\n' } });
    const u = ui(true);
    await mergePageInto(host, SRC, u);
    expect(u.confirm).toHaveBeenCalledWith(expect.objectContaining({ blockedLinks: 1, blockedFiles: ['Notes/Prop.md'] }));
    expect(engine.writeMergedPage).not.toHaveBeenCalled();
    expect(engine.logLintFix).not.toHaveBeenCalled();
    expect(engine.generateIndexFromEngine).not.toHaveBeenCalled();
    expect(notices).toEqual([
      'Not merged: 1 link(s) to wiki/entities/Beta cannot be rewritten safely (Notes/Prop). ' +
      'Change links in properties or canvases by hand, or wait for Obsidian to finish indexing, then merge again. Nothing was changed.',
    ]);
  });

  it('refuses to merge a sources page into a non-sources page, and the other way round (round 3, finding 3)', async () => {
    const S = 'wiki/sources/Delta.md';
    const one = setup({ files: { [S]: '# Delta\n', 'wiki/sources/Eps.md': '# Eps\n' }, pages: [S, 'wiki/sources/Eps.md', TGT] });
    // A picker that ignores the list it was given still cannot cross kinds.
    const u1: MergeUi = { ...one.ui(true), pickTarget: vi.fn(async () => ({ path: TGT, title: TGT, wikiLink: TGT })) };
    await mergePageInto(one.host, S, u1);
    expect(one.engine.writeMergedPage).not.toHaveBeenCalled();
    expect(one.notices).toEqual([
      'wiki/sources/Delta and wiki/entities/Alpha are not the same kind of page: a page in the sources folder merges only with another page there.',
    ]);
    const two = setup({ files: { [S]: '# Delta\n' }, pages: [SRC, S] });
    const u = two.ui(true, S);
    await mergePageInto(two.host, SRC, u);
    expect(u.confirm).not.toHaveBeenCalled();
    expect(two.notices).toHaveLength(1);
  });

  it('offers only pages of the same kind in the picker (round 4, finding 8)', async () => {
    const S = 'wiki/sources/Delta.md';
    const S2 = 'wiki/sources/Eps.md';
    const { host, ui } = setup({ files: { [S]: '# Delta\n', [S2]: '# Eps\n' }, pages: [SRC, TGT, S, S2] });
    const u = ui(false);
    await mergePageInto(host, SRC, u);
    expect(u.pickTarget).toHaveBeenCalledWith([expect.objectContaining({ path: TGT })]);
    const v = ui(false, S2);
    await mergePageInto(host, S, v);
    expect(v.pickTarget).toHaveBeenCalledWith([expect.objectContaining({ path: S2 })]);
  });

  it('takes the wiki folder from the engine, not from a fallback on the settings (round 5, finding 6)', async () => {
    const S = 'wiki/sources/Delta.md';
    const { host, ui } = setup({ files: { [S]: '# Delta\n' }, pages: [SRC, TGT, S] });
    // A settings object that disagrees with the engine: the engine's value wins.
    host.settings = { ...host.settings, wikiFolder: 'other' } as LLMWikiSettings;
    const u = ui(false);
    await mergePageInto(host, SRC, u);
    expect(u.pickTarget).toHaveBeenCalledWith([expect.objectContaining({ path: TGT })]);
  });

  it('logs and regenerates the index while it still holds the merge lock (round 4, finding 1)', async () => {
    const { engine, host, ui } = setup();
    const held: Record<string, boolean> = {};
    engine.logLintFix = vi.fn(async () => { held.log = engine.isMerging(); });
    engine.generateIndexFromEngine = vi.fn(async () => { held.index = engine.isMerging(); });
    await mergePageInto(host, SRC, ui(true));
    expect(held).toEqual({ log: true, index: true });
    expect(engine.isMerging()).toBe(false);
  });

  it('reports the merge as done when the log or the index write fails, and still tries the other (round 4, finding 1)', async () => {
    const { fake, engine, host, notices, ui } = setup();
    engine.logLintFix = vi.fn(async () => { throw new Error('log locked'); });
    engine.generateIndexFromEngine = vi.fn(async () => { throw new Error('index locked'); });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await mergePageInto(host, SRC, ui(true));
    errors.mockRestore();
    expect(engine.generateIndexFromEngine).toHaveBeenCalled();
    expect(fake.read('Notes/Gamma.md')).toBe('See [[Alpha#Beta|Beta]].\n');
    expect(notices).toEqual(['Merged wiki/entities/Beta into wiki/entities/Alpha. Links rewritten: 1.']);
  });

  it('says the links changed since the preview when a previewed link changed (round 4, finding 5)', async () => {
    const { fake, engine, host, notices } = setup();
    const u: MergeUi = {
      pickTarget: vi.fn(async (pages: WikiPageRef[]) => pages.find(p => p.path === TGT) ?? null),
      confirm: vi.fn(async () => { fake.write('Notes/Gamma.md', 'See [[Beta|the beta]].\n'); return true; }),
      notice: (m: string) => { notices.push(m); },
    };
    await mergePageInto(host, SRC, u);
    expect(engine.writeMergedPage).not.toHaveBeenCalled();
    expect(notices).toEqual([
      'Not merged: 1 link(s) to wiki/entities/Beta changed since the preview (Notes/Gamma). Run the merge again. Nothing was changed.',
    ]);
  });

  it('queues no auto-ingest for a watched note whose links the merge rewrote (round 3, finding 4)', async () => {
    const { engine, host, ui } = setup();
    const settings = {
      language: 'en', autoWatchMode: 'auto', autoWatchDebounceMs: 0, watchedFolders: ['Notes'], wikiFolder: 'wiki',
    } as unknown as LLMWikiSettings;
    const app = { vault: { configDir: '.obsidian' } } as unknown as ConstructorParameters<typeof AutoMaintainManager>[0];
    const mgr = new AutoMaintainManager(app, settings, {} as unknown as WikiEngine, {} as unknown as ConstructorParameters<typeof AutoMaintainManager>[3]);
    engine.notifyExternalWrite = vi.fn((p: string) => { mgr.watchWrite(p); });
    await mergePageInto(host, SRC, ui(true));
    expect(engine.notifyExternalWrite).toHaveBeenCalledWith('Notes/Gamma.md');
    const priv = mgr as unknown as { onFileChanged(f: TFile): void; pendingFiles: Map<string, TFile> };
    priv.onFileChanged(Object.assign(new TFile(), { path: 'Notes/Gamma.md', extension: 'md', stat: { mtime: 2 } }));
    expect(priv.pendingFiles.size).toBe(0);
  });

  it('names the error when the source could not be trashed (round 3, finding 9)', async () => {
    const { engine, host, notices, ui } = setup();
    engine.deleteFile = vi.fn(async () => { throw new Error('locked'); });
    await mergePageInto(host, SRC, ui(true));
    expect(notices).toEqual(['Merged into wiki/entities/Alpha, but wiki/entities/Beta could not be moved to the trash (locked).']);
  });

  it('refuses a page that is not a wiki page', async () => {
    const { host, notices, ui } = setup();
    const u = ui(true);
    await mergePageInto(host, 'Notes/Gamma.md', u);
    expect(u.pickTarget).not.toHaveBeenCalled();
    expect(notices).toEqual(['This page is not a wiki page, so it cannot be merged.']);
  });
});
