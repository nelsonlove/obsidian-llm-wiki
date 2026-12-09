// The "Merge this page into…" flow: pick, preview, apply, then index and log.
// The UI is a set of callbacks here, so the flow runs without Obsidian.

import { describe, it, expect, vi } from 'vitest';
import { mergePageInto, previewFiles, type MergeEngine, type MergeHost, type MergeUi } from '../../main-commands/merge-commands';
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
    generateIndexForMerge: vi.fn(async () => {}),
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
    expect(engine.generateIndexForMerge).toHaveBeenCalled();
    expect(engine.getLLMClient).not.toHaveBeenCalled();
    expect(notices).toEqual(['Merged wiki/entities/Beta into wiki/entities/Alpha. Links rewritten: 1.']);
  });

  it('still logs and regenerates the index when a step after the target write fails (finding 3)', async () => {
    const { fake, engine, host, notices, ui } = setup();
    fake.vault.process = async () => { throw new Error('disk full'); };
    await mergePageInto(host, SRC, ui(true));
    expect(engine.logLintFix).toHaveBeenCalledWith('Manual merge', expect.stringContaining('source-kept'));
    expect(engine.generateIndexForMerge).toHaveBeenCalled();
    expect(engine.deleteFile).not.toHaveBeenCalled();
    // The raw error goes to the console; the notice gives the reason in the user's language (round 9, finding 6).
    expect(notices).toEqual([
      'Merged into wiki/entities/Alpha, but a later step failed (a file could not be written or moved; details are in the developer console), so wiki/entities/Beta was kept.',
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
    engine.writeMergedPage = vi.fn(async (p: string, c: string, expected: string) => {
      seen.push(engine.isMerging());
      await mergePageInto(host, SRC, ui(true));
      return write(p, c, expected);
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
    expect(engine.generateIndexForMerge).not.toHaveBeenCalled();
    expect(notices).toEqual([
      'Not merged: 1 link(s) to wiki/entities/Beta cannot be rewritten safely (Notes/Prop). ' +
      'Change links in properties or canvases by hand, or wait for Obsidian to finish indexing, then merge again. Nothing was changed.',
    ]);
  });

  it('lists the log and the index once in the preview, even when the plan already names them (round 7, finding 5)', () => {
    expect(previewFiles([TGT, 'wiki/index.md', 'Notes/Gamma.md'], 'wiki')).toEqual([TGT, 'wiki/index.md', 'Notes/Gamma.md', 'wiki/log.md']);
  });

  it('refuses a page in the sources folder, before the picker (round 7, scope cut)', async () => {
    const S = 'wiki/sources/Delta.md';
    const { engine, host, notices, ui } = setup({ files: { [S]: '# Delta\n', 'wiki/sources/Eps.md': '# Eps\n' }, pages: [S, 'wiki/sources/Eps.md', TGT] });
    const u = ui(true);
    await mergePageInto(host, S, u);
    expect(u.pickTarget).not.toHaveBeenCalled();
    expect(engine.writeMergedPage).not.toHaveBeenCalled();
    expect(notices).toEqual([
      'wiki/sources/Delta is in the sources folder. A source page records where knowledge came from, so it is not merged.',
    ]);
  });

  it('offers no sources page in the picker, and refuses one a picker returns anyway (round 7, scope cut)', async () => {
    const S = 'wiki/sources/Delta.md';
    const { engine, host, notices, ui } = setup({ files: { [S]: '# Delta\n' }, pages: [SRC, TGT, S] });
    const u = ui(false);
    await mergePageInto(host, SRC, u);
    expect(u.pickTarget).toHaveBeenCalledWith([expect.objectContaining({ path: TGT })]);
    const v: MergeUi = { ...ui(true), pickTarget: vi.fn(async () => ({ path: S, title: S, wikiLink: S })) };
    await mergePageInto(host, SRC, v);
    expect(v.confirm).not.toHaveBeenCalled();
    expect(engine.writeMergedPage).not.toHaveBeenCalled();
    expect(notices).toEqual([
      'wiki/sources/Delta is in the sources folder. A source page records where knowledge came from, so it is not merged.',
    ]);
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
    engine.generateIndexForMerge = vi.fn(async () => { held.index = engine.isMerging(); });
    await mergePageInto(host, SRC, ui(true));
    expect(held).toEqual({ log: true, index: true });
    expect(engine.isMerging()).toBe(false);
  });

  it('reports the merge as done when the log or the index write fails, and still tries the other (round 4, finding 1)', async () => {
    const { fake, engine, host, notices, ui } = setup();
    engine.logLintFix = vi.fn(async () => { throw new Error('log locked'); });
    engine.generateIndexForMerge = vi.fn(async () => { throw new Error('index locked'); });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await mergePageInto(host, SRC, ui(true));
    errors.mockRestore();
    expect(engine.generateIndexForMerge).toHaveBeenCalled();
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

  it('says why the source could not be trashed, in the user\'s language, and logs the raw error (round 3 finding 9, round 9 finding 6)', async () => {
    const { engine, host, notices, ui } = setup();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    engine.deleteFile = vi.fn(async () => { throw new Error('locked'); });
    await mergePageInto(host, SRC, ui(true));
    expect(notices).toEqual(['Merged into wiki/entities/Alpha, but wiki/entities/Beta could not be moved to the trash (a file could not be written or moved; details are in the developer console).']);
    expect(log.mock.calls.flat().map(String).join(' ')).toContain('locked');
    log.mockRestore();
  });

  it('gives a page changed after the preview as a reason in the user\'s language (round 9, finding 6)', async () => {
    const { fake, host, notices, ui } = setup();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const u = ui(true);
    u.confirm = vi.fn(async () => { fake.write(TGT, '# Alpha\n\nTyped.\n'); return true; });
    await mergePageInto(host, SRC, u);
    expect(notices).toEqual(['Merge failed: the page changed after the preview. Run the merge again.']);
    log.mockRestore();
  });

  it('saves an open editor of the source or the target before it plans and before it applies (round 9, finding 1)', async () => {
    const { engine, fake, host, ui } = setup();
    const saves: string[] = [];
    const leaf = (path: string, text: string) => ({
      view: { file: { path }, getViewData: () => text, save: vi.fn(async () => { saves.push(path); fake.write(path, text); }) },
    });
    host.app = {
      ...host.app,
      workspace: {
        getLeavesOfType: (type: string) => (type === 'markdown'
          ? [leaf(SRC, '# Beta\n\nUnsaved text.\n'), leaf('Notes/Other.md', 'x'), { view: { file: { path: TGT } } }]
          : []),
      },
    };
    await mergePageInto(host, SRC, ui(true));
    // Saved once: the editor is clean by the second check (round 10, item 1).
    expect(saves).toEqual([SRC]);
    expect(engine.writeMergedPage).toHaveBeenCalledWith(TGT, expect.stringContaining('Unsaved text.'), expect.any(String));
  });

  describe('review round 10', () => {
    // A cache that has no record for a saved file until Obsidian fires
    // `changed` for it, a moment after the save.
    function watched(s: ReturnType<typeof setup>, editorText: Record<string, string>) {
      const unparsed = new Set<string>();
      const listeners = new Set<(file: { path: string }) => void>();
      const saves: string[] = [];
      s.host.app = {
        vault: s.fake.vault,
        metadataCache: {
          getFirstLinkpathDest: s.fake.metadataCache.getFirstLinkpathDest,
          getFileCache: (f: { path: string }) => (unparsed.has(f.path) ? null : s.fake.metadataCache.getFileCache(f)),
          on: (_name: string, cb: (file: { path: string }) => void) => { listeners.add(cb); return cb; },
          offref: (ref: unknown) => { listeners.delete(ref as (file: { path: string }) => void); },
        } as unknown as MergeHost['app']['metadataCache'],
        workspace: {
          getLeavesOfType: () => Object.entries(editorText).map(([path, text]) => ({
            view: {
              file: { path },
              getViewData: () => text,
              save: async () => {
                saves.push(path);
                s.fake.write(path, text);
                unparsed.add(path);
                setTimeout(() => {
                  unparsed.delete(path);
                  for (const l of [...listeners]) l({ path });
                }, 5);
              },
            },
          })),
        },
      };
      return { saves };
    }

    it('does not save a clean editor, and the merge is not blocked (item 1)', async () => {
      const s = setup();
      const { saves } = watched(s, { [SRC]: '# Beta\n\nBeta text.\n', [TGT]: '# Alpha\n\nAlpha text.\n' });
      const u = s.ui(true);
      await mergePageInto(s.host, SRC, u);
      expect(saves).toEqual([]);
      expect(u.confirm).toHaveBeenCalledWith(expect.objectContaining({ blockedLinks: 0 }));
      expect(s.notices).toEqual(['Merged wiki/entities/Beta into wiki/entities/Alpha. Links rewritten: 1.']);
    });

    it('saves a dirty editor, waits for the cache to read it, then plans unblocked (item 1)', async () => {
      const s = setup();
      const { saves } = watched(s, { [SRC]: '# Beta\n\nUnsaved text.\n' });
      const u = s.ui(true);
      await mergePageInto(s.host, SRC, u);
      expect(u.confirm).toHaveBeenCalledWith(expect.objectContaining({ blockedLinks: 0 }));
      expect(saves).toEqual([SRC]);
      expect(s.engine.writeMergedPage).toHaveBeenCalledWith(TGT, expect.stringContaining('Unsaved text.'), expect.any(String));
    });

    it('says the target holds the merged section and not to merge again when the source changed after the target write (item 2)', async () => {
      const { fake, engine, host, notices, ui } = setup();
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const write = engine.writeMergedPage;
      engine.writeMergedPage = vi.fn(async (p: string, c: string, expected: string) => {
        await write(p, c, expected);
        fake.write(SRC, '# Beta\n\nTyped after the write.\n');
      });
      await mergePageInto(host, SRC, ui(true));
      log.mockRestore();
      expect(engine.deleteFile).not.toHaveBeenCalled();
      expect(notices).toEqual([
        'Merged into wiki/entities/Alpha, but wiki/entities/Beta changed during the merge, so it was kept. ' +
        'wiki/entities/Alpha already holds the merged section. Copy any new text by hand, then delete wiki/entities/Beta. Do not run the merge again.',
      ]);
    });
  });

  it('names a block id both pages have as the reason the merge is blocked (round 9, finding 3)', async () => {
    const { engine, host, notices, ui } = setup({ files: { [SRC]: '# Beta\n\nB. ^dup\n', [TGT]: '# Alpha\n\nA. ^dup\n' } });
    await mergePageInto(host, SRC, ui(true));
    expect(engine.writeMergedPage).not.toHaveBeenCalled();
    expect(notices).toEqual([
      'Not merged: wiki/entities/Beta and wiki/entities/Alpha both have the block ID(s) dup. Change the ID in one of the pages, then merge again. Nothing was changed.',
    ]);
  });

  it('regenerates the index through the engine call that keeps the ingest stage (round 9, finding 8)', async () => {
    const { engine, host, ui } = setup();
    await mergePageInto(host, SRC, ui(true));
    expect(engine.generateIndexForMerge).toHaveBeenCalledTimes(1);
  });

  it('refuses a page that is not a wiki page', async () => {
    const { host, notices, ui } = setup();
    const u = ui(true);
    await mergePageInto(host, 'Notes/Gamma.md', u);
    expect(u.pickTarget).not.toHaveBeenCalled();
    expect(notices).toEqual(['This page is not a wiki page, so it cannot be merged.']);
  });
});
