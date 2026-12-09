import { describe, it, expect, vi } from 'vitest';
import {
  planManualMerge,
  applyManualMerge,
  type ManualMergeDeps,
  type ManualMergeLabels,
} from '../../wiki/manual-merge';
import { applyPageGuard } from '../../wiki/page-write-guard';
import { normalizeProvenanceMarkers } from '../../core/provenance-marker';
import { createFakeLinkVault, type FakeLinkVault } from '../__support__/link-vault';

const SRC = 'wiki/entities/Beta.md';
const TGT = 'wiki/entities/Alpha.md';
const TODAY = '2026-12-09';
const LABELS: ManualMergeLabels = {
  relatedEntities: 'Related Entities',
  relatedConcepts: 'Related Concepts',
  mentionsInSource: 'Mentions in Source',
};

function setup(files: Record<string, string>): {
  fake: FakeLinkVault;
  deps: ManualMergeDeps & { getClient: ReturnType<typeof vi.fn> };
  deleted: string[];
} {
  const fake = createFakeLinkVault(files);
  const deleted: string[] = [];
  const deps = {
    vault: fake.vault,
    metadataCache: fake.metadataCache,
    tryReadFile: async (p: string) =>
      fake.vault.getFiles().some(f => f.path === p) ? fake.read(p) : null,
    createOrUpdateFile: async (p: string, c: string) => { fake.write(p, c); },
    deleteFile: async (p: string) => { deleted.push(p); fake.remove(p); },
    // Present only so the test can prove nothing calls it.
    getClient: vi.fn(() => { throw new Error('manual merge must not reach an LLM'); }),
  };
  return { fake, deps, deleted };
}

const plan = (deps: ManualMergeDeps) =>
  planManualMerge(deps, { sourcePath: SRC, targetPath: TGT, labels: LABELS, today: TODAY });

describe('planManualMerge — body', () => {
  it('nests the source body under ## <source title>, drops its H1, demotes its headings', async () => {
    const { deps } = setup({
      [TGT]: '---\ntype: entity\n---\n\n# Alpha\n\nAlpha text.\n',
      [SRC]: [
        '---', 'type: entity', '---', '',
        '# Beta', '',
        'Beta intro.', '',
        '## History', '',
        'Old days.', '',
        '##### Deep', '',
        '###### Deepest', '',
        '```', '# not a heading', '```', '',
      ].join('\n'),
    });
    const p = await plan(deps);
    expect(p.sectionName).toBe('Beta');
    expect(p.collision).toBe(false);
    const body = p.mergedContent.slice(p.mergedContent.indexOf('# Alpha'));
    expect(body).toBe([
      '# Alpha', '',
      'Alpha text.', '',
      '## Beta', '',
      'Beta intro.', '',
      '### History', '',
      'Old days.', '',
      '###### Deep', '',
      '###### Deepest', '',
      '```', '# not a heading', '```', '',
    ].join('\n'));
    expect(p.mergedContent).not.toMatch(/^# Beta$/m);
  });
});

describe('planManualMerge — relation sections', () => {
  it('unions relation items into the target sections, dedups, drops self-links, creates a missing section', async () => {
    const { deps } = setup({
      'wiki/entities/Gamma.md': '',
      'wiki/entities/Delta.md': '',
      'wiki/concepts/Epsilon.md': '',
      [TGT]: [
        '# Alpha', '',
        'Alpha text.', '',
        '## Related Entities', '',
        '- [[entities/Gamma|Gamma]]',
        '- [[entities/Beta|Beta]]', '',
        '## Mentions in Source', '',
        '- "a quote" — [[Note One]]', '',
      ].join('\n'),
      [SRC]: [
        '# Beta', '',
        'Beta text.', '',
        '## Related Entities', '',
        '- [[Gamma]]',
        '- [[entities/Delta|Delta]]',
        '- [[Alpha]]', '',
        '## Related Concepts', '',
        '- [[concepts/Epsilon|Epsilon]]', '',
        '## Mentions in Source', '',
        '- "a quote" — [[Note One]]',
        '- "another" — [[Note Two]]', '',
      ].join('\n'),
    });
    const p = await plan(deps);
    expect(p.mergedContent.slice(p.mergedContent.indexOf('# Alpha'))).toBe([
      '# Alpha', '',
      'Alpha text.', '',
      '## Beta', '',
      'Beta text.', '',
      '## Related Entities', '',
      '- [[entities/Gamma|Gamma]]',
      '- [[entities/Delta|Delta]]', '',
      '## Mentions in Source', '',
      '- "a quote" — [[Note One]]',
      '- "another" — [[Note Two]]', '',
      '## Related Concepts', '',
      '- [[concepts/Epsilon|Epsilon]]', '',
    ].join('\n'));
  });
});

describe('planManualMerge — frontmatter', () => {
  it('unions aliases/sources/tags, adds the source title as alias, takes the earlier created and today as updated, target wins conflicts', async () => {
    const { deps } = setup({
      [TGT]: [
        '---', 'type: entity', 'created: 2026-02-01', 'updated: 2026-03-01',
        'color: red', 'owner: me',
        'sources:', '  - "[[Note One]]"',
        'tags:', '  - person',
        'aliases:', '  - A1',
        '---', '', '# Alpha', '',
      ].join('\n'),
      [SRC]: [
        '---', 'type: concept', 'created: 2026-01-15', 'updated: 2026-04-01',
        'color: blue', 'mood: calm', 'owner: me',
        'sources:', '  - "[[Note One]]"', '  - "[[Note Two]]"',
        'tags:', '  - place',
        'aliases:', '  - B1',
        '---', '', '# Beta', '', 'Text.', '',
      ].join('\n'),
    });
    const p = await plan(deps);
    const fm = p.mergedContent.slice(0, p.mergedContent.indexOf('\n---', 3) + 4);
    expect(fm).toContain('type: entity');
    expect(fm).toContain('created: 2026-01-15');
    expect(fm).toContain(`updated: ${TODAY}`);
    expect(fm).toContain('color: red');
    expect(fm).not.toContain('color: blue');
    expect(fm).toContain('mood: calm');
    expect(fm.match(/owner: me/g)).toHaveLength(1);
    expect(fm).toMatch(/sources:\n {2}- "\[\[Note One\]\]"\n {2}- "\[\[Note Two\]\]"/);
    expect(fm).toMatch(/tags:\n {2}- "person"\n {2}- "place"/);
    expect(fm).toMatch(/aliases:\n {2}- "A1"\n {2}- "Beta"\n {2}- "B1"/);
    expect(p.droppedFrontmatter).toEqual([
      { key: 'type', sourceValue: 'concept' },
      { key: 'color', sourceValue: 'blue' },
    ]);
  });

  it('writes a frontmatter block when only the source has one', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '---\ntags:\n  - place\n---\n\n# Beta\n\nText.\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent.startsWith('---\n')).toBe(true);
    expect(p.mergedContent).toMatch(/tags:\n {2}- "place"/);
    expect(p.mergedContent).toMatch(/aliases:\n {2}- "Beta"/);
  });

  it('reports a nested map or a block scalar that differs (round 2, finding 2)', async () => {
    const { deps } = setup({
      [TGT]: '---\nmeta:\n  a: 1\ndesc: |\n  one\nsame: |\n  x\n---\n\n# Alpha\n',
      [SRC]: '---\nmeta:\n  a: 2\ndesc: |\n  two\nsame: |\n  x\n---\n\n# Beta\n',
    });
    const p = await plan(deps);
    expect(p.droppedFrontmatter.map(d => d.key)).toEqual(['meta', 'desc']);
    expect(p.droppedFrontmatter[0].sourceValue).toContain('a: 2');
    expect(p.mergedContent).toContain('meta:\n  a: 1');
    expect(p.mergedContent).toContain('desc: |\n  one');
  });

  it('reads canonical keys from top-level lines only, so a nested key cannot overwrite them (round 2, finding 2)', async () => {
    const { deps } = setup({
      [TGT]: '---\ntype: entity\ncreated: 2026-03-01\nmeta:\n  type: other\n  created: 2020-01-01\n---\n\n# Alpha\n',
      [SRC]: '---\ncreated: 2026-02-01\nextra:\n  tags: nested\n---\n\n# Beta\n',
    });
    const p = await plan(deps);
    const fm = p.mergedContent.slice(0, p.mergedContent.indexOf('\n---', 3) + 4);
    expect(fm).toMatch(/^type: entity$/m);
    expect(fm).toMatch(/^created: 2026-02-01$/m);
    expect(fm).toContain('meta:\n  type: other\n  created: 2020-01-01');
    expect(fm).toContain('extra:\n  tags: nested');
    expect(fm).not.toMatch(/^ {2}- "?nested"?$/m);
    expect(p.droppedFrontmatter).toEqual([]);
  });

  it('dedupes aliases case-insensitively (round 2, finding 9)', async () => {
    const { deps } = setup({
      [TGT]: '---\naliases:\n  - beta\n  - B1\n---\n\n# Alpha\n',
      [SRC]: '---\naliases:\n  - b1\n---\n\n# Beta\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).toMatch(/aliases:\n {2}- "beta"\n {2}- "B1"\n/);
    expect(p.mergedContent).not.toMatch(/- "Beta"|- "b1"/);
  });
});

describe('planManualMerge — reviewed (finding 6)', () => {
  it('is reviewed only when both pages were reviewed', async () => {
    const one = setup({ [TGT]: '# Alpha\n', [SRC]: '---\nreviewed: true\n---\n\n# Beta\n' });
    expect((await plan(one.deps)).mergedContent).not.toContain('reviewed:');
    const both = setup({
      [TGT]: '---\nreviewed: true\n---\n\n# Alpha\n',
      [SRC]: '---\nreviewed: true\n---\n\n# Beta\n',
    });
    expect((await plan(both.deps)).mergedContent).toContain('reviewed: true');
    const targetOnly = setup({ [TGT]: '---\nreviewed: true\n---\n\n# Alpha\n', [SRC]: '# Beta\n' });
    expect((await plan(targetOnly.deps)).mergedContent).not.toContain('reviewed:');
  });
});

describe('planManualMerge — heading collision', () => {
  it('names the section "<title> (merged)" when the title equals a target heading', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n\n## Beta\n\nAlready here.\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
    });
    const p = await plan(deps);
    expect(p.collision).toBe(true);
    expect(p.sectionName).toBe('Beta (merged)');
    expect(p.mergedContent).toContain('## Beta (merged)\n\nText.');
    await applyManualMerge(deps, p);
  });

  it('keeps the section name when only a nested source heading clashes, and nests the anchor for it (finding 9)', async () => {
    const { deps, fake } = setup({
      [TGT]: '# Alpha\n\n## Notes\n\nA.\n',
      [SRC]: '# Beta\n\n## Notes\n\nB.\n\n## Unique\n\nC.\n',
      'Notes/Gamma.md': '[[Beta]] [[Beta#Notes]] [[Beta#Unique]]\n',
    });
    const p = await plan(deps);
    expect(p.collision).toBe(false);
    expect(p.sectionName).toBe('Beta');
    await applyManualMerge(deps, p);
    expect(fake.read('Notes/Gamma.md')).toBe(
      '[[Alpha#Beta|Beta]] [[Alpha#Beta#Notes]] [[Alpha#Unique]]\n'
    );
  });
});

