// The filing step: where a NEW page is written when the wiki spans several
// folders (`core/wiki-roots.ts`). Order: `wiki-folder:` in the source note;
// one folder → no LLM involvement; otherwise the folder choice rides on the
// existing dedup call; an unknown folder or a failure → the home folder, and
// the log is told.

import { describe, it, expect } from 'vitest';
import {
  resolvePagePath,
  applyQueuedAliases,
  createFilingRunState,
  type FilingRunState,
  type PathResolutionContext,
} from '../../../wiki/page-factory/path-resolution';
import type { LLMWikiSettings, WikiFolderRow, WikiPageRef } from '../../../types';

interface Call { content: string; schemaKeys: string[] }

function makeCtx(opts: {
  rows?: WikiFolderRow[];
  files?: Record<string, string>;
  pages?: WikiPageRef[];
  reply?: string | null;
  settings?: Partial<LLMWikiSettings>;
  confirm?: (req: { name: string; pick: string; folders: string[]; signal?: AbortSignal }) => Promise<string | null>;
  /** A user-started ingest ("ask me" applies only to these). */
  interactive?: boolean;
  signal?: AbortSignal;
  run?: FilingRunState;
  /** Delay before the model answers, in ms. */
  replyDelay?: number;
} = {}) {
  const files = new Map<string, string>(Object.entries(opts.files ?? {}));
  const reads: string[] = [];
  const calls: Call[] = [];
  const fallbacks: Array<{ name: string; reason: string }> = [];
  const ignoredFolders: Array<{ source: string; value: string }> = [];
  const confirmRequests: Array<{ name: string; pick: string; folders: string[]; signal?: AbortSignal }> = [];
  const ctx: PathResolutionContext = {
    settings: {
      wikiFolder: 'wiki',
      slugCase: 'preserve',
      wikiHomeDescription: '',
      wikiFolderRows: opts.rows ?? [],
      ...opts.settings,
    } as LLMWikiSettings,
    app: { vault: { getMarkdownFiles: () => [] } },
    async tryReadFile(p: string) { reads.push(p); return files.get(p) ?? null; },
    async createOrUpdateFile(p: string, c: string) { files.set(p, c); },
    getClient() {
      if (opts.reply === null) return null;
      return {
        createMessage: async (args: { messages: Array<{ content: string }>; response_format?: { schema?: { shape?: Record<string, unknown> } } }) => {
          calls.push({
            content: args.messages[0].content,
            schemaKeys: Object.keys(args.response_format?.schema?.shape ?? {}),
          });
          if (opts.replyDelay) await new Promise(r => setTimeout(r, opts.replyDelay));
          return opts.reply ?? '{"match": false, "path": null}';
        },
      } as never;
    },
    async buildSystemPrompt() { return 'system'; },
    async getExistingWikiPages() { return opts.pages ?? []; },
    onFilingFallback: f => { fallbacks.push(f); },
    onIgnoredWikiFolder: n => { ignoredFolders.push(n); },
    isInteractiveRun: () => opts.interactive === true,
    getAbortSignal: () => opts.signal,
    ...(opts.run ? { getFilingRun: () => opts.run } : {}),
    ...(opts.confirm
      ? {
          confirmFiling: async (req: { name: string; pick: string; folders: string[]; signal?: AbortSignal }) => {
            confirmRequests.push(req);
            return opts.confirm!(req);
          },
        }
      : {}),
  };
  return { ctx, calls, fallbacks, ignoredFolders, files, confirmRequests, reads };
}

const musicRow: WikiFolderRow = { id: 'r1', type: 'folder', value: 'topics/music', description: 'Songs and players' };
const foodRow: WikiFolderRow = { id: 'r2', type: 'folder', value: 'topics/food' };
const somePage: WikiPageRef = { path: 'wiki/entities/Other.md', title: 'Other', wikiLink: '[[entities/Other|Other]]' };

