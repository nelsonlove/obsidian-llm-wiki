// The filing step: where a NEW page is written when the wiki spans several
// folders (`core/wiki-roots.ts`). Order: `wiki-folder:` in the source note;
// one folder → no LLM involvement; otherwise the folder choice rides on the
// existing dedup call; an unknown folder or a failure → the home folder, and
// the log is told.

import { describe, it, expect } from 'vitest';
import {
  resolvePagePath,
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
  confirm?: (req: { name: string; pick: string; folders: string[] }) => Promise<string | null>;
} = {}) {
  const files = new Map<string, string>(Object.entries(opts.files ?? {}));
  const calls: Call[] = [];
  const fallbacks: Array<{ name: string; reason: string }> = [];
  const confirmRequests: Array<{ name: string; pick: string; folders: string[] }> = [];
  const ctx: PathResolutionContext = {
    settings: {
      wikiFolder: 'wiki',
      slugCase: 'preserve',
      wikiHomeDescription: '',
      wikiFolderRows: opts.rows ?? [],
      ...opts.settings,
    } as LLMWikiSettings,
    app: { vault: { getMarkdownFiles: () => [] } },
    async tryReadFile(p: string) { return files.get(p) ?? null; },
    async createOrUpdateFile(p: string, c: string) { files.set(p, c); },
    getClient() {
      if (opts.reply === null) return null;
      return {
        createMessage: async (args: { messages: Array<{ content: string }>; response_format?: { schema?: { shape?: Record<string, unknown> } } }) => {
          calls.push({
            content: args.messages[0].content,
            schemaKeys: Object.keys(args.response_format?.schema?.shape ?? {}),
          });
          return opts.reply ?? '{"match": false, "path": null}';
        },
      } as never;
    },
    async buildSystemPrompt() { return 'system'; },
    async getExistingWikiPages() { return opts.pages ?? []; },
    onFilingFallback: f => { fallbacks.push(f); },
    ...(opts.confirm
      ? {
          confirmFiling: async (req: { name: string; pick: string; folders: string[] }) => {
            confirmRequests.push(req);
            return opts.confirm!(req);
          },
        }
      : {}),
  };
  return { ctx, calls, fallbacks, files, confirmRequests };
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

  it('a `wiki-folder:` value that is not a wiki folder is ignored', async () => {
    const { ctx } = makeCtx({
      rows: [musicRow],
      pages: [somePage],
      files: { 'notes/n.md': '---\nwiki-folder: nowhere\n---\nBody' },
      reply: '{"match": false, "path": null, "folder": "topics/music"}',
    });
    const r = await resolvePagePath(ctx, 'Saxophone', 'entity', 'A wind instrument.', undefined, { sourcePath: 'notes/n.md' });
    expect(r.path).toBe('topics/music/entities/Saxophone.md');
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
        getAbstractFileByPath: (p: string) => ({ path: p }),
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
});