describe('planManualMerge — links inside the merged page', () => {
  it('turns target links to the source into same-page heading links', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n\nSee [[Beta]], [[Beta|b]] and [[Beta#History]].\n',
      [SRC]: '# Beta\n\nSee [[Beta#History]].\n\n## History\n\nOld.\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).toContain('See [[#Beta]], [[#Beta|b]] and [[#History]].');
    expect(p.mergedContent).toContain('## Beta\n\nSee [[#History]].');
  });

  it('turns a markdown link in the target into a same-page markdown link, keeping its text (finding 1)', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n\nSee [the beta](Beta.md) and [old](Beta.md#Old%20days).\n',
      [SRC]: '# Beta\n\n## Old days\n\nText.\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).toContain('See [the beta](#Beta) and [old](#Old%20days).');
  });

  it('keeps an escaped alias pipe in a table row (finding 2)', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n\n| a |\n|---|\n| [[Beta\\|bee]] |\n',
      [SRC]: '# Beta\n\nText.\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).toContain('| [[#Beta\\|bee]] |');
  });

  it('remaps the source\'s own same-page links (finding 4)', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n\n## Notes\n\nA.\n',
      [SRC]: '# Beta\n\nSee [[#Notes]], [[#Beta]] and [[#Unique]].\n\n## Notes\n\nB.\n\n## Unique\n\nC.\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).toContain('See [[#Beta#Notes]], [[#Beta]] and [[#Unique]].');
  });

  it('maps a link to a source relation section to the target\'s top-level section (finding 5)', async () => {
    const { deps, fake } = setup({
      'wiki/entities/Gamma.md': '',
      [TGT]: '# Alpha\n\n## Related Entities\n\n- [[Gamma]]\n',
      [SRC]: '# Beta\n\nText.\n\n## Related Entities\n\n- [[Gamma]]\n',
      'Notes/Delta.md': 'See [[Beta#Related Entities]] and [[Beta#related entities]].\n',
    });
    await applyManualMerge(deps, await plan(deps));
    expect(fake.read('Notes/Delta.md')).toBe('See [[Alpha#Related Entities]] and [[Alpha#related entities]].\n');
  });

  it('demotes a later H1 under the section instead of ending it (finding 7)', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nA.\n\n# Second\n\nB.\n\n## Third\n\nC.\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).toContain('## Beta\n\nA.\n\n### Second\n\nB.\n\n### Third\n\nC.');
  });

  it('handles CRLF line endings (finding 10)', async () => {
    const { deps, fake } = setup({
      [TGT]: '---\r\ntags:\r\n  - person\r\n---\r\n\r\n# Alpha\r\n\r\nSee [[Beta]].\r\n',
      [SRC]: '# Beta\r\n\r\n## History\r\n\r\nOld.\r\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).not.toContain('\r');
    expect(p.mergedContent).toMatch(/tags:\n {2}- "person"/);
    expect(p.mergedContent).toContain('See [[#Beta]].');
    expect(p.mergedContent).toContain('## Beta\n\n### History\n\nOld.');
    expect(p.mergedContent).not.toMatch(/^# Beta$/m);
    await applyManualMerge(deps, p);
    expect(fake.read(TGT)).toBe(p.mergedContent);
  });
});

describe('applyManualMerge', () => {
  it('writes the target, rewrites vault links, trashes the source, lists every changed file', async () => {
    const { deps, fake, deleted } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
      'Notes/Other.md': 'Nothing.\n',
    });
    const p = await plan(deps);
    expect(p.filesToChange).toEqual([TGT, 'Notes/Gamma.md']);
    const result = await applyManualMerge(deps, p);
    expect(fake.read(TGT)).toBe(p.mergedContent);
    expect(fake.read('Notes/Gamma.md')).toBe('See [[Alpha#Beta|Beta]].\n');
    expect(deleted).toEqual([SRC]);
    expect(result).toMatchObject({ status: 'merged', linksRewritten: 1, filesChanged: 1, stale: 0 });
  });

  it('does not depend on the target cache after the target write (Obsidian indexes late)', async () => {
    const files = {
      [TGT]: '# Alpha\n\nSee [[Beta]].\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
    };
    const { deps, fake, deleted } = setup(files);
    // Freeze every file's cache as it is now, the way the real cache lags a write.
    const frozen = new Map(Object.keys(files).map(p => [p, fake.metadataCache.getFileCache({ path: p })]));
    fake.metadataCache.getFileCache = file => frozen.get(file.path) ?? null;
    const p = await plan(deps);
    const result = await applyManualMerge(deps, p);
    expect(result.stale).toBe(0);
    expect(result.status).toBe('merged');
    expect(deleted).toEqual([SRC]);
  });

  it('applies a link that moved after the preview at its current offset (round 3, finding 1)', async () => {
    const { deps, fake, deleted } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
    });
    const p = await plan(deps);
    fake.write('Notes/Gamma.md', 'Changed by hand. See [[Beta]].\n');
    const result = await applyManualMerge(deps, p);
    expect(result).toMatchObject({ status: 'merged', stale: 0, linksRewritten: 1 });
    expect(fake.read('Notes/Gamma.md')).toBe('Changed by hand. See [[Alpha#Beta|Beta]].\n');
    expect(deleted).toEqual([SRC]);
  });

  it('refuses before any write when a previewed link was removed after the preview (round 3, finding 1)', async () => {
    const { deps, fake, deleted } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
    });
    const p = await plan(deps);
    fake.write('Notes/Gamma.md', 'No link now.\n');
    const result = await applyManualMerge(deps, p);
    expect(result).toMatchObject({ status: 'not-merged', blockedFiles: ['Notes/Gamma.md'] });
    expect(fake.read(TGT)).toBe('# Alpha\n');
    expect(fake.processed).toEqual([]);
    expect(deleted).toEqual([]);
  });

  it('keeps the source when a link edit goes stale during the write (#825 behaviour)', async () => {
    const { deps, fake, deleted } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
    });
    const p = await plan(deps);
    const process = deps.vault.process;
    deps.vault.process = (file, fn) => process(file, data => fn(`Typed meanwhile. ${data}`));
    const result = await applyManualMerge(deps, p);
    expect(result.status).toBe('source-kept');
    expect(result.stale).toBe(1);
    expect(deleted).toEqual([]);
    expect(fake.read(SRC)).toBe('# Beta\n\nText.\n');
  });

  it('refuses before any write when a merged page has no cache entry yet (round 2, finding 1)', async () => {
    // Without a cache entry the target's links to the source cannot be found.
    // The plan already knows the source would be kept, so nothing is written:
    // writing the target and keeping the source would hold the text twice.
    const { deps, fake, deleted } = setup({
      [TGT]: '# Alpha\n\nSee [[Beta]].\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
    });
    const cache = fake.metadataCache.getFileCache;
    fake.metadataCache.getFileCache = file => (file.path === TGT ? null : cache(file));
    const p = await plan(deps);
    expect(p.internalStale).toBe(1);
    expect(p.blockedLinks).toBe(1);
    expect(p.blockedFiles).toEqual([TGT]);
    const result = await applyManualMerge(deps, p);
    expect(result).toMatchObject({ status: 'not-merged', filesChanged: 0, linksRewritten: 0, stale: 1 });
    expect(fake.read(TGT)).toBe('# Alpha\n\nSee [[Beta]].\n');
    expect(fake.read('Notes/Gamma.md')).toBe('See [[Beta]].\n');
    expect(fake.processed).toEqual([]);
    expect(deleted).toEqual([]);
  });

  it('refuses before any write when another note links to the source from a property (finding 3)', async () => {
    const { deps, fake, deleted } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': '---\nup: "[[Beta]]"\n---\nSee [[Beta]].\n',
      'Notes/Delta.md': '---\nsources:\n  - "[[Beta]]"\n---\nBody.\n',
    });
    const p = await plan(deps);
    expect(p.blockedLinks).toBe(1);
    expect(p.blockedFiles).toEqual(['Notes/Gamma.md']);
    const result = await applyManualMerge(deps, p);
    expect(result.status).toBe('not-merged');
    expect(fake.read(TGT)).toBe('# Alpha\n');
    expect(fake.read('Notes/Gamma.md')).toBe('---\nup: "[[Beta]]"\n---\nSee [[Beta]].\n');
    expect(deleted).toEqual([]);
  });

  it('does not block on a sources: entry, which #835 leaves for the dead-link scan', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Delta.md': '---\nsources:\n  - "[[Beta]]"\n---\nBody.\n',
    });
    const p = await plan(deps);
    expect(p.blockedLinks).toBe(0);
    expect((await applyManualMerge(deps, p)).status).toBe('merged');
  });

  it('escapes an added alias pipe in a callout table inside the target (finding 4)', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n\n## Beta\n\nHere.\n\n> | a |\n> |---|\n> | [[Beta]] |\n',
      [SRC]: '# Beta\n\nText.\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).toContain('> | [[#Beta (merged)\\|Beta]] |');
  });

  it('shows the text the write gate will write (finding 5)', async () => {
    const { deps, fake } = setup({ [TGT]: '# Alpha\n', [SRC]: '# Beta\n\nText.\n' });
    const p = await planManualMerge(deps, {
      sourcePath: SRC, targetPath: TGT, labels: LABELS, today: TODAY,
      finalize: c => c.replace('Text.', 'Guarded.'),
    });
    expect(p.mergedContent).toContain('## Beta\n\nGuarded.');
    await applyManualMerge(deps, p);
    expect(fake.read(TGT)).toBe(p.mergedContent);
  });

  it('the write gate is idempotent on a merged page, so the preview is what is written (finding 5)', async () => {
    const { deps } = setup({
      [TGT]: '---\ntype: entity\nsources:\n  - "[[Note One]]"\n---\n# Alpha\n## Facts\nA.\n',
      [SRC]: '---\nsources:\n  - "[[Note Two]]"\n---\n# Beta\n## History\nB.\n',
    });
    const opts = { wikiFolder: 'wiki', preserveCase: false, isWikiContentPage: true };
    const guard = (c: string): string => applyPageGuard(c, opts).content;
    const p = await planManualMerge(deps, {
      sourcePath: SRC, targetPath: TGT, labels: LABELS, today: TODAY, finalize: guard,
    });
    expect(guard(p.mergedContent)).toBe(p.mergedContent);
  });

  it('reports the real partial counts when the link pass throws partway (finding 6)', async () => {
    const { deps, fake, deleted } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta]] and [[Beta|b]].\n',
      'Notes/Delta.md': 'See [[Beta]].\n',
    });
    const p = await plan(deps);
    const process = deps.vault.process;
    deps.vault.process = async (file, fn) => {
      if (file.path === 'Notes/Delta.md') throw new Error('disk full');
      return process(file, fn);
    };
    const result = await applyManualMerge(deps, p);
    expect(result).toMatchObject({ status: 'source-kept', filesChanged: 1, linksRewritten: 2, stale: 1 });
    expect(result.error).toContain('disk full');
    expect(fake.read('Notes/Gamma.md')).toBe('See [[Alpha#Beta|Beta]] and [[Alpha#Beta|b]].\n');
    expect(deleted).toEqual([]);
  });

  it('maps a link rewrite that throws after the target write to source-kept (finding 3)', async () => {
    const { deps, fake, deleted } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
    });
    const p = await plan(deps);
    deps.vault.process = async () => { throw new Error('disk full'); };
    const result = await applyManualMerge(deps, p);
    expect(result.status).toBe('source-kept');
    expect(result.error).toContain('disk full');
    expect(fake.read(TGT)).toBe(p.mergedContent);
    expect(deleted).toEqual([]);
  });

  it('maps a delete that throws to source-not-deleted (finding 3)', async () => {
    const { deps } = setup({ [TGT]: '# Alpha\n', [SRC]: '# Beta\n\nText.\n' });
    const p = await plan(deps);
    deps.deleteFile = async () => { throw new Error('locked'); };
    const result = await applyManualMerge(deps, p);
    expect(result.status).toBe('source-not-deleted');
    expect(result.error).toContain('locked');
  });

  it('refuses before any write when new links to it appeared after the preview (finding 8, round 2 finding 1)', async () => {
    const { deps, fake, deleted } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
    });
    const p = await plan(deps);
    fake.write('Notes/New.md', 'Also [[Beta]].\n');
    fake.write('Notes/Prop.md', '---\nup: "[[Beta]]"\n---\n');
    const result = await applyManualMerge(deps, p);
    expect(result).toMatchObject({ status: 'not-merged', stale: 2 });
    expect(fake.read(TGT)).toBe('# Alpha\n');
    expect(fake.read('Notes/Gamma.md')).toBe('See [[Beta]].\n');
    expect(fake.read('Notes/New.md')).toBe('Also [[Beta]].\n');
    expect(deleted).toEqual([]);
  });

  it('refuses to write when the target or source changed after the preview', async () => {
    const { deps, fake, deleted } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nText.\n',
    });
    const p = await plan(deps);
    fake.write(TGT, '# Alpha\n\nNew text.\n');
    await expect(applyManualMerge(deps, p)).rejects.toThrow(/changed/);
    expect(fake.read(TGT)).toBe('# Alpha\n\nNew text.\n');
    expect(deleted).toEqual([]);
  });

  it('refuses a self-merge', async () => {
    const { deps } = setup({ [TGT]: '# Alpha\n' });
    await expect(
      planManualMerge(deps, { sourcePath: TGT, targetPath: TGT, labels: LABELS, today: TODAY })
    ).rejects.toThrow(/same page/);
  });

  it('never calls an LLM client', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
    });
    await applyManualMerge(deps, await plan(deps));
    expect(deps.getClient).not.toHaveBeenCalled();
  });
});