describe('filing — one wiki folder (back-compat)', () => {
  it('sends no folder list and asks for no folder', async () => {
    const { ctx, calls } = makeCtx({ pages: [somePage] });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(r.path).toBe('wiki/entities/Saxophone.md');
    expect(calls).toHaveLength(1);
    expect(calls[0].content.endsWith('Do NOT create a new name — only match against the existing pages listed above.')).toBe(true);
    expect(calls[0].content).not.toContain('folder:');
    expect(calls[0].schemaKeys).not.toContain('folder');
  });

  it('makes no call for an empty wiki, as before', async () => {
    const { ctx, calls } = makeCtx();
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(r.path).toBe('wiki/entities/Saxophone.md');
    expect(calls).toHaveLength(0);
  });
});

describe('filing — several wiki folders', () => {
  it('writes a new page to the folder the model picks', async () => {
    const { ctx, calls, fallbacks } = makeCtx({
      rows: [musicRow, foodRow],
      pages: [somePage],
      reply: '{"match": false, "path": null, "folder": "topics/music"}',
    });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(r.path).toBe('topics/music/entities/Saxophone.md');
    expect(calls[0].schemaKeys).toContain('folder');
    expect(fallbacks).toEqual([]);
  });

  it('adds only the folder paths and descriptions to the prompt', async () => {
    const single = makeCtx({ pages: [somePage] });
    await resolvePagePath(single.ctx, 'Saxophone', 'entity', 'A wind instrument.');
    const multi = makeCtx({
      rows: [musicRow, foodRow],
      pages: [somePage],
      settings: { wikiHomeDescription: 'Everything else' },
      reply: '{"match": false, "path": null, "folder": "wiki"}',
    });
    await resolvePagePath(multi.ctx, 'Saxophone', 'entity', 'A wind instrument.');
    const base = single.calls[0].content;
    const withFolders = multi.calls[0].content;
    expect(withFolders.startsWith(base)).toBe(true);
    const added = withFolders.slice(base.length);
    // The added block names each folder and its description, and nothing else
    // from the vault: no page bodies, no index, no other page.
    expect(added).toContain('- folder: wiki\n  description: Everything else');
    expect(added).toContain('- folder: topics/music\n  description: Songs and players');
    expect(added).toContain('- folder: topics/food');
    expect(added).not.toContain('topics/food\n  description');
    expect(added).not.toContain('Other');
    expect(added).not.toContain('titles');
  });

  it('a match on an existing page ignores the folder', async () => {
    const { ctx } = makeCtx({
      rows: [musicRow],
      pages: [somePage],
      files: { 'wiki/entities/Other.md': '---\ntitle: Other\n---\n# Other' },
      reply: '{"match": true, "path": "wiki/entities/Other.md", "folder": "topics/music"}',
    });
    const r = await resolvePagePath(ctx, 'Otherish', 'entity', 'Same thing.');
    expect(r.path).toBe('wiki/entities/Other.md');
  });

  it('an unknown folder goes to the home folder and the log is told', async () => {
    const { ctx, fallbacks } = makeCtx({
      rows: [musicRow],
      pages: [somePage],
      reply: '{"match": false, "path": null, "folder": "made/up"}',
    });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(r.path).toBe('wiki/entities/Saxophone.md');
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0].name).toBe('Saxophone');
    expect(fallbacks[0].reason).toContain('made/up');
  });

  it('an unreadable reply goes to the home folder and the log is told', async () => {
    const { ctx, fallbacks } = makeCtx({ rows: [musicRow], pages: [somePage], reply: 'not json at all' });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(r.path).toBe('wiki/entities/Saxophone.md');
    expect(fallbacks).toHaveLength(1);
  });

  it('no LLM client: home folder, logged', async () => {
    const { ctx, fallbacks } = makeCtx({ rows: [musicRow], pages: [somePage], reply: null });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(r.path).toBe('wiki/entities/Saxophone.md');
    expect(fallbacks).toHaveLength(1);
  });

  it('an empty wiki still asks the model where to file', async () => {
    const { ctx, calls } = makeCtx({
      rows: [musicRow],
      reply: '{"match": false, "path": null, "folder": "topics/music"}',
    });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(calls).toHaveLength(1);
    expect(r.path).toBe('topics/music/entities/Saxophone.md');
  });

  it('`wiki-folder:` in the source note wins, and no folder list is sent', async () => {
    const { ctx, calls } = makeCtx({
      rows: [musicRow, foodRow],
      pages: [somePage],
      files: { 'notes/dinner.md': '---\nwiki-folder: topics/food\n---\nBody' },
      reply: '{"match": false, "path": null, "folder": "topics/music"}',
    });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.', undefined, { sourcePath: 'notes/dinner.md' });
    expect(r.path).toBe('topics/food/entities/Saxophone.md');
    expect(calls[0].content).not.toContain('- folder:');
  });

  it('a `wiki-folder:` value that is not a wiki folder is ignored, and the log is told', async () => {
    const { ctx, fallbacks, ignoredFolders } = makeCtx({
      rows: [musicRow],
      pages: [somePage],
      files: { 'notes/n.md': '---\nwiki-folder: nowhere\n---\nBody' },
      reply: '{"match": false, "path": null, "folder": "topics/music"}',
    });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.', undefined, { sourcePath: 'notes/n.md' });
    expect(r.path).toBe('topics/music/entities/Saxophone.md');
    // Review of PR #2, round 3, finding 7: the ignored value is reported.
    // Round 4, finding 2: on its own channel, not as a home-folder fallback.
    expect(ignoredFolders).toEqual([{ source: 'notes/n.md', value: 'nowhere' }]);
    expect(fallbacks).toEqual([]);
  });

  // Review of PR #2, round 4, finding 2: once per source in a run.
  it('a bad `wiki-folder:` value is reported once per source in a run', async () => {
    const { ctx, ignoredFolders } = makeCtx({
      rows: [musicRow],
      pages: [somePage],
      run: createFilingRunState(),
      files: { 'notes/n.md': '---\nwiki-folder: nowhere\n---\nBody' },
      reply: '{"match": false, "path": null, "folder": "topics/music"}',
    });
    await resolvePagePath(ctx, 'Saxophone', 'entity', 'x', undefined, { sourcePath: 'notes/n.md' });
    await resolvePagePath(ctx, 'Trumpet', 'entity', 'y', undefined, { sourcePath: 'notes/n.md' });
    expect(ignoredFolders).toEqual([{ source: 'notes/n.md', value: 'nowhere' }]);
  });

  it('sample titles: up to 5 page titles per folder when the setting is on', async () => {
    const pages: WikiPageRef[] = ['A', 'B', 'C', 'D', 'E', 'F'].map(t => ({
      path: `topics/music/entities/${t}.md`, title: t, wikiLink: '',
    }));
    const { ctx, calls } = makeCtx({
      rows: [musicRow],
      pages,
      settings: { wikiFilingSampleTitles: true },
      reply: '{"match": false, "path": null, "folder": "topics/music"}',
    });
    await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(calls[0].content).toContain('- folder: topics/music\n  description: Songs and players\n  sample titles: A, B, C, D, E\n');
    expect(calls[0].content).not.toContain('A, B, C, D, E, F');
  });

  // Review of PR #2, round 2, finding 6: only wiki pages are samples.
  it('sample titles come only from entities/ and concepts/ pages', async () => {
    const { ctx, calls } = makeCtx({
      rows: [musicRow],
      pages: [
        { path: 'topics/music/rehearsal notes.md', title: 'Rehearsal notes', wikiLink: '' },
        { path: 'wiki/sources/Liner notes.md', title: 'Liner notes', wikiLink: '' },
        { path: 'topics/music/entities/Bass.md', title: 'Bass', wikiLink: '' },
        { path: 'wiki/concepts/Tempo.md', title: 'Tempo', wikiLink: '' },
      ],
      settings: { wikiFilingSampleTitles: true },
      reply: '{"match": false, "path": null, "folder": "topics/music"}',
    });
    await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(calls[0].content).toContain('- folder: topics/music\n  description: Songs and players\n  sample titles: Bass\n');
    expect(calls[0].content).toContain('- folder: wiki\n  sample titles: Tempo\n');
    expect(calls[0].content).not.toContain('Rehearsal notes');
    expect(calls[0].content).not.toContain('Liner notes');
  });

  // Review of PR #2, round 2, finding 7: existence is checked in the vault's
  // file index, not by reading the file.
  it('checks another folder for the slug by the vault index, without a read', async () => {
    const { ctx, calls, reads } = makeCtx({ rows: [musicRow] });
    (ctx as { app: unknown }).app = {
      vault: {
        getMarkdownFiles: () => [],
        getAbstractFileByPath: (p: string) => (p === 'topics/music/entities/Saxophone.md' ? { path: p } : null),
      },
    };
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(r.path).toBe('topics/music/entities/Saxophone.md');
    expect(calls).toHaveLength(0);
    expect(reads).not.toContain('topics/music/entities/Saxophone.md');
  });

  // Review of PR #2, round 8, finding 4: the folder is made where the page is
  // written (`WikiEngine.rawWrite`), not when its path is resolved, so a
  // generation that fails leaves no empty folder behind.
  it('resolving a page in a folder without entities/ makes no folder', async () => {
    const { ctx } = makeCtx({ rows: [musicRow], pages: [somePage], reply: '{"match": false, "path": null, "folder": "topics/music"}' });
    const made: string[] = [];
    (ctx as { app: unknown }).app = {
      vault: {
        getMarkdownFiles: () => [],
        getAbstractFileByPath: () => null,
        createFolder: async (p: string) => { made.push(p); },
      },
    };
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(r.path).toBe('topics/music/entities/Saxophone.md');
    expect(made).toEqual([]);
  });

  it('a folder that already exists is not an error', async () => {
    const { ctx } = makeCtx({
      rows: [musicRow], pages: [somePage], run: createFilingRunState(),
      reply: '{"match": false, "path": null, "folder": "topics/music"}',
    });
    (ctx as { app: unknown }).app = {
      vault: {
        getMarkdownFiles: () => [],
        getAbstractFileByPath: () => null,
        createFolder: async () => { throw new Error('Folder already exists.'); },
      },
    };
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(r.path).toBe('topics/music/entities/Saxophone.md');
  });

  it('a folder the index already has is not made again', async () => {
    const { ctx } = makeCtx({ rows: [musicRow], pages: [somePage], reply: '{"match": false, "path": null, "folder": "topics/music"}' });
    const made: string[] = [];
    (ctx as { app: unknown }).app = {
      vault: {
        getMarkdownFiles: () => [],
        getAbstractFileByPath: (p: string) => (p === 'topics/music/entities' ? { path: p } : null),
        createFolder: async (p: string) => { made.push(p); },
      },
    };
    await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(made).toEqual([]);
  });

  // Review of PR #2, round 4, finding 3: an index that answers `undefined`
  // for a missing path does not make the path exist.
  it('a vault index that answers undefined for a missing file finds nothing there', async () => {
    const { ctx } = makeCtx({ rows: [musicRow], pages: [somePage], reply: '{"match": false, "path": null, "folder": "wiki"}' });
    (ctx as { app: unknown }).app = {
      vault: { getMarkdownFiles: () => [], getAbstractFileByPath: () => undefined },
    };
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(r.path).toBe('wiki/entities/Saxophone.md');
  });

  it('uses the engine\'s wiki folders outside a run, when it gives them', async () => {
    let computed = 0;
    const { ctx } = makeCtx({ rows: [musicRow], files: { 'topics/music/entities/Saxophone.md': '# S' } });
    (ctx as { getWikiRoots?: unknown }).getWikiRoots = () => {
      computed += 1;
      return [
        { path: 'wiki', home: true, description: '' },
        { path: 'topics/music', home: false, description: '' },
      ];
    };
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(r.path).toBe('topics/music/entities/Saxophone.md');
    expect(computed).toBe(1);
  });

  it('finds an existing page in another folder by its slug, with no call', async () => {
    const { ctx, calls } = makeCtx({
      rows: [musicRow],
      files: { 'topics/music/entities/Saxophone.md': '# Saxophone' },
    });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(r.path).toBe('topics/music/entities/Saxophone.md');
    expect(calls).toHaveLength(0);
  });

  it('"ask me": the confirmation decides the folder', async () => {
    const { ctx, confirmRequests } = makeCtx({
      rows: [musicRow, foodRow],
      pages: [somePage],
      settings: { wikiFilingAskMe: true },
      interactive: true,
      reply: '{"match": false, "path": null, "folder": "topics/music"}',
      confirm: async () => 'topics/food',
    });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(confirmRequests).toHaveLength(1);
    expect(confirmRequests[0].pick).toBe('topics/music');
    expect(confirmRequests[0].folders).toEqual(['wiki', 'topics/music', 'topics/food']);
    expect(r.path).toBe('topics/food/entities/Saxophone.md');
  });

  it('"ask me" off: no confirmation is asked', async () => {
    const { ctx, confirmRequests } = makeCtx({
      rows: [musicRow],
      pages: [somePage],
      reply: '{"match": false, "path": null, "folder": "topics/music"}',
      confirm: async () => 'wiki',
    });
    await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(confirmRequests).toHaveLength(0);
  });

  // Review of PR #2, finding 5.
  it('"ask me" is not asked for a watcher or auto-maintain ingest: the pick stands', async () => {
    const { ctx, confirmRequests } = makeCtx({
      rows: [musicRow, foodRow],
      pages: [somePage],
      settings: { wikiFilingAskMe: true },
      interactive: false,
      reply: '{"match": false, "path": null, "folder": "topics/music"}',
      confirm: async () => 'topics/food',
    });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(confirmRequests).toHaveLength(0);
    expect(r.path).toBe('topics/music/entities/Saxophone.md');
  });

  it('"ask me" gets the run\'s abort signal, and a cancelled run keeps the pick', async () => {
    const controller = new AbortController();
    const { ctx, confirmRequests } = makeCtx({
      rows: [musicRow, foodRow],
      pages: [somePage],
      settings: { wikiFilingAskMe: true },
      interactive: true,
      signal: controller.signal,
      reply: '{"match": false, "path": null, "folder": "topics/music"}',
      // The modal closes on abort and answers null.
      confirm: async (req) => {
        controller.abort();
        return req.signal?.aborted ? null : 'topics/food';
      },
    });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(confirmRequests[0].signal).toBe(controller.signal);
    expect(r.path).toBe('topics/music/entities/Saxophone.md');
  });

  it('"ask me" is not asked once the run is already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const { ctx, confirmRequests } = makeCtx({
      rows: [musicRow, foodRow],
      pages: [somePage],
      settings: { wikiFilingAskMe: true },
      interactive: true,
      signal: controller.signal,
      reply: '{"match": false, "path": null, "folder": "topics/music"}',
      confirm: async () => 'topics/food',
    });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(confirmRequests).toHaveLength(0);
    expect(r.path).toBe('topics/music/entities/Saxophone.md');
  });
});

