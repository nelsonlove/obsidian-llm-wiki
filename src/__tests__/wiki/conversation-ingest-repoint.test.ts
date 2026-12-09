// Review of PR #2, round 4, finding 1: a conversation's summary is written
// before its pages are filed, so it links a new page by its home path. Once
// the pages are written, the run re-points those links to where the pages
// landed, as a file ingest does (WikiEngine.repointLinksAfterRun).

import { describe, it, expect, vi } from 'vitest';
import { ConversationIngestor } from '../../wiki/conversation-ingest';

async function runConversation(wikiFolderRows: unknown[]) {
    const createMessage = vi.fn(async (params: { task?: string }) => {
      if (params.task === 'conversation-extract') {
        return JSON.stringify({
          source_title: 'Drum tuning',
          summary: 'A talk about drum tuning.',
          entities: [{ name: 'Delta', type: 'person', summary: 'A drummer.', mentions_in_source: [] }],
          concepts: [],
        });
      }
      return '# Drum tuning\n\n## Pages\n\n- [[entities/delta|delta]]\n';
    });
    const written = new Map<string, string>();
    const ctx = {
      app: { vault: { getMarkdownFiles: () => [], getAbstractFileByPath: () => null } },
      settings: {
        provider: 'mock', language: 'en', wikiLanguage: 'English', wikiFolder: 'wiki',
        slugCase: 'lower', disableThinking: false, model: 'mock-model',
        wikiFolderRows,
      },
      getClient: () => ({ createMessage }),
      tryReadFile: async () => null,
      createOrUpdateFile: async (path: string, content: string) => { written.set(path, content); },
      buildSystemPrompt: async () => undefined,
      getExistingWikiPages: async () => [],
      getSchemaContext: async () => undefined,
    } as never;
    const order: string[] = [];
    const repointLinksAfterRun = vi.fn(async (_paths: string[]) => { order.push('repoint'); return { pages: 1, links: 1 }; });
    const orch = {
      apiDelay: async () => {},
      ensureWikiStructure: async () => {},
      generateIndex: async () => { order.push('index'); },
      updateLog: async () => {},
      repointLinksAfterRun,
    } as never;
    const pageFactory = {
      createOrUpdateEntityPage: async () => ({ path: 'topics/music/entities/delta.md', created: true }),
      createOrUpdateConceptPage: async () => ({ path: '', created: true }),
    } as never;

    const report = await new ConversationIngestor(ctx, pageFactory, orch)
      .ingestConversation({ messages: [{ role: 'user', content: 'How do I tune a snare?', timestamp: 0 }] });
    return { report, written, repointLinksAfterRun, order };
}

describe('conversation ingest re-points its summary after filing', () => {
  it('passes the summary and every page it wrote to the end-of-run pass', async () => {
    const { report, written, repointLinksAfterRun, order } = await runConversation([{ id: 'r1', type: 'folder', value: 'topics/music' }]);

    expect(report.success).toBe(true);
    expect(written.has('wiki/sources/drum-tuning.md')).toBe(true);
    expect(repointLinksAfterRun).toHaveBeenCalledTimes(1);
    expect(repointLinksAfterRun.mock.calls[0][0]).toEqual(['wiki/sources/drum-tuning.md', 'topics/music/entities/delta.md']);
    expect(order).toEqual(['repoint', 'index']);
  });

  // Review of PR #2, round 6: with the home folder alone no page is filed
  // elsewhere, so a conversation ingest runs as it did before the wiki
  // folders existed: no link pass.
  it('with one wiki folder the link pass does not run', async () => {
    const { report, repointLinksAfterRun, order } = await runConversation([]);

    expect(report.success).toBe(true);
    expect(repointLinksAfterRun).not.toHaveBeenCalled();
    expect(order).toEqual(['index']);
  });
});