const GUARD = (c: string): string =>
  applyPageGuard(c, { wikiFolder: 'wiki', preserveCase: false, isWikiContentPage: true }).content;

describe('review round 3', () => {
  it('keeps non-ASCII, spaced and quoted top-level keys, and reports their conflicts (finding 2)', async () => {
    const { deps } = setup({
      [TGT]: '---\ntype: entity\n作者: Ann\ndate created: 2026-01-01\n"a b": 1\n---\n\n# Alpha\n',
      [SRC]: '---\n"type": concept\n作者: Bob\n"c d": 2\nlast seen: 2026-05-01\n---\n\n# Beta\n',
    });
    const p = await planManualMerge(deps, {
      sourcePath: SRC, targetPath: TGT, labels: LABELS, today: TODAY, finalize: GUARD,
    });
    const fm = p.mergedContent.slice(0, p.mergedContent.indexOf('\n---', 3) + 4);
    expect(fm).toMatch(/^type: entity$/m);
    expect(fm).toMatch(/^作者: Ann$/m);
    expect(fm).toMatch(/^date created: 2026-01-01$/m);
    expect(fm).toMatch(/^"a b": 1$/m);
    expect(fm).toMatch(/^"c d": 2$/m);
    expect(fm).toMatch(/^last seen: 2026-05-01$/m);
    expect(fm).not.toContain('Bob');
    expect(p.droppedFrontmatter).toEqual([
      { key: 'type', sourceValue: 'concept' },
      { key: '作者', sourceValue: 'Bob' },
    ]);
  });

  it('strips quotes before comparing created and type (finding 8)', async () => {
    const { deps } = setup({
      [TGT]: '---\ntype: "entity"\ncreated: "2026-03-01"\n---\n\n# Alpha\n',
      [SRC]: '---\ntype: entity\ncreated: \'2026-02-01\'\n---\n\n# Beta\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).toMatch(/^created: 2026-02-01$/m);
    expect(p.mergedContent).toMatch(/^type: entity$/m);
    expect(p.droppedFrontmatter).toEqual([]);
  });

  it('changes only list items in a relation section, and leaves one the source adds nothing to untouched (finding 7)', async () => {
    const { deps } = setup({
      'wiki/entities/Gamma.md': '',
      'wiki/entities/Delta.md': '',
      'wiki/entities/Epsilon.md': '',
      [TGT]: [
        '# Alpha', '',
        '## Related Entities',
        'Some people.', '',
        '- [[Gamma]]', '  a note', '',
        '- [[Delta]]', '',
        'Closing line.', '',
        '## Related Concepts',
        '- [[Zeta]]', '', '',
        '- [[Eta]]', '',
      ].join('\n'),
      [SRC]: '# Beta\n\nText.\n\n## Related Entities\n\n- [[Delta]]\n- [[Epsilon]]\n',
    });
    const p = await plan(deps);
    const body = p.mergedContent.slice(p.mergedContent.indexOf('# Alpha'));
    expect(body).toContain([
      '## Related Entities',
      'Some people.', '',
      '- [[Gamma]]', '  a note', '',
      '- [[Delta]]',
      '- [[Epsilon]]', '',
      'Closing line.',
    ].join('\n'));
    expect(body).toContain('## Related Concepts\n- [[Zeta]]\n\n\n- [[Eta]]\n');
  });

  it('re-resolves links in the moved body from the target\'s folder (finding 6)', async () => {
    const target = 'wiki/concepts/Alpha.md';
    const { deps } = setup({
      'wiki/entities/a.png': '',
      'wiki/entities/Foo.md': '',
      'wiki/entities/Gamma.md': '',
      'wiki/concepts/Gamma.md': '',
      [target]: '# Alpha\n',
      [SRC]: '# Beta\n\n![[./a.png]] [c](./Foo.md) [[Gamma]] [[concepts/Gamma]]\n',
    });
    const p = await planManualMerge(deps, { sourcePath: SRC, targetPath: target, labels: LABELS, today: TODAY });
    expect(p.mergedContent).toContain('![[entities/a.png]] [c](entities/Foo.md) [[entities/Gamma]] [[concepts/Gamma]]');
    expect(p.blockedLinks).toBe(0);
  });

  describe('merging two pages of the sources folder (finding 3)', () => {
    const S_SRC = 'wiki/sources/Beta.md';
    const S_TGT = 'wiki/sources/Alpha.md';
    const planSources = (deps: ManualMergeDeps) => planManualMerge(deps, {
      sourcePath: S_SRC, targetPath: S_TGT, labels: LABELS, today: TODAY, rewriteSourcesLinks: true,
    });

    it('rewrites sources: entries in other notes to the target page, and lists those files', async () => {
      const { deps, fake, deleted } = setup({
        [S_TGT]: '---\nsources:\n  - "[[Beta]]"\n  - "[[Note One]]"\n---\n\n# Alpha\n',
        [S_SRC]: '---\nsources:\n  - "[[Beta]]"\n---\n\n# Beta\n\nText.\n',
        'wiki/entities/Gamma.md': '---\nsources:\n  - "[[Beta]]"\n  - "[[Other]]"\n---\nBody [[Beta]].\n',
        'wiki/entities/Delta.md': '---\nsources: ["[[sources/Beta]]"]\n---\nBody.\n',
      });
      const p = await planSources(deps);
      expect(p.blockedLinks).toBe(0);
      expect(p.filesToChange).toEqual([S_TGT, 'wiki/entities/Delta.md', 'wiki/entities/Gamma.md']);
      // The target's and the source's own entries for the source page are dropped, not turned into self-links.
      const fm = p.mergedContent.slice(0, p.mergedContent.indexOf('\n---', 3) + 4);
      expect(fm).not.toContain('[[Beta]]');
      expect(fm).not.toContain('[[Alpha]]');
      expect(fm).toContain('[[Note One]]');
      const result = await applyManualMerge(deps, p);
      expect(result.status).toBe('merged');
      expect(fake.read('wiki/entities/Gamma.md')).toBe(
        '---\nsources:\n  - "[[Alpha]]"\n  - "[[Other]]"\n---\nBody [[Alpha#Beta|Beta]].\n'
      );
      expect(fake.read('wiki/entities/Delta.md')).toBe('---\nsources: ["[[sources/Alpha]]"]\n---\nBody.\n');
      expect(deleted).toEqual([S_SRC]);
    });

    it('keeps a body provenance marker well formed', async () => {
      const { deps, fake } = setup({
        [S_TGT]: '# Alpha\n',
        [S_SRC]: '# Beta\n',
        'wiki/entities/Gamma.md': 'A fact. ^[Source: [[Beta]]]\n',
      });
      await applyManualMerge(deps, await planSources(deps));
      const text = fake.read('wiki/entities/Gamma.md');
      expect(text).toBe('A fact. ^[Source: [[Alpha#Beta|Beta]]]\n');
      expect(normalizeProvenanceMarkers(text)).toBe(text);
    });

    it('refuses before any write when a sources: entry changed after the preview', async () => {
      const { deps, fake } = setup({
        [S_TGT]: '# Alpha\n',
        [S_SRC]: '# Beta\n',
        'wiki/entities/Gamma.md': '---\nsources:\n  - "[[Beta]]"\n---\nBody.\n',
      });
      const p = await planSources(deps);
      fake.write('wiki/entities/Gamma.md', '---\nsources:\n  - "[[Other]]"\n---\nBody.\n');
      const result = await applyManualMerge(deps, p);
      expect(result.status).toBe('not-merged');
      expect(fake.read(S_TGT)).toBe('# Alpha\n');
    });
  });

  it('tells the host about every file it rewrites, before writing it (finding 4)', async () => {
    const { deps, fake } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
    });
    const order: string[] = [];
    deps.beforeWrite = path => { order.push(`note ${path}`); };
    const process = deps.vault.process;
    deps.vault.process = (file, fn) => { order.push(`write ${file.path}`); return process(file, fn); };
    await applyManualMerge(deps, await plan(deps));
    expect(order).toEqual(['note Notes/Gamma.md', 'write Notes/Gamma.md']);
    expect(fake.read('Notes/Gamma.md')).toBe('See [[Alpha#Beta|Beta]].\n');
  });
});

