import { describe, it, expect } from 'vitest';
import {
  planHeadingRetarget,
  applyRetargetEdits,
  referencesInFileTo,
  applyEditsToText,
  countFrontmatterLinksTo,
  countTextLinksTo,
  rebuildReference,
} from '../../core/link-retarget';
import { createFakeLinkVault } from '../__support__/link-vault';

const FROM = 'wiki/entities/Beta.md';
const TO = 'wiki/entities/Alpha.md';

const opts = (extra: Partial<Parameters<typeof planHeadingRetarget>[3]> = {}) => ({
  section: 'Beta',
  sourceTitle: 'Beta',
  skipPaths: new Set([TO]),
  ...extra,
});

const plannedEdits = (...args: Parameters<typeof planHeadingRetarget>) => {
  const plan = planHeadingRetarget(...args);
  expect(plan.unhandled).toBe(0);
  return plan.edits;
};

describe('planHeadingRetarget + applyRetargetEdits (manual merge link forms)', () => {
  it('rewrites [[Source]] to [[Target#Source|Source]]', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n',
      [TO]: '# Alpha\n',
      'Notes/Gamma.md': 'See [[Beta]] here.\n',
    });
    const edits = plannedEdits(fake, FROM, TO,opts());
    const result = await applyRetargetEdits(fake, edits);
    expect(fake.read('Notes/Gamma.md')).toBe('See [[Alpha#Beta|Beta]] here.\n');
    expect(result).toEqual({ filesChanged: 1, linksRewritten: 1, stale: 0 });
  });

  it('keeps display text: [[Source|text]] becomes [[Target#Source|text]]', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n',
      [TO]: '# Alpha\n',
      'Notes/Gamma.md': 'See [[Beta|the beta page]].\n',
    });
    await applyRetargetEdits(fake, plannedEdits(fake, FROM, TO,opts()));
    expect(fake.read('Notes/Gamma.md')).toBe('See [[Alpha#Beta|the beta page]].\n');
  });

  it('maps a heading subpath: [[Source#H]] becomes [[Target#H]]', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n\n## History\n',
      [TO]: '# Alpha\n',
      'Notes/Gamma.md': 'See [[Beta#History]] and [[Beta#History|past]].\n',
    });
    await applyRetargetEdits(fake, plannedEdits(fake, FROM, TO,opts()));
    expect(fake.read('Notes/Gamma.md')).toBe('See [[Alpha#History]] and [[Alpha#History|past]].\n');
  });

  it('uses the mapSubpath callback for a subpath the caller must disambiguate', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n\n## Notes\n',
      [TO]: '# Alpha\n\n## Notes\n',
      'Notes/Gamma.md': 'See [[Beta#Notes]].\n',
    });
    const edits = plannedEdits(fake, FROM, TO,opts({
      mapSubpath: (sub: string) => (sub === '#Notes' ? '#Beta#Notes' : sub),
    }));
    await applyRetargetEdits(fake, edits);
    expect(fake.read('Notes/Gamma.md')).toBe('See [[Alpha#Beta#Notes]].\n');
  });

  it('rewrites an embed to the section, with no alias added', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n',
      [TO]: '# Alpha\n',
      'Notes/Gamma.md': '![[Beta]]\n',
    });
    await applyRetargetEdits(fake, plannedEdits(fake, FROM, TO,opts()));
    expect(fake.read('Notes/Gamma.md')).toBe('![[Alpha#Beta]]\n');
  });

  it('uses the collision section name in the anchor', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n',
      [TO]: '# Alpha\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
    });
    await applyRetargetEdits(fake, plannedEdits(fake, FROM, TO,opts({ section: 'Beta (merged)' })));
    expect(fake.read('Notes/Gamma.md')).toBe('See [[Alpha#Beta (merged)|Beta]].\n');
  });

  it('keeps the link shape: a folder-prefixed link stays folder-prefixed', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n',
      [TO]: '# Alpha\n',
      'wiki/concepts/Delta.md': 'Linked to [[entities/Beta]].\n',
    });
    await applyRetargetEdits(fake, plannedEdits(fake, FROM, TO,opts()));
    expect(fake.read('wiki/concepts/Delta.md')).toBe('Linked to [[entities/Alpha#Beta|Beta]].\n');
  });

  it('skips the target file and the source file, and links in code blocks', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n\n[[Beta]]\n',
      [TO]: '# Alpha\n\nSee [[Beta]].\n',
      'Notes/Code.md': '```\n[[Beta]]\n```\n',
    });
    const edits = plannedEdits(fake, FROM, TO,opts());
    expect(edits).toEqual([]);
    const result = await applyRetargetEdits(fake, edits);
    expect(result).toEqual({ filesChanged: 0, linksRewritten: 0, stale: 0 });
    expect(fake.processed).toEqual([]);
  });

  it('counts a stale reference instead of splicing on a moved offset', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n',
      [TO]: '# Alpha\n',
      'Notes/Gamma.md': 'See [[Beta]].\n',
    });
    const edits = plannedEdits(fake, FROM, TO,opts());
    fake.write('Notes/Gamma.md', 'Edited by hand first. See [[Beta]].\n');
    const result = await applyRetargetEdits(fake, edits);
    expect(result.stale).toBe(1);
    expect(fake.read('Notes/Gamma.md')).toBe('Edited by hand first. See [[Beta]].\n');
  });
});