describe('a match the model names wrongly (review of PR #2, finding 4)', () => {
  const beta: WikiPageRef = { path: 'topics/music/entities/Beta.md', title: 'Beta', wikiLink: '' };

  it('a home prefix on another folder\'s page resolves to the listed page by its name', async () => {
    const { ctx } = makeCtx({
      rows: [musicRow],
      pages: [beta],
      files: { 'topics/music/entities/Beta.md': '---\ntitle: Beta\n---\n# Beta' },
      reply: '{"match": true, "path": "wiki/entities/Beta.md", "folder": "topics/music"}',
    });
    const r = await resolvePagePath(ctx, 'Betah', 'entity', 'The same band.');
    expect(r.path).toBe('topics/music/entities/Beta.md');
  });

  it('a match on a page that does not exist is no match: the page is filed', async () => {
    const { ctx } = makeCtx({
      rows: [musicRow],
      pages: [beta],
      files: { 'topics/music/entities/Beta.md': '# Beta' },
      reply: '{"match": true, "path": "wiki/entities/Nowhere.md", "folder": "topics/music"}',
    });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(r.path).toBe('topics/music/entities/Saxophone.md');
  });

  it('only the folder block tells the model to copy a listed path exactly', async () => {
    const single = makeCtx({ pages: [somePage] });
    await resolvePagePath(single.ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(single.calls[0].content).not.toContain('exactly as listed in the existing pages');
    const multi = makeCtx({ rows: [musicRow], pages: [somePage], reply: '{"match": false, "path": null, "folder": "wiki"}' });
    await resolvePagePath(multi.ctx, 'Saxophone', 'entity', 'A wind instrument.');
    expect(multi.calls[0].content).toContain('exactly as listed in the existing pages');
  });
});

describe('one run, two pages with the same name (review of PR #2, finding 6)', () => {
  it('resolved in parallel, both land on the first one\'s folder', async () => {
    const run = createFilingRunState();
    let n = 0;
    const replies = [
      '{"match": false, "path": null, "folder": "topics/music"}',
      '{"match": false, "path": null, "folder": "topics/food"}',
    ];
    const { ctx } = makeCtx({ rows: [musicRow, foodRow], pages: [somePage], run, replyDelay: 5 });
    const client = ctx.getClient()!;
    ctx.getClient = () => ({
      createMessage: async (args: never) => { await client.createMessage(args); return replies[n++]; },
    }) as never;
    const [a, b] = await Promise.all([
      resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.'),
      resolvePagePath(ctx, 'saxophone', 'entity', 'Same instrument.'),
    ]);
    expect(a.path).toBe('topics/music/entities/Saxophone.md');
    expect(b.path).toBe(a.path);
    expect(n).toBe(1);
  });

  // Review of PR #2, round 3, finding 8: the second spelling is kept as an alias.
  it('a second spelling that reuses the first one\'s path is added as an alias', async () => {
    const run = createFilingRunState();
    const { ctx, files } = makeCtx({
      rows: [musicRow],
      run,
      files: { 'topics/music/entities/Hi-Hat.md': '---\ntitle: Hi-Hat\naliases: []\n---\n# Hi-Hat\n' },
    });
    const a = await resolvePagePath(ctx, 'Hi-Hat', 'entity', 'A pair of cymbals.');
    const b = await resolvePagePath(ctx, 'Hi Hat', 'entity', 'Same cymbals.');
    expect(b.path).toBe(a.path);
    // Review of PR #2, round 8, finding 2: the page exists but its merge for
    // this run is still in flight; an alias added now would be overwritten
    // by that merge's write. It is queued, and added after the run.
    expect(files.get('topics/music/entities/Hi-Hat.md')).not.toContain('"Hi Hat"');
    files.set('topics/music/entities/Hi-Hat.md', '---\ntitle: Hi-Hat\naliases: []\n---\n# Hi-Hat\n\nMerged body.\n');
    await applyQueuedAliases(ctx, run);
    expect(files.get('topics/music/entities/Hi-Hat.md')).toContain('"Hi Hat"');
    expect(files.get('topics/music/entities/Hi-Hat.md')).toContain('Merged body.');
  });

  // Review of PR #2, round 5, finding 7: the claimed page may not be written
  // yet when the second spelling comes; the alias waits for it.
  it('the alias of a second spelling waits until the claimed page is written', async () => {
    const run = createFilingRunState();
    const { ctx, files } = makeCtx({ rows: [musicRow], run, pages: [somePage], reply: '{"match": false, "path": null, "folder": "topics/music"}' });
    const a = await resolvePagePath(ctx, 'Hi-Hat', 'entity', 'A pair of cymbals.');
    const b = await resolvePagePath(ctx, 'Hi Hat', 'entity', 'Same cymbals.');
    expect(b.path).toBe(a.path);
    expect(files.has(a.path!)).toBe(false);

    files.set(a.path!, '---\ntitle: Hi-Hat\naliases: []\n---\n# Hi-Hat\n');
    await applyQueuedAliases(ctx, run);
    expect(files.get(a.path!)).toContain('"Hi Hat"');

    // Applied once: a second call adds nothing.
    const after = files.get(a.path!);
    await applyQueuedAliases(ctx, run);
    expect(files.get(a.path!)).toBe(after);
  });
});

describe('`wiki-folder:` is read once per source (review of PR #2, finding 10)', () => {
  it('two pages from one source read the source note once in a run', async () => {
    const run = createFilingRunState();
    const { ctx, reads } = makeCtx({
      rows: [musicRow, foodRow],
      pages: [somePage],
      run,
      files: { 'notes/dinner.md': '---\nwiki-folder: topics/food\n---\nBody' },
    });
    await resolvePagePath(ctx, 'Saxophone', 'entity', 'x', undefined, { sourcePath: 'notes/dinner.md' });
    await resolvePagePath(ctx, 'Trumpet', 'entity', 'y', undefined, { sourcePath: 'notes/dinner.md' });
    expect(reads.filter(p => p === 'notes/dinner.md')).toHaveLength(1);
  });

  // Review of PR #2, round 5, finding 2: pages resolved in parallel share
  // one read, and a bad value is reported once.
  it('pages resolved in parallel read the source once and report a bad value once', async () => {
    const { ctx, reads, ignoredFolders } = makeCtx({
      rows: [musicRow, foodRow],
      pages: [somePage],
      run: createFilingRunState(),
      files: { 'notes/dinner.md': '---\nwiki-folder: nowhere\n---\nBody' },
      reply: '{"match": false, "path": null, "folder": "topics/food"}',
    });
    await Promise.all(['Saxophone', 'Trumpet', 'Tuba'].map(n =>
      resolvePagePath(ctx, n, 'entity', 'x', undefined, { sourcePath: 'notes/dinner.md' })));
    expect(reads.filter(p => p === 'notes/dinner.md')).toHaveLength(1);
    expect(ignoredFolders).toEqual([{ source: 'notes/dinner.md', value: 'nowhere' }]);
  });

  it('a source that is not a markdown note is not read for `wiki-folder:`', async () => {
    const { ctx, reads } = makeCtx({
      rows: [musicRow],
      pages: [somePage],
      files: { 'notes/scan.pdf': '---\nwiki-folder: topics/music\n---' },
      reply: '{"match": false, "path": null, "folder": "wiki"}',
    });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'x', undefined, { sourcePath: 'notes/scan.pdf' });
    expect(reads).not.toContain('notes/scan.pdf');
    expect(r.path).toBe('wiki/entities/Saxophone.md');
  });
});