describe('review round 4', () => {
  describe('links the cache does not know yet (finding 2)', () => {
    it('blocks when the merged text still holds a link to the source', async () => {
      const { deps, fake, deleted } = setup({
        [TGT]: '# Alpha\n',
        [SRC]: '# Beta\n\nText, see [[Beta]].\n',
      });
      fake.staleCache(SRC, '# Beta\n\nText.\n');
      const p = await plan(deps);
      expect(p.blockedLinks).toBe(1);
      expect(p.blockedFiles).toEqual([TGT]);
      const result = await applyManualMerge(deps, p);
      expect(result.status).toBe('not-merged');
      expect(fake.read(TGT)).toBe('# Alpha\n');
      expect(deleted).toEqual([]);
    });

    it('blocks on a note whose cache lags its file and whose text links to the source, until it is indexed', async () => {
      const { deps, fake, deleted } = setup({
        [TGT]: '# Alpha\n',
        [SRC]: '# Beta\n\nText.\n',
        'Notes/Gamma.md': 'See [[Beta]].\n',
        'Notes/Busy.md': 'Typing, no link.\n',
      });
      deps.isIndexed = fake.isIndexed;
      fake.staleCache('Notes/Gamma.md', 'Nothing yet.\n');
      fake.staleCache('Notes/Busy.md', '');
      const blocked = await plan(deps);
      expect(blocked.blockedLinks).toBe(1);
      expect(blocked.blockedFiles).toEqual(['Notes/Gamma.md']);
      expect((await applyManualMerge(deps, blocked)).status).toBe('not-merged');
      expect(deleted).toEqual([]);

      fake.indexAll();
      const p = await plan(deps);
      expect(p.blockedLinks).toBe(0);
      expect(await applyManualMerge(deps, p)).toMatchObject({ status: 'merged', linksRewritten: 1 });
      expect(fake.read('Notes/Gamma.md')).toBe('See [[Alpha#Beta|Beta]].\n');
    });

    it('blocks at apply on a link written after the preview that the cache has not seen', async () => {
      const { deps, fake, deleted } = setup({ [TGT]: '# Alpha\n', [SRC]: '# Beta\n\nText.\n' });
      deps.isIndexed = fake.isIndexed;
      const p = await plan(deps);
      expect(p.blockedLinks).toBe(0);
      fake.write('Notes/New.md', 'Just typed [[Beta]].\n');
      fake.staleCache('Notes/New.md', '');
      const result = await applyManualMerge(deps, p);
      expect(result).toMatchObject({ status: 'not-merged', reason: 'blocked', blockedFiles: ['Notes/New.md'] });
      expect(fake.read(TGT)).toBe('# Alpha\n');
      expect(deleted).toEqual([]);
    });

    it('blocks when the source or the target is not indexed yet', async () => {
      const { deps, fake } = setup({ [TGT]: '# Alpha\n', [SRC]: '# Beta\n\nText.\n' });
      deps.isIndexed = fake.isIndexed;
      fake.staleCache(TGT, '# Alpha\n');
      const p = await plan(deps);
      expect(p.blockedLinks).toBe(1);
      expect(p.blockedFiles).toEqual([TGT]);
    });
  });

  describe('sources: entries (finding 4)', () => {
    const S_SRC = 'wiki/sources/Beta.md';
    const S_TGT = 'wiki/sources/Alpha.md';
    const planSources = (deps: ManualMergeDeps) => planManualMerge(deps, {
      sourcePath: S_SRC, targetPath: S_TGT, labels: LABELS, today: TODAY, rewriteSourcesLinks: true,
    });

    it('drops the #subpath of an entry it rewrites, and keeps its display text', async () => {
      const { deps, fake } = setup({
        [S_TGT]: '# Alpha\n',
        [S_SRC]: '# Beta\n',
        'wiki/entities/Gamma.md': '---\nsources:\n  - "[[Beta#Part|The beta]]"\n---\nBody.\n',
      });
      expect((await applyManualMerge(deps, await planSources(deps))).status).toBe('merged');
      expect(fake.read('wiki/entities/Gamma.md')).toBe('---\nsources:\n  - "[[Alpha|The beta]]"\n---\nBody.\n');
    });

    it('removes the entry when the note already lists the target, in a block list and in a flow list', async () => {
      const { deps, fake } = setup({
        [S_TGT]: '# Alpha\n',
        [S_SRC]: '# Beta\n',
        'wiki/entities/Gamma.md': '---\nsources:\n  - "[[Alpha]]"\n  - "[[Beta]]"\ntype: entity\n---\nBody.\n',
        'wiki/entities/Delta.md': '---\nsources: ["[[Beta]]", "[[Alpha]]"]\n---\nBody.\n',
        'wiki/entities/Eps.md': '---\nsources:\n  - "[[Beta]]"\n  - "[[sources/Beta]]"\n---\nBody.\n',
      });
      const p = await planSources(deps);
      expect(p.blockedLinks).toBe(0);
      expect((await applyManualMerge(deps, p)).status).toBe('merged');
      expect(fake.read('wiki/entities/Gamma.md')).toBe('---\nsources:\n  - "[[Alpha]]"\ntype: entity\n---\nBody.\n');
      expect(fake.read('wiki/entities/Delta.md')).toBe('---\nsources: ["[[Alpha]]"]\n---\nBody.\n');
      expect(fake.read('wiki/entities/Eps.md')).toBe('---\nsources:\n  - "[[Alpha]]"\n---\nBody.\n');
    });

    it('rewrites the first of two identical entries and removes the second', async () => {
      const { deps, fake } = setup({
        [S_TGT]: '# Alpha\n',
        [S_SRC]: '# Beta\n',
        'wiki/entities/Gamma.md': '---\nsources:\n  - "[[Beta]]"\n  - "[[Other]]"\n  - "[[Beta]]"\n---\nBody.\n',
      });
      const p = await planSources(deps);
      expect(p.blockedLinks).toBe(0);
      expect((await applyManualMerge(deps, p)).status).toBe('merged');
      expect(fake.read('wiki/entities/Gamma.md')).toBe('---\nsources:\n  - "[[Alpha]]"\n  - "[[Other]]"\n---\nBody.\n');
    });
  });

  describe('a link that changed since the preview (finding 5)', () => {
    it('is counted once, with its own reason', async () => {
      const { deps, fake, deleted } = setup({
        [TGT]: '# Alpha\n',
        [SRC]: '# Beta\n\nText.\n',
        'Notes/Gamma.md': 'See [[Beta]].\n',
      });
      const p = await plan(deps);
      fake.write('Notes/Gamma.md', 'See [[Beta|the beta]].\n');
      const result = await applyManualMerge(deps, p);
      expect(result).toMatchObject({ status: 'not-merged', reason: 'changed', stale: 1, blockedFiles: ['Notes/Gamma.md'] });
      expect(fake.processed).toEqual([]);
      expect(deleted).toEqual([]);
    });
  });

  describe('canvases (finding 6)', () => {
    const canvas = (nodes: unknown[]): string => JSON.stringify({ nodes, edges: [] });

    it('counts file nodes and text-node links to the source as blocking, and leaves the canvas alone', async () => {
      const board = canvas([
        { id: '1', type: 'file', file: SRC, x: 0, y: 0, width: 1, height: 1 },
        { id: '2', type: 'text', text: 'See [[Beta]] and [[Alpha]].', x: 0, y: 0, width: 1, height: 1 },
        { id: '3', type: 'file', file: TGT, x: 0, y: 0, width: 1, height: 1 },
      ]);
      const { deps, fake, deleted } = setup({
        [TGT]: '# Alpha\n',
        [SRC]: '# Beta\n\nText.\n',
        'Boards/Map.canvas': board,
        'Boards/Other.canvas': canvas([{ id: '1', type: 'text', text: 'No links.', x: 0, y: 0, width: 1, height: 1 }]),
      });
      const p = await plan(deps);
      expect(p.blockedLinks).toBe(2);
      expect(p.blockedFiles).toEqual(['Boards/Map.canvas']);
      expect((await applyManualMerge(deps, p)).status).toBe('not-merged');
      expect(fake.read('Boards/Map.canvas')).toBe(board);
      expect(deleted).toEqual([]);
    });

    it('blocks at apply on a canvas reference added after the preview', async () => {
      const { deps, fake, deleted } = setup({ [TGT]: '# Alpha\n', [SRC]: '# Beta\n\nText.\n' });
      const p = await plan(deps);
      fake.write('Boards/Map.canvas', canvas([{ id: '1', type: 'file', file: SRC, x: 0, y: 0, width: 1, height: 1 }]));
      const result = await applyManualMerge(deps, p);
      expect(result).toMatchObject({ status: 'not-merged', blockedFiles: ['Boards/Map.canvas'] });
      expect(deleted).toEqual([]);
    });
  });
});