describe('planHeadingRetarget — markdown links and tables (review findings 1, 2)', () => {
  it('rewrites a markdown link to the section, URL-encoded, keeping its text and .md shape', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n\n## Old days\n',
      [TO]: '# Alpha\n',
      'Notes/Gamma.md': 'See [the beta](Beta.md) and [old](Beta.md#Old%20days).\n',
    });
    await applyRetargetEdits(fake, plannedEdits(fake, FROM, TO,opts({ section: 'Beta (merged)' })));
    expect(fake.read('Notes/Gamma.md')).toBe(
      'See [the beta](Alpha.md#Beta%20%28merged%29) and [old](Alpha.md#Old%20days).\n'
    );
  });

  it('escapes the added alias pipe in a table row', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n',
      [TO]: '# Alpha\n',
      'Notes/Gamma.md': '| a | b |\n|---|---|\n| x | [[Beta]] |\n| y | [[Beta\\|bee]] |\n\nOutside [[Beta]].\n',
    });
    await applyRetargetEdits(fake, plannedEdits(fake, FROM, TO,opts()));
    expect(fake.read('Notes/Gamma.md')).toBe(
      '| a | b |\n|---|---|\n| x | [[Alpha#Beta\\|Beta]] |\n| y | [[Alpha#Beta\\|bee]] |\n\nOutside [[Alpha#Beta|Beta]].\n'
    );
  });
});

describe('referencesInFileTo + applyEditsToText', () => {
  it('finds the references in one file that resolve to a page, with subpaths split', () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n',
      [TO]: '# Alpha\n\n[[Beta]] and [[Beta#History|h]] and [[Gamma]]\n',
      'Gamma.md': '',
    });
    const refs = referencesInFileTo(fake, TO, FROM);
    expect(refs?.map(r => [r.ref.original, r.linkpath, r.subpath])).toEqual([
      ['[[Beta]]', 'Beta', ''],
      ['[[Beta#History|h]]', 'Beta', '#History'],
    ]);
  });

  it('applies edits descending and counts a mismatched offset as stale', () => {
    const text = 'a [[X]] b [[Y]]';
    const out = applyEditsToText(text, [
      { start: 2, end: 7, original: '[[X]]', replacement: '[[Z]]' },
      { start: 10, end: 15, original: '[[Q]]', replacement: '[[W]]' },
    ]);
    expect(out).toEqual({ text: 'a [[Z]] b [[Y]]', applied: 1, stale: 1 });
  });
});

describe('planHeadingRetarget — review round 2', () => {
  it('escapes the added alias pipe in a table inside a callout (finding 4)', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n',
      [TO]: '# Alpha\n',
      'Notes/Gamma.md': '> [!note]\n> | a |\n> |---|\n> | [[Beta]] |\n\nPlain [[Beta]] here.\n',
    });
    await applyRetargetEdits(fake, plannedEdits(fake, FROM, TO, opts()));
    expect(fake.read('Notes/Gamma.md')).toBe(
      '> [!note]\n> | a |\n> |---|\n> | [[Alpha#Beta\\|Beta]] |\n\nPlain [[Alpha#Beta|Beta]] here.\n'
    );
  });

  it('keeps a markdown link title (finding 8)', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n',
      [TO]: '# Alpha\n',
      'Notes/Gamma.md': 'See [the beta](Beta.md "A title").\n',
    });
    await applyRetargetEdits(fake, plannedEdits(fake, FROM, TO, opts()));
    expect(fake.read('Notes/Gamma.md')).toBe('See [the beta](Alpha.md#Beta "A title").\n');
  });

  it('reports the progress made when a file write throws partway (finding 6)', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n',
      [TO]: '# Alpha\n',
      'Notes/Gamma.md': 'See [[Beta]] and [[Beta|b]].\n',
      'Notes/Delta.md': 'See [[Beta]].\n',
    });
    const edits = plannedEdits(fake, FROM, TO, opts());
    const process = fake.vault.process;
    fake.vault.process = async (file, fn) => {
      if (file.path === 'Notes/Delta.md') throw new Error('disk full');
      return process(file, fn);
    };
    const result = await applyRetargetEdits(fake, edits);
    expect(result).toMatchObject({ filesChanged: 1, linksRewritten: 2, stale: 0, notReached: 1 });
    expect(result.error).toContain('disk full');
  });
});

