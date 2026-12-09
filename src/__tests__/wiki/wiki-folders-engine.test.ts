// One wiki across several folders, through the real engine.
//
// Back-compat pin: with no extra rows the index is byte-identical to what the
// single-folder engine wrote. With a row, index.md in the home folder lists
// pages from every wiki folder, and the page index reads them all.

import { describe, it, expect, vi } from 'vitest';
import { TFile } from 'obsidian';
import { createWikiEngineHarness } from '../__support__/wiki-engine-harness';
import { buildCoCitationGraph } from '../../core/co-citation';
import { createFilingRunState } from '../../wiki/page-factory/path-resolution';

const page = (title: string, summary: string) =>
  `---\ntype: entity\naliases: []\n---\n# ${title}\n\n${summary}\n`;

const baseFiles = {
  'wiki/entities/alpha.md': page('Alpha', 'Alpha summary.'),
  'wiki/concepts/theta.md': page('Theta', 'Theta summary.'),
  'topics/music/entities/beta.md': page('Beta', 'Beta summary.'),
  'topics/music/concepts/gamma.md': page('Gamma', 'Gamma summary.'),
};

describe('wiki folders through the engine', () => {
  it('with no extra rows, index.md lists the home folder only, as before', async () => {
    const h = createWikiEngineHarness({ files: baseFiles });
    await h.engine.generateIndexFromEngine();
    const index = h.files.get('wiki/index.md')!;
    expect(index).toBe(
      '# Wiki Index\n\n' +
      '> ' + index.split('\n')[2].slice(2) + '\n\n' +
      '> Note: Text in backticks after page names shows aliases — alternative names, abbreviations, or translations.\n\n' +
      '\n## Entities\n\n- [[entities/alpha|alpha]] - Alpha summary.\n' +
      '\n## Concepts\n\n- [[concepts/theta|theta]] - Theta summary.\n' +
      '\n## Sources\n\n',
    );
    const pages = await h.engine.getExistingWikiPages();
    expect(pages.map(p => p.path).sort()).toEqual(['wiki/concepts/theta.md', 'wiki/entities/alpha.md']);
  });

  it('with a folder row, one index in the home folder lists pages from both folders', async () => {
    const h = createWikiEngineHarness({
      files: baseFiles,
      settings: { wikiFolderRows: [{ id: 'r1', type: 'folder', value: 'topics/music' }] },
    });
    await h.engine.generateIndexFromEngine();
    const index = h.files.get('wiki/index.md')!;
    // Review of PR #2, round 9, item 1: home pages keep the home-relative form.
    expect(index).toContain('- [[entities/alpha|alpha]] - Alpha summary.');
    expect(index).toContain('- [[topics/music/entities/beta|beta]] - Beta summary.');
    expect(index).toContain('- [[topics/music/concepts/gamma|gamma]] - Gamma summary.');
    expect(h.files.has('topics/music/index.md')).toBe(false);

    const pages = await h.engine.getExistingWikiPages();
    expect(pages.map(p => p.path).sort()).toEqual([
      'topics/music/concepts/gamma.md',
      'topics/music/entities/beta.md',
      'wiki/concepts/theta.md',
      'wiki/entities/alpha.md',
    ]);
  });

  // Review of PR #2, round 9, item 1: the write path does not rewrite links.
  // With one root or two, log.md and a page are written byte for byte, and
  // the run's co-citation graph keys the home page as `entities/alpha`.
  it('a write keeps its links as written, with one wiki folder or two', async () => {
    const body = '# P\n\nSee [[entities/alpha|Alpha]] and [[sources/s]].\n';
    for (const rows of [undefined, [{ id: 'r1', type: 'folder' as const, value: 'topics/music' }]]) {
      const h = createWikiEngineHarness({ files: baseFiles, settings: rows ? { wikiFolderRows: rows } : {} });
      await h.engine.createOrUpdateFile('wiki/log.md', body);
      expect(h.files.get('wiki/log.md')).toBe(body);
      await h.engine.createOrUpdateFile('wiki/notes/p.md', body);
      expect(h.files.get('wiki/notes/p.md')).toBe(body);
    }
  });

  it('a page written with two wiki folders keeps its co-citation edge to the home page', async () => {
    const h = createWikiEngineHarness({
      files: baseFiles,
      settings: { wikiFolderRows: [{ id: 'r1', type: 'folder', value: 'topics/music' }] },
    });
    const engine = h.engine as unknown as {
      coCitationRun: { key: object; graph: ReturnType<typeof buildCoCitationGraph>; paths: Set<string> } | null;
    };
    engine.coCitationRun = { key: {}, graph: buildCoCitationGraph({ edges: new Map() } as never), paths: new Set(['entities/alpha']) };
    await h.engine.createOrUpdateFile('wiki/concepts/theta.md', page('Theta', 'See [[entities/alpha|Alpha]].'));
    expect(engine.coCitationRun.graph.outgoing.get('concepts/theta')).toEqual(['entities/alpha']);
  });

  // Review of PR #2, round 8, finding 3: a run takes the wiki folders from
  // the engine's cache, with no second folder walk.
  it('a filing run is seeded from the cached wiki folders', () => {
    const h = createWikiEngineHarness({
      files: baseFiles,
      settings: { wikiFolderRows: [{ id: 'r1', type: 'folder', value: 'topics/music' }] },
    });
    const cached = h.engine.getWikiRoots();
    const scans = h.stats.vaultMarkdownScans;
    const engine = h.engine as unknown as { startFilingRun(): void; filingRun?: { roots?: unknown } };
    engine.startFilingRun();
    expect(engine.filingRun?.roots).toBe(cached);
    expect(h.stats.vaultMarkdownScans).toBe(scans);
  });

  // Review of PR #2, round 8, finding 5: a conversation ingest files its
  // pages in one interactive run, ended even when it throws.
  it('a conversation ingest runs in its own interactive filing run, ended in finally', async () => {
    const h = createWikiEngineHarness({ files: baseFiles });
    type Seen = { run: unknown; interactive: boolean };
    const engine = h.engine as unknown as {
      conversationIngestor: { ingestConversation: (x: unknown) => Promise<unknown> };
      filingRun?: unknown; runInteractive: boolean;
    };
    const seen: Seen[] = [];
    engine.conversationIngestor.ingestConversation = async () => {
      seen.push({ run: engine.filingRun, interactive: engine.runInteractive });
      throw new Error('model down');
    };
    await expect(h.engine.ingestConversation({ messages: [] })).rejects.toThrow('model down');
    expect(seen).toHaveLength(1);
    expect(seen[0].run).toBeDefined();
    expect(seen[0].interactive).toBe(true);
    expect(engine.filingRun).toBeUndefined();
    expect(engine.runInteractive).toBe(false);

    // During a file ingest it joins that run and does not end it.
    const fileRun = { claims: new Map() };
    engine.filingRun = fileRun;
    (engine as unknown as { filingRunUsers: number }).filingRunUsers = 1;
    await expect(h.engine.ingestConversation({ messages: [] })).rejects.toThrow('model down');
    expect(seen[1].run).toBe(fileRun);
    expect(engine.filingRun).toBe(fileRun);
  });

  // Review of PR #2, round 9, item 4: a file ingest joins a run already open
  // (a conversation save), as a save joins an ingest's run; only the run's
  // starter sets its interactive flag and ends it.
  describe('one filing run for a save and an ingest that overlap', () => {
    const NOTE = 'Notizen/overlap.md';
    const note = () => Object.assign(new TFile(), { path: NOTE, name: 'overlap.md', basename: 'overlap', extension: 'md' });
    const analysis = JSON.stringify({ source_title: 'Overlap', summary: 'S.', entities: [], concepts: [], related_pages: [], key_points: [] });
    type Engine = {
      conversationIngestor: { ingestConversation: (x: unknown) => Promise<unknown> };
      planPageSet: (...a: unknown[]) => Promise<unknown>;
      filingRun?: unknown; runInteractive: boolean;
    };
    const harness = () => {
      const h = createWikiEngineHarness({ files: { ...baseFiles, [NOTE]: '# Overlap\n\nBody.' }, llmResponses: [analysis] });
      return { h, engine: h.engine as unknown as Engine };
    };

    const ticks = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise(r => setTimeout(r, 0)); };

    // Last fix on PR #2: the run counts its callers and ends when the last
    // one leaves; a caller that may not ask (a watcher or auto-maintain
    // ingest) never joins a run, so "ask me" never opens for its pages.
    it('a save during a watcher ingest joins its run, which stays not interactive and survives the save', async () => {
      const { h, engine } = harness();
      const seen: Array<{ run: unknown; interactive: boolean }> = [];
      engine.conversationIngestor.ingestConversation = async () => {
        seen.push({ run: engine.filingRun, interactive: engine.runInteractive });
        return {};
      };
      const plan = engine.planPageSet.bind(h.engine);
      engine.planPageSet = async (...a: unknown[]) => {
        const ingestRun = engine.filingRun;
        await h.engine.ingestConversation({ messages: [] });
        seen.push({ run: engine.filingRun, interactive: engine.runInteractive });
        expect(seen[0].run).toBe(ingestRun);
        return plan(...a);
      };
      await h.engine.ingestSource(note());
      expect(seen).toHaveLength(2);
      expect(seen[0]).toEqual({ run: seen[1].run, interactive: false });
      expect(seen[1].run).toBeDefined();
      expect(engine.filingRun).toBeUndefined();
    });

    it('a watcher ingest during a save waits for the save to end, then runs its own run', async () => {
      const { h, engine } = harness();
      const seen: Array<{ run: unknown; interactive: boolean }> = [];
      const plan = engine.planPageSet.bind(h.engine);
      engine.planPageSet = async (...a: unknown[]) => {
        seen.push({ run: engine.filingRun, interactive: engine.runInteractive });
        return plan(...a);
      };
      let saveRun: unknown;
      let ingest: Promise<unknown> = Promise.resolve();
      engine.conversationIngestor.ingestConversation = async () => {
        saveRun = engine.filingRun;
        ingest = h.engine.ingestSource(note());
        await ticks();
        expect(seen).toHaveLength(0);
        expect(engine.filingRun).toBe(saveRun);
        return {};
      };
      await h.engine.ingestConversation({ messages: [] });
      await ingest;
      expect(seen).toHaveLength(1);
      expect(seen[0].run).toBeDefined();
      expect(seen[0].run).not.toBe(saveRun);
      expect(seen[0].interactive).toBe(false);
      expect(engine.filingRun).toBeUndefined();
      expect(engine.runInteractive).toBe(false);
    });

    it('a user ingest during a save joins its run, which ends only when both have left', async () => {
      const { h, engine } = harness();
      let release = (): void => {};
      const held = new Promise<void>(r => { release = r; });
      const seen: Array<{ run: unknown; interactive: boolean }> = [];
      const plan = engine.planPageSet.bind(h.engine);
      engine.planPageSet = async (...a: unknown[]) => {
        seen.push({ run: engine.filingRun, interactive: engine.runInteractive });
        await held;
        return plan(...a);
      };
      let saveRun: unknown;
      let ingest: Promise<unknown> = Promise.resolve();
      engine.conversationIngestor.ingestConversation = async () => {
        saveRun = engine.filingRun;
        ingest = h.engine.ingestSource(note(), { userStarted: true });
        await ticks();
        return {};
      };
      await h.engine.ingestConversation({ messages: [] });
      // The save has ended; the ingest is still in its run.
      expect(seen).toEqual([{ run: saveRun, interactive: true }]);
      expect(engine.filingRun).toBe(saveRun);
      expect(engine.runInteractive).toBe(true);
      release();
      await ingest;
      expect(engine.filingRun).toBeUndefined();
      expect(engine.runInteractive).toBe(false);
    });
  });

  // Review of PR #2, round 8, finding 4: a new page's folder is made just
  // before the page is created, and only then.
  it('a new page in a folder the vault does not have gets the folder first', async () => {
    const h = createWikiEngineHarness({ files: baseFiles });
    const steps: string[] = [];
    const vault = h.app.vault as unknown as { createFolder: (p: string) => Promise<void>; create: (p: string, c: string) => Promise<void> };
    const create = vault.create;
    vault.createFolder = async (p: string) => { steps.push(`mkdir ${p}`); };
    vault.create = async (p: string, c: string) => { steps.push(`create ${p}`); await create(p, c); };
    await h.engine.createOrUpdateFile('topics/jazz/entities/sax.md', '# Sax\n');
    expect(steps).toEqual(['mkdir topics/jazz/entities', 'create topics/jazz/entities/sax.md']);

    steps.length = 0;
    await h.engine.createOrUpdateFile('wiki/entities/alpha.md', page('Alpha', 'Changed.'));
    expect(steps).toEqual([]);
  });

  // Review of PR #2, round 2, finding 7: between runs the wiki folders are
  // computed once, and computed again after a settings or folder change.
  it('caches the wiki folders until the rows or the vault folders change', () => {
    const h = createWikiEngineHarness({
      files: baseFiles,
      settings: { wikiFolderRows: [{ id: 'r1', type: 'folder', value: 'topics/music' }] },
    });
    const engine = h.engine as unknown as {
      settings: Record<string, unknown>;
      getWikiRootPaths(): string[];
      invalidateWikiRoots(): void;
      updateSettings(s: unknown): boolean;
    };
    const scans = () => h.stats.vaultMarkdownScans;
    expect(engine.getWikiRootPaths()).toEqual(['wiki', 'topics/music']);
    const afterFirst = scans();
    engine.getWikiRootPaths();
    expect(scans()).toBe(afterFirst);

    engine.invalidateWikiRoots();
    engine.getWikiRootPaths();
    expect(scans()).toBe(afterFirst + 1);

    engine.updateSettings({ ...engine.settings, wikiFolderRows: [] });
    expect(engine.getWikiRootPaths()).toEqual(['wiki']);
  });

  // Review of PR #2, finding 9: a page written in another wiki folder during a
  // run joins the run's co-citation graph, keyed by its link form.
  it('a page written in another wiki folder joins the co-citation run', () => {
    const h = createWikiEngineHarness({
      files: baseFiles,
      settings: { wikiFolderRows: [{ id: 'r1', type: 'folder', value: 'topics/music' }] },
    });
    const engine = h.engine as unknown as {
      coCitationRun: { key: object; graph: ReturnType<typeof buildCoCitationGraph>; paths: Set<string> } | null;
      recordCoCitationWrite(path: string, content: string): void;
    };
    engine.coCitationRun = { key: {}, graph: buildCoCitationGraph({ edges: new Map() } as never), paths: new Set() };
    engine.recordCoCitationWrite('topics/music/entities/delta.md', page('Delta', 'See [[entities/alpha]].'));
    engine.recordCoCitationWrite('topics/music/rehearsal notes.md', 'A user note.');
    expect([...engine.coCitationRun.paths]).toEqual(['topics/music/entities/delta']);
  });

  // Review of PR #2, round 5, findings 3 and 4: every change of the wiki
  // folders is told (`onRootsChanged`), whoever applied the settings, and a
  // folder event that changes them also drops the page caches.
  it('tells onRootsChanged on a rows change from any caller, not on a description change', () => {
    const h = createWikiEngineHarness({
      files: baseFiles,
      settings: { wikiFolderRows: [{ id: 'r1', type: 'folder', value: 'topics/music' }] },
    });
    const engine = h.engine as unknown as {
      settings: Record<string, unknown>;
      onRootsChanged?: () => void;
      updateSettings(s: unknown): boolean;
    };
    const told = vi.fn();
    engine.onRootsChanged = told;
    engine.updateSettings({ ...engine.settings, wikiFolderRows: [{ id: 'r1', type: 'folder', value: 'topics/music', description: 'Songs' }] });
    expect(told).not.toHaveBeenCalled();
    engine.updateSettings({ ...engine.settings, wikiFolderRows: [] });
    expect(told).toHaveBeenCalledTimes(1);
    engine.updateSettings({ ...engine.settings });
    expect(told).toHaveBeenCalledTimes(1);
  });

  it('a folder event that changes the wiki folders drops the page caches and tells onRootsChanged', async () => {
    const h = createWikiEngineHarness({
      files: baseFiles,
      settings: { wikiFolderRows: [{ id: 'r1', type: 'glob', value: 'topics/*' }] },
    });
    const engine = h.engine as unknown as {
      onRootsChanged?: () => void;
      getWikiRootPaths(): string[];
      invalidateWikiRoots(): void;
    };
    const told = vi.fn();
    engine.onRootsChanged = told;
    expect(engine.getWikiRootPaths()).toEqual(['wiki', 'topics/music']);
    expect((await h.engine.getExistingWikiPages()).map(p => p.path)).not.toContain('topics/jazz/entities/delta.md');

    engine.invalidateWikiRoots();
    expect(told).not.toHaveBeenCalled();

    h.files.set('topics/jazz/entities/delta.md', page('Delta', 'Delta summary.'));
    engine.invalidateWikiRoots();
    expect(told).toHaveBeenCalledTimes(1);
    expect(engine.getWikiRootPaths()).toEqual(['wiki', 'topics/jazz', 'topics/music']);
    expect((await h.engine.getExistingWikiPages()).map(p => p.path)).toContain('topics/jazz/entities/delta.md');
  });

  // Review of PR #2, round 5, finding 7: the end-of-run pass adds the aliases
  // the filing step queued for pages not written at the time.
  it('the end-of-run pass adds queued aliases', async () => {
    const h = createWikiEngineHarness({
      files: { ...baseFiles, 'topics/music/entities/Hi-Hat.md': '---\ntitle: Hi-Hat\naliases: []\n---\n# Hi-Hat\n' },
      settings: { wikiFolderRows: [{ id: 'r1', type: 'folder', value: 'topics/music' }] },
    });
    const run = createFilingRunState();
    run.queuedAliases!.set('topics/music/entities/Hi-Hat.md', ['Hi Hat']);
    (h.engine as unknown as { filingRun: unknown }).filingRun = run;
    await h.engine.repointLinksAfterRun(['topics/music/entities/Hi-Hat.md']);
    expect(h.files.get('topics/music/entities/Hi-Hat.md')).toContain('"Hi Hat"');
    expect(run.queuedAliases!.size).toBe(0);
  });

  // Review of PR #2, round 4, finding 1: the summary is written before its
  // new pages are filed, so it links them by their home path. The end-of-run
  // pass re-points those links to where the pages landed.
  it('the end-of-run pass re-points the summary to a new page filed in another folder', async () => {
    const h = createWikiEngineHarness({
      files: {
        ...baseFiles,
        'wiki/sources/session.md': '---\ntype: source\n---\n# Session\n\n## Pages\n\n- [[entities/delta|delta]]\n- [[entities/alpha|alpha]]\n',
        'topics/music/entities/delta.md': page('Delta', 'Delta summary.'),
      },
      settings: { wikiFolderRows: [{ id: 'r1', type: 'folder', value: 'topics/music' }] },
    });
    await h.engine.repointLinksAfterRun(['wiki/sources/session.md', 'topics/music/entities/delta.md', 'wiki/entities/alpha.md']);
    const summary = h.files.get('wiki/sources/session.md')!;
    expect(summary).toContain('- [[topics/music/entities/delta|delta]]');
    expect(summary).toContain('- [[entities/alpha|alpha]]');
  });

  // Review of PR #2, round 8, finding 1: a summary written with the full
  // home path (the form with more than one root) is re-pointed too.
  it('the end-of-run pass re-points a link written with the home folder in front', async () => {
    const h = createWikiEngineHarness({
      files: {
        ...baseFiles,
        'wiki/sources/session.md': '---\ntype: source\n---\n# Session\n\n## Pages\n\n- [[wiki/entities/delta|delta]]\n- [[wiki/entities/alpha|alpha]]\n',
        'topics/music/entities/delta.md': page('Delta', 'Delta summary.'),
      },
      settings: { wikiFolderRows: [{ id: 'r1', type: 'folder', value: 'topics/music' }] },
    });
    await h.engine.repointLinksAfterRun(['wiki/sources/session.md', 'topics/music/entities/delta.md', 'wiki/entities/alpha.md']);
    const summary = h.files.get('wiki/sources/session.md')!;
    expect(summary).toContain('- [[topics/music/entities/delta|delta]]');
    expect(summary).toContain('- [[wiki/entities/alpha|alpha]]');
  });
});