describe('review round 5', () => {
  describe('sources: entries in other forms (finding 1)', () => {
    const S_SRC = 'wiki/sources/Beta.md';
    const S_TGT = 'wiki/sources/Alpha.md';
    const planSources = (deps: ManualMergeDeps) => planManualMerge(deps, {
      sourcePath: S_SRC, targetPath: S_TGT, labels: LABELS, today: TODAY, rewriteSourcesLinks: true,
    });

    it('removes an entry from a flow list written over several lines', async () => {
      const { deps, fake } = setup({
        [S_TGT]: '# Alpha\n',
        [S_SRC]: '# Beta\n',
        'wiki/entities/Gamma.md': '---\nsources: [\n  "[[Alpha]]",\n  "[[Beta]]"\n]\n---\nBody.\n',
        'wiki/entities/Delta.md': '---\nsources: [\n  "[[Beta]]",\n  "[[Alpha]]"\n]\n---\nBody.\n',
      });
      const p = await planSources(deps);
      expect(p.blockedLinks).toBe(0);
      expect((await applyManualMerge(deps, p)).status).toBe('merged');
      expect(fake.read('wiki/entities/Gamma.md')).toBe('---\nsources: [\n  "[[Alpha]]"\n]\n---\nBody.\n');
      expect(fake.read('wiki/entities/Delta.md')).toBe('---\nsources: [\n  "[[Alpha]]"\n]\n---\nBody.\n');
    });

    it('removes a block list entry that carries a trailing comment', async () => {
      const { deps, fake } = setup({
        [S_TGT]: '# Alpha\n',
        [S_SRC]: '# Beta\n',
        'wiki/entities/Gamma.md': '---\nsources:\n  - "[[Alpha]]"\n  - "[[Beta]]"  # the old page\ntype: entity\n---\nBody.\n',
      });
      expect((await applyManualMerge(deps, await planSources(deps))).status).toBe('merged');
      expect(fake.read('wiki/entities/Gamma.md')).toBe('---\nsources:\n  - "[[Alpha]]"\ntype: entity\n---\nBody.\n');
    });

    it('rewrites and removes entries in CRLF frontmatter where sources: is not the last key', async () => {
      const { deps, fake } = setup({
        [S_TGT]: '# Alpha\n',
        [S_SRC]: '# Beta\n',
        'wiki/entities/Gamma.md': '---\r\nsources:\r\n  - "[[Alpha]]"\r\n  - "[[Beta]]"\r\ntype: entity\r\n---\r\nBody.\r\n',
        'wiki/entities/Delta.md': '---\r\nsources:\r\n  - "[[Beta]]"\r\ntype: entity\r\n---\r\nBody.\r\n',
      });
      expect((await applyManualMerge(deps, await planSources(deps))).status).toBe('merged');
      expect(fake.read('wiki/entities/Gamma.md')).toBe('---\r\nsources:\r\n  - "[[Alpha]]"\r\ntype: entity\r\n---\r\nBody.\r\n');
      expect(fake.read('wiki/entities/Delta.md')).toBe('---\r\nsources:\r\n  - "[[Alpha]]"\r\ntype: entity\r\n---\r\nBody.\r\n');
    });

    it('blocks in the preview, not with "run again", an entry the text step cannot rewrite', async () => {
      const G = 'wiki/entities/Gamma.md';
      const { deps, fake, deleted } = setup({
        [S_TGT]: '# Alpha\n',
        [S_SRC]: '# Beta\n',
        [G]: '---\nsources:\n  - "[[Beta|B]]"\n---\nBody.\n',
      });
      // The cache reports a form the text does not hold.
      const cache = fake.metadataCache.getFileCache;
      fake.metadataCache.getFileCache = f => (f.path === G
        ? { ...cache(f), frontmatterLinks: [{ key: 'sources.0', link: 'Beta', original: '[[Beta]]' }] }
        : cache(f));
      const p = await planSources(deps);
      expect(p.blockedLinks).toBe(1);
      expect(p.blockedFiles).toEqual([G]);
      const result = await applyManualMerge(deps, p);
      expect(result).toMatchObject({ status: 'not-merged', reason: 'blocked', blockedFiles: [G] });
      expect(fake.read(S_TGT)).toBe('# Alpha\n');
      expect(deleted).toEqual([]);
    });
  });

  it('does not copy the source\'s identity keys into the target, and lists them as dropped (finding 3)', async () => {
    const { deps } = setup({
      [TGT]: '---\ntype: entity\n---\n# Alpha\n',
      [SRC]: '---\ntype: entity\ntitle: Beta page\nuid: b-123\ncolor: blue\n---\n# Beta\n\nText.\n',
    });
    const p = await plan(deps);
    const fm = p.mergedContent.slice(0, p.mergedContent.indexOf('\n---', 3));
    expect(fm).not.toContain('title:');
    expect(fm).not.toContain('uid:');
    expect(fm).toContain('color: blue');
    expect(p.droppedFrontmatter.map(d => d.key)).toEqual(['title', 'uid']);
  });

  it('turns the source\'s links to the target into same-page links, and drops a link with no section (finding 4)', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n\n## Intro\n\nHi.\n',
      [SRC]: '# Beta\n\nSee [[Alpha]], [[Alpha|the alpha]], ![[Alpha#Intro]], [[Alpha#Intro|intro]], [a](Alpha.md) and ![[Alpha]].\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).toContain('See Alpha, the alpha, [[#Intro]], [[#Intro|intro]], a and Alpha.');
    expect(p.blockedLinks).toBe(0);
  });

  it('flattens a nested link through headings that clamp at H6 (finding 5)', async () => {
    const { deps, fake } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\n##### Deep\n\n###### Deeper\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta#Deep#Deeper]] and [[Beta#Deep]].\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).toContain('###### Deep\n\n###### Deeper');
    await applyManualMerge(deps, p);
    expect(fake.read('Notes/Gamma.md')).toBe('See [[Alpha#Beta#Deeper]] and [[Alpha#Deep]].\n');
  });
});

describe('review round 6: headings come from the metadata cache', () => {
  it('reads a heading with a closing # run as Obsidian does, so the collision is seen (finding 2)', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n\n## Beta ##\n\nOld.\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
    });
    const p = await plan(deps);
    expect(p.collision).toBe(true);
    expect(p.sectionName).toBe('Beta (merged)');
  });

  it('sees a setext heading in the target, and demotes one in the source', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n\nBeta\n----\n\nOld.\n',
      [SRC]: '# Beta\n\nIntro.\n\nHistory\n-------\n\nOld days.\n',
    });
    const p = await plan(deps);
    expect(p.collision).toBe(true);
    expect(p.mergedContent).toContain('## Beta (merged)\n\nIntro.\n\n### History\n\nOld days.\n');
    // The target's own setext section is kept as written.
    expect(p.mergedContent).toContain('Beta\n----\n\nOld.\n');
  });

  it('drops a setext H1 of the source', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: 'Beta\n====\n\nText.\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).toContain('## Beta\n\nText.\n');
    expect(p.mergedContent).not.toContain('====');
  });

  it('does not take a # line for a heading inside a fence that holds another fence marker', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\n~~~\n```\n## Not a heading\n~~~\n\n## Real\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).toContain('~~~\n```\n## Not a heading\n~~~\n\n### Real\n');
  });

  it('keeps an indented heading and a closing # run when it demotes', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\n  ## History ##\n\nOld.\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).toContain('### History ##\n\nOld.\n');
  });

  it('keeps a heading inside a callout in its callout: it moves down, and neither is dropped nor splits the page', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n\n> [!note]\n> ## Quoted\n> text\n\nAfter.\n\n## Related Entities\n\n- [[Gamma]]\n',
      [SRC]: '> [!info]\n> # Boxed\n> ## Inner\n\n# Beta\n\nText.\n',
      'wiki/entities/Gamma.md': '# Gamma\n',
    });
    const p = await plan(deps);
    const body = p.mergedContent.slice(p.mergedContent.indexOf('# Alpha'));
    expect(body).toBe([
      '# Alpha', '',
      '> [!note]', '> ## Quoted', '> text', '',
      'After.', '',
      '## Beta', '',
      // The blank lines on both sides of the dropped `# Beta` stay.
      '> [!info]', '> ### Boxed', '> ### Inner', '', '',
      'Text.', '',
      '## Related Entities', '',
      '- [[Gamma]]', '',
    ].join('\n'));
  });

  it('compares headings with the host\'s own key, so punctuation Obsidian ignores is a collision', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n\n## Beta!\n\nOld.\n',
      [SRC]: '# Beta\n\nText.\n',
    });
    const headingKey = (s: string): string => s.replace(/[!:.,]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    const p = await plan({ ...deps, headingKey });
    expect(p.collision).toBe(true);
  });

  it('moves a sub-heading of a source relation section into the body, not into the list (minor)', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n\n## Related Entities\n\n- [[Gamma]]\n',
      [SRC]: '# Beta\n\nText.\n\n## Related Entities\n\n- [[Delta]]\n\n### Notes on them\n\nSome prose.\n',
      'wiki/entities/Gamma.md': '# Gamma\n',
      'wiki/entities/Delta.md': '# Delta\n',
    });
    const p = await plan(deps);
    expect(p.mergedContent).toContain('## Beta\n\nText.\n\n#### Notes on them\n\nSome prose.\n\n## Related Entities\n\n- [[Gamma]]\n- [[Delta]]\n');
  });

  it('counts a property link of the target to the source once (minor)', async () => {
    const { deps } = setup({
      [TGT]: '---\nup: "[[Beta]]"\n---\n# Alpha\n',
      [SRC]: '# Beta\n\nText.\n',
    });
    const p = await plan(deps);
    expect(p.blockedLinks).toBe(1);
    expect(p.blockedFiles).toEqual([TGT]);
  });

  it('reads the text of a note whose cache entry is not there yet, and blocks on its link (own review)', async () => {
    const { deps, fake, deleted } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nText.\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
      'Notes/Delta.md': 'Nothing here.\n',
    });
    // Obsidian has the file's record but has not parsed it yet: no cache object.
    const getFileCache = fake.metadataCache.getFileCache;
    deps.metadataCache = {
      ...fake.metadataCache,
      getFileCache: f => (f.path.startsWith('Notes/') ? null : getFileCache(f)),
    };
    const p = await plan(deps);
    expect(p.blockedLinks).toBe(1);
    expect(p.blockedFiles).toEqual(['Notes/Gamma.md']);
    const result = await applyManualMerge(deps, p);
    expect(result.status).toBe('not-merged');
    expect(deleted).toEqual([]);
  });

  it('does not block on a link to the source inside a double-backtick span or a comment (minor)', async () => {
    const { deps } = setup({
      [TGT]: '# Alpha\n',
      [SRC]: '# Beta\n\nWrite ``[[Beta]]`` to link here. %%draft: [[Beta]]%%\n',
    });
    const p = await plan(deps);
    expect(p.blockedLinks).toBe(0);
  });
});