describe('countFrontmatterLinksTo (finding 3)', () => {
  it('counts property links that resolve to the page, not sources: entries, in every file but the page itself', () => {
    const fake = createFakeLinkVault({
      [FROM]: '---\nup: "[[Beta]]"\n---\n# Beta\n',
      [TO]: '---\nrelated:\n  - "[[Beta]]"\n---\n# Alpha\n',
      'Notes/Gamma.md': '---\nup: "[[Beta]]"\nsources:\n  - "[[Beta]]"\n---\nBody [[Beta]].\n',
      'Notes/Delta.md': '---\nup: "[[Other]]"\n---\n',
    });
    expect(countFrontmatterLinksTo(fake, FROM)).toEqual({
      count: 2,
      files: ['Notes/Gamma.md', TO],
      byFile: new Map([[TO, 1], ['Notes/Gamma.md', 1]]),
    });
  });
});

describe('planHeadingRetarget — review round 4', () => {
  it('writes a markdown link destination with only spaces, parentheses and angle brackets escaped (finding 3)', async () => {
    const from = 'wiki/entities/贝塔.md';
    const to = 'wiki/entities/阿尔法 (页).md';
    const fake = createFakeLinkVault({
      [from]: '# 贝塔\n',
      [to]: '# 阿尔法\n',
      'Notes/Gamma.md': 'See [b](贝塔.md).\n',
    });
    await applyRetargetEdits(fake, plannedEdits(fake, from, to, opts({ section: '贝塔 二', sourceTitle: '贝塔', skipPaths: new Set([to]) })));
    expect(fake.read('Notes/Gamma.md')).toBe('See [b](阿尔法%20%28页%29.md#贝塔%20二).\n');
  });

  it('escapes the alias pipe in a callout table written without outer pipes (finding 7)', async () => {
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n',
      [TO]: '# Alpha\n',
      'Notes/Gamma.md': '> [!note]\n> a | b\n> --- | ---\n> x | [[Beta]]\n\n> A quote | with [[Beta]] and no table.\n',
    });
    await applyRetargetEdits(fake, plannedEdits(fake, FROM, TO, opts()));
    expect(fake.read('Notes/Gamma.md')).toBe(
      '> [!note]\n> a | b\n> --- | ---\n> x | [[Alpha#Beta\\|Beta]]\n\n> A quote | with [[Alpha#Beta|Beta]] and no table.\n'
    );
  });
});

describe('countTextLinksTo (round 4, finding 2)', () => {
  it('counts wikilinks, embeds and markdown links in text that resolve to the page, not code or other pages', () => {
    const fake = createFakeLinkVault({ [FROM]: '# Beta\n', [TO]: '# Alpha\n', 'Notes/Other.md': '' });
    const text = [
      '---', 'up: "[[Beta]]"', '---',
      'One [[Beta]], two ![[entities/Beta#Part|x]], three [b](Beta.md "t"), four [b](<wiki/entities/Beta.md>).',
      'Not [[#Beta]], not [[Alpha#Beta|Beta]], not [o](Other.md), not [w](https://example.com/Beta), not `[[Beta]]`.',
      '```', '[[Beta]]', '```', '',
    ].join('\n');
    expect(countTextLinksTo(fake.metadataCache, text, TO, FROM)).toBe(5);
  });
});

describe('review round 6 (minors)', () => {
  it('countTextLinksTo skips multi-backtick code spans and %% comments', () => {
    const fake = createFakeLinkVault({ [FROM]: '# Beta\n', [TO]: '# Alpha\n' });
    const text = [
      'Not ``[[Beta]]``, not ``` a ` [[Beta]] ```, not %%[[Beta]]%%.',
      '%%', 'a block comment with [[Beta]]', '%%',
      'But this one counts: [[Beta]].',
    ].join('\n');
    expect(countTextLinksTo(fake.metadataCache, text, TO, FROM)).toBe(1);
  });
});