describe('classification moves stay inside the page\'s own folder', () => {
  it('an entity in another wiki folder moves to that folder\'s concepts/', async () => {
    const files = {
      'topics/music/entities/Swing.md': '---\ntitle: Swing\n---\n# Swing',
    };
    const renamed: Array<[string, string]> = [];
    const { ctx } = makeCtx({
      rows: [musicRow],
      files,
      pages: [
        { path: 'topics/music/entities/Swing.md', title: 'Swing', wikiLink: '' },
      ],
      reply: '{"match": true, "path": "topics/music/entities/Swing.md", "classification": "concept", "folder": "wiki"}',
    });
    (ctx as { app: unknown }).app = {
      vault: {
        getMarkdownFiles: () => [],
        getAbstractFileByPath: (p: string) => (p in files ? { path: p } : null),
      },
      fileManager: {
        renameFile: async (f: { path: string }, to: string) => {
          renamed.push([f.path, to]);
          const content = await ctx.tryReadFile(f.path);
          await ctx.createOrUpdateFile(to, content ?? '');
        },
      },
    };
    const r = await resolvePagePath(ctx, 'Swing', 'concept', 'A rhythm feel.');
    expect(renamed).toEqual([['topics/music/entities/Swing.md', 'topics/music/concepts/Swing.md']]);
    expect(r.path).toBe('topics/music/concepts/Swing.md');
  });

  // Review of PR #2, round 5, finding 1: the move's target folder is made
  // first when the other wiki folder has no concepts/ yet.
  it('makes the target folder before the move', async () => {
    const files = { 'topics/music/entities/Swing.md': '---\ntitle: Swing\n---\n# Swing' };
    const steps: string[] = [];
    const { ctx } = makeCtx({
      rows: [musicRow],
      files,
      pages: [{ path: 'topics/music/entities/Swing.md', title: 'Swing', wikiLink: '' }],
      reply: '{"match": true, "path": "topics/music/entities/Swing.md", "classification": "concept", "folder": "wiki"}',
    });
    (ctx as { app: unknown }).app = {
      vault: {
        getMarkdownFiles: () => [],
        getAbstractFileByPath: (p: string) => (p in files ? { path: p } : null),
        createFolder: async (p: string) => { steps.push(`mkdir ${p}`); },
      },
      fileManager: {
        renameFile: async (f: { path: string }, to: string) => {
          steps.push(`move ${to}`);
          await ctx.createOrUpdateFile(to, (await ctx.tryReadFile(f.path)) ?? '');
        },
      },
    };
    await resolvePagePath(ctx, 'Swing', 'concept', 'A rhythm feel.');
    expect(steps.slice(0, 2)).toEqual(['mkdir topics/music/concepts', 'move topics/music/concepts/Swing.md']);
  });
});
