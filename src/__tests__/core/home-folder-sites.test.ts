// One wiki across several folders (`core/wiki-roots.ts`): entity and concept
// pages live in the home folder and in the entities/ and concepts/ of every
// other wiki folder. A site that builds `${wikiFolder}/entities` or filters by
// the home folder's prefix sees the home pages only, which is a bug unless the
// thing it handles lives in the home folder alone.
//
// This test reads the production tree (review of PR #2, round 7). Each hit
// must be on the list below with a one-word reason why the site is home-only:
//
//   sources, log, index, schema, contradictions, assets, welcome — home-only
//     files and folders;
//   structure — the home folder's own subfolders, created or checked;
//   new-page-home — a new page is planned in the home folder (the filing step
//     may place it elsewhere);
//   relpath — strips the home prefix from a link or a path; a page in another
//     wiki folder is linked and passed by its full vault path, which this
//     leaves alone;
//   multiroot — the home test is one branch; the same site handles the other
//     wiki folders itself.
//
// A new hit fails until it is justified here or fixed; an entry that no longer
// matches fails too, so the list stays the current code.

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const SRC = join(__dirname, '..', '..');

function productionFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === '__mocks__') continue;
      out.push(...productionFiles(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

const PATTERNS: readonly RegExp[] = [
  // `${…wikiFolder}/entities`, `${…wikiFolder}/${WIKI_SUBFOLDERS.concepts}`
  /\$\{[^}]*wikiFolder[^}]*\}\/(?:\$\{[^}]*\.)?(?:entities|concepts)\b/,
  // wikiFolder + '/entities'
  /wikiFolder\s*\+\s*['"`]\/(?:entities|concepts)\b/,
  // `${…wikiFolder}/${folder}` — a page path in a computed subfolder
  /\$\{[^}]*wikiFolder[^}]*\}\/\$\{/,
  // a filter by the home prefix
  /(?:startsWith|isInFolderScope)\([^)]*wikiFolder/,
  // a home prefix kept for a later filter
  /(?:const|let)\s+\w*[pP]refix\w*\s*=\s*[^;]*wikiFolder/,
];

const EXCLUDED = new Set(['core/wiki-roots.ts']);

const ALLOWED: Record<string, string> = {
  'core/build-graph.ts:86': 'relpath',
  'core/conflict-resolver.ts:142': 'multiroot',
  'core/conflict-resolver.ts:181': 'new-page-home',
  'core/ensure-welcome-note.ts:118': 'welcome',
  'core/ensure-welcome-note.ts:179': 'welcome',
  'core/hub-link-distinctiveness.ts:203': 'relpath',
  'core/hub-link-distinctiveness.ts:240': 'relpath',
  'core/incomplete-page-cleaner.ts:45': 'multiroot',
  'core/orphan-matcher.ts:107': 'relpath',
  'core/orphan-matcher.ts:200': 'multiroot',
  'core/orphan-matcher.ts:202': 'multiroot',
  'core/prompt-builders.ts:132': 'multiroot',
  'core/related-link-corrector.ts:82': 'multiroot',
  'core/sources-normalizer.ts:72': 'sources',
  'core/sources-normalizer.ts:267': 'multiroot',
  'main-commands/connection-commands.ts:228': 'structure',
  'main-commands/connection-commands.ts:229': 'structure',
  'schema/auto-maintain.ts:503': 'structure',
  'schema/auto-maintain.ts:504': 'structure',
  'schema/auto-maintain.ts:677': 'welcome',
  'schema/auto-maintain.ts:778': 'welcome',
  'schema/schema-manager.ts:351': 'schema',
  'schema/schema-manager.ts:367': 'schema',
  'ui/settings.ts:659': 'structure',
  'ui/settings.ts:660': 'structure',
  'wiki/lint/fix-dead-link.ts:351': 'new-page-home',
  'wiki/lint/merge-duplicates.ts:252': 'relpath',
  'wiki/lint/merge-duplicates.ts:253': 'relpath',
  'wiki/lint/phases/programmatic.ts:146': 'sources',
  'wiki/lint/scanners.ts:311': 'multiroot',
  'wiki/lint/scanners.ts:343': 'sources',
  'wiki/lint/scanners.ts:397': 'sources',
  'wiki/lint/scanners.ts:642': 'sources',
  'wiki/page-factory/contextualize.ts:90': 'sources',
  'wiki/page-factory/merge-page.ts:405': 'relpath',
  'wiki/page-factory/path-resolution.ts:543': 'new-page-home',
  'wiki/page-factory/path-resolution.ts:602': 'multiroot',
  'wiki/page-factory/stub-page.ts:60': 'multiroot',
  'wiki/page-factory/stub-page.ts:195': 'new-page-home',
  'wiki/query-engine/pipeline/load-pages.ts:87': 'multiroot',
  'wiki/query-engine/pipeline/load-pages.ts:117': 'multiroot',
  'wiki/query-engine/pipeline/load-pages.ts:124': 'multiroot',
  'wiki/wiki-engine.ts:439': 'multiroot',
  'wiki/wiki-engine.ts:440': 'multiroot',
  'wiki/wiki-engine.ts:441': 'sources',
  'wiki/wiki-engine.ts:739': 'sources',
  'wiki/wiki-engine.ts:2448': 'structure',
  'wiki/wiki-engine.ts:2449': 'structure',
  'wiki/wiki-engine.ts:3097': 'multiroot',
};

function hits(): string[] {
  const out: string[] = [];
  for (const file of productionFiles(SRC)) {
    const rel = relative(SRC, file).split(sep).join('/');
    if (EXCLUDED.has(rel)) continue;
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      const code = line.trim();
      if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) return;
      if (PATTERNS.some(p => p.test(line))) out.push(`${rel}:${i + 1}`);
    });
  }
  return out.sort();
}

describe('home-folder sites (one wiki across several folders)', () => {
  const found = hits();

  it('every site that sees only the home folder is justified as home-only', () => {
    expect(found.filter(h => !(h in ALLOWED))).toEqual([]);
  });

  it('every entry still matches a site', () => {
    expect(Object.keys(ALLOWED).filter(k => !found.includes(k))).toEqual([]);
  });

  it('every reason is one of the known words', () => {
    const words = new Set(['sources', 'log', 'index', 'schema', 'contradictions', 'assets', 'welcome', 'structure', 'new-page-home', 'relpath', 'multiroot']);
    expect(Object.entries(ALLOWED).filter(([, w]) => !words.has(w))).toEqual([]);
  });
});