describe('review round 7', () => {
  const count = (lines: string[]): number => {
    const fake = createFakeLinkVault({ [FROM]: '# Beta\n', [TO]: '# Alpha\n' });
    return countTextLinksTo(fake.metadataCache, lines.join('\n'), TO, FROM);
  };

  it('does not open a backtick fence whose info string holds a backtick (finding 3)', () => {
    expect(count(['```a`b', '[[Beta]]', '', 'Text.'])).toBe(1);
  });

  it('closes a fence only with a run as long as the opening and no info string (finding 3)', () => {
    expect(count(['````', '[[Beta]]', '```', '[[Beta]]', '```js', '[[Beta]]', '````', 'After: [[Beta]].'])).toBe(1);
    expect(count(['~~~', '[[Beta]]', '```', '~~~~', 'After: [[Beta]].'])).toBe(1);
  });

  it('reads the rest of the file as text when a fence is never closed (finding 3)', () => {
    expect(count(['Before [[Beta]].', '```', '[[Beta]]', 'and [[Beta]]'])).toBe(3);
  });

  it('countTextLinksTo skips the frontmatter sources: key, block and flow (round 8, finding 4)', () => {
    expect(count(['---', 'sources:', '  - "[[Beta]]"', 'up: "[[Beta]]"', '---', 'Body [[Beta]].'])).toBe(2);
    expect(count(['---', 'sources: ["[[Beta]]"]', '---', 'Body.'])).toBe(0);
    expect(count(['---\r', 'sources:\r', '  - "[[Beta]]"\r', '---\r', 'Body.'])).toBe(0);
    expect(count(['Body.', 'sources: [[Beta]]'])).toBe(1);
  });

  it('encodes a % in a markdown link destination as %25 (round 8, finding 6)', () => {
    const ref = { link: 'Beta.md', original: '[b](Beta.md)', position: { start: { offset: 0 }, end: { offset: 12 } } };
    expect(rebuildReference(ref, { linkpath: '50% off', anchor: '#Beta' })).toBe('[b](50%25%20off.md#Beta)');
  });

  it('keeps the link-reduced text of a rewritten wikilink in a note outside the wiki (finding 4)', async () => {
    const N = 'Notes/Gamma.md';
    const fake = createFakeLinkVault({
      [FROM]: '# Beta\n', [TO]: '# Alpha\n',
      [N]: 'See [[Beta#Part]], [[entities/Beta]] and ![[Beta#Part]].\n',
      'wiki/concepts/Eps.md': 'See [[Beta#Part]].\n',
    });
    const edits = plannedEdits(fake, FROM, TO, opts({ keepReducedText: p => !p.startsWith('wiki/') }));
    await applyRetargetEdits(fake, edits);
    expect(fake.read(N)).toBe('See [[Alpha#Part|Beta#Part]], [[entities/Alpha#Beta|Beta]] and ![[Alpha#Part]].\n');
    expect(fake.read('wiki/concepts/Eps.md')).toBe('See [[Alpha#Part]].\n');
  });
});

describe('review round 10', () => {
  const OLD = 'wiki/entities/Source (old).md';
  const countTo = (dest: string, text: string): number => {
    const fake = createFakeLinkVault({ [FROM]: '# Beta\n', [TO]: '# Alpha\n', [OLD]: '# Old\n' });
    return countTextLinksTo(fake.metadataCache, text, TO, dest);
  };

  it('reads a markdown destination in <…> or with balanced parentheses whole (item 3)', () => {
    expect(countTo(OLD, 'See [see](<Source (old).md>).')).toBe(1);
    expect(countTo(OLD, 'See [see](Source%20(old).md "t").')).toBe(1);
    expect(countTo(FROM, 'See [b](Beta.md "t") and [w](https://example.com/(Beta)).')).toBe(1);
    expect(countTo(FROM, "See [b](Beta.md \"a (t)\"), [o](Other's.md) and [e]().")).toBe(1);
  });

  it('counts an unparseable markdown destination only when its text could name the page (item 3, last fixes 2)', () => {
    const PAGE = 'wiki/entities/Source page.md';
    const fake = createFakeLinkVault({ [FROM]: '# Beta\n', [TO]: '# Alpha\n', [PAGE]: '# Page\n' });
    const n = (dest: string, text: string): number => countTextLinksTo(fake.metadataCache, text, TO, dest);
    expect(n(PAGE, 'See [x](Source page.md).')).toBe(1);
    expect(n(PAGE, 'See [x](source page#Part).')).toBe(1);
    expect(n(FROM, 'See [x](Beta.md and more).')).toBe(1);
    expect(n(PAGE, 'See [paper](https://example.org/my paper.pdf).')).toBe(0);
    expect(n(FROM, 'See [paper](https://example.org/my paper.pdf).')).toBe(0);
  });
});
