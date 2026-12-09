import { describe, it, expect } from 'vitest';
import {
  planHeadingRetarget,
  applyRetargetEdits,
  referencesInFileTo,
  applyEditsToText,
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
