// Related-link prefix corrector — deterministic root-cause fix for `sources/`-prefixed
// related links. Pure, no LLM, O(links).
//
// The Related Concepts / Related Entities sections are LLM-formatted, but the model
// only ever sees a truncated (MAX_PAGES) existing-pages list, so it usually can't find
// the target's path and defaults to the most salient prefix in the prompt — `sources/`
// (which appears in the `sources:` frontmatter, the `## Source` section, and every
// mention citation). Crucially, the worst case is a page and a related sibling
// generated in the SAME run: the sibling is in the list at no MAX_PAGES, because it does
// not exist yet when the prompt is built — so raising the cap can't reach it. The code
// already KNOWS the type of every related name (`related_entities` are entities,
// `related_concepts` are concepts), so re-assert it deterministically after generation
// instead of trusting the guess.
//
// Scoped to the two Related sections by their header label, so the legitimate
// `[[sources/<sourceSlug>]]` citations in "Mentions in Source" — whose names often
// coincide with a related concept (e.g. the source "Gedächtnis" is also a related
// concept) — are never rewritten. No false-merge risk.
//
// Outside those sections a narrower pass runs, with the vault index only: a link
// the model already typed as `entities/X` or `concepts/X` whose page the vault
// holds under the other folder is re-pointed there. Measured on a 3,025-page
// vault, 279 of 314 folder-wrong links stood in prose (Description, Core
// Content, the source page's Key Entities/Concepts) — the section-scoped pass
// never saw them, and every one of them was a dead link in the reader and a
// missing edge in the query graph. Bare `[[X]]` links stay untouched there (no
// section to type them), `sources/` links are never re-typed, and a name the
// vault does not know is left alone.

import { slugify } from './slug';

/** A wiki page as the resolver needs it: where it lives and what it answers to. */
export interface ExistingPageRef {
  path: string;
  title: string;
  aliases?: string[];
}

/**
 * Issue #482 stage 2: the whole vault, deterministically, instead of a window.
 *
 * The comment above explains why the prompt's candidate list cannot do this job
 * — the target is often outside it, and a sibling created in the same run is
 * outside it at any cap. The consequence taken here is to stop showing the list
 * at all (the generation and merge prompts no longer carry `existing_pages`)
 * and to resolve every related link after generation against an index of
 * *every* page: title first, then curated aliases, so `[[E433]]` lands on
 * `entities/Polysorbate` even though no window would have contained it.
 *
 * A name the vault does not know keeps the previous behaviour — folder from the
 * typed related lists, slug from the name — so the dead-link/stub path that
 * requirement 3 of the generation prompt relies on is unchanged.
 *
 * An alias claimed by two pages resolves to neither (the #446 lesson): the
 * ambiguity goes to the typed-list fallback rather than to a coin flip.
 */
/**
 * Full-vault name → path resolver. Titles outrank aliases: a title is the page's
 * own claim to a name, an alias is someone's cross-reference to it. A name two
 * pages claim resolves to neither. Returns the path relative to the wiki folder
 * (`entities/X`), or undefined for a name the vault does not know.
 *
 * The index is keyed case-folded — `slugify(x, false)` — on both sides, per the
 * contract stated at slug.ts: comparison callers must not pass `preserveCase`,
 * so slugs stay comparable whatever the user's `slugCase` setting is. Under
 * `slugCase: 'preserve'` a case-sensitive key would make this resolver stricter
 * than `scanDeadLinks`, which judges over `knownTargetsLower`: a model writing
 * "mediterrane Ernährung" for the page "Mediterrane-Ernährung" would miss the
 * index here and be stamped into a dead link that the scanner would have
 * accepted unchanged.
 *
 * Shared by the link corrector (where the index was born, #482 stage 2) and
 * the candidate gate, which asks the same question — "does the vault have a
 * page for this name?" — before pruning a dropped name from related lists.
 */
export function buildVaultResolver(
  vaultIndex?: { wikiFolder: string; pages: ExistingPageRef[] },
): (name: string) => string | undefined {
  const titles = newNameTiers();
  const aliases = newNameTiers();
  if (vaultIndex) {
    const prefix = vaultIndex.wikiFolder + '/';
    for (const page of vaultIndex.pages) {
      if (!page.path.startsWith(prefix)) {
        // A page in another wiki folder (`core/wiki-roots.ts`): linked by its
        // full vault path. The page list holds only wiki pages, so a path
        // outside the home folder with an entities/ or concepts/ segment is
        // one of them.
        const fullRel = page.path.replace(/\.md$/, '');
        if (!/\/(entities|concepts)\//.test(fullRel)) continue;
        registerName(titles, page.title, fullRel, false);
        for (const alias of page.aliases ?? []) registerName(aliases, alias, fullRel, false);
        continue;
      }
      const relPath = page.path.slice(prefix.length).replace(/\.md$/, '');
      // sources/ is never a body-link target (constraints.ts), and
      // contradictions/ pages are not referenced by name.
      if (!relPath.startsWith('entities/') && !relPath.startsWith('concepts/')) continue;
      registerName(titles, page.title, relPath, true);
      for (const alias of page.aliases ?? []) registerName(aliases, alias, relPath, true);
    }
  }
  return (name: string): string | undefined => {
    const s = slugify(name, false);
    if (!s) return undefined;
    // Home titles, home aliases, then the other folders' titles and aliases.
    // An ambiguous title falls through to the aliases of its tier, as before;
    // a tier that holds the name ambiguously and resolves nothing stops.
    for (const home of [true, false]) {
      const byTitle = lookupName(titles, s, home);
      if (typeof byTitle === 'string') return byTitle;
      const byAlias = lookupName(aliases, s, home);
      if (typeof byAlias === 'string') return byAlias;
      if (byTitle === null || byAlias === null) return undefined;
    }
    return undefined;
  };
}

/**
 * Names to paths in two tiers: the home wiki folder, then every other wiki
 * folder (`core/wiki-roots.ts`). A caller keeps one for titles and one for
 * aliases and looks up home titles, home aliases, other titles, other
 * aliases, in that order. A name the home folder holds once resolves there,
 * whatever another folder holds: it is ambiguous only by the other folder,
 * and the home page is the wiki's own. Two pages of one name in the same
 * tier stay ambiguous.
 */
export interface NameTiers {
  home: Map<string, string>;
  homeClash: Set<string>;
  other: Map<string, string>;
  otherClash: Set<string>;
}

export function newNameTiers(): NameTiers {
  return { home: new Map(), homeClash: new Set(), other: new Map(), otherClash: new Set() };
}

/** Register `raw` (slugged, case-folded) for `relPath` in the home or the other tier. */
export function registerName(tiers: NameTiers, raw: string, relPath: string, home: boolean): void {
  const s = slugify(raw, false);
  if (!s) return;
  const into = home ? tiers.home : tiers.other;
  const clash = home ? tiers.homeClash : tiers.otherClash;
  const prev = into.get(s);
  if (prev && prev !== relPath) { clash.add(s); return; }
  into.set(s, relPath);
}

/** The path for slug `s` in one tier (home or the other folders): `null`
 *  when the tier holds it twice, `undefined` when it does not hold it. */
export function lookupName(tiers: NameTiers, s: string, home: boolean): string | null | undefined {
  if ((home ? tiers.homeClash : tiers.otherClash).has(s)) return null;
  return (home ? tiers.home : tiers.other).get(s);
}

export interface VaultIndex { wikiFolder: string; pages: ExistingPageRef[] }

/** Folder-typed entity/concept link, singular prefixes included; never `sources/`. */
const FOLDER_TYPED_LINK_RE = /\[\[(entities|entity|concepts|concept)\/([^\]|]+)(\|[^\]]*)?\]\]/g;

/** The same link, also with the home folder in front: with more than one
 *  wiki folder a home page is linked by its full vault path (`wikiRelPath`). */
function folderTypedLinkRe(homeFolder: string | undefined): RegExp {
  const home = (homeFolder ?? '').replace(/^\/+|\/+$/g, '');
  if (!home) return FOLDER_TYPED_LINK_RE;
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\[\\[(?:${escaped}\\/)?(entities|entity|concepts|concept)\\/([^\\]|]+)(\\|[^\\]]*)?\\]\\]`, 'g');
}

/**
 * Re-point every folder-typed link on one line to the page the vault holds
 * under that name (title first, then curated alias). A link whose target is
 * already the vault's path, a name the vault does not know, a bare `[[X]]`
 * and any `sources/` link are left byte-identical. Returns the line and how
 * many links moved.
 */
function repointLine(line: string, resolve: (name: string) => string | undefined, homeFolder?: string): { line: string; moved: number } {
  let moved = 0;
  const out = line.replace(folderTypedLinkRe(homeFolder), (full, folder: string, target: string, display?: string) => {
    const inVault = resolve(target);
    // Obsidian resolves links case-insensitively: a link that differs from
    // the vault path only in case already points at the page, and rewriting
    // it would cost a write and count as a move that never happened.
    if (!inVault || inVault.toLowerCase() === `${folder}/${target}`.toLowerCase()) return full;
    moved++;
    return `[[${inVault}|${display ? display.slice(1) : target}]]`;
  });
  return { line: out, moved };
}

/**
 * End-of-run pass over a page (see WikiEngine.repointLinksAfterRun): the
 * same vault resolution as the prose pass in correctRelatedLinkPrefixes,
 * applied to every line, Related sections included. No typed lists, no
 * section fallback — only what the vault can answer for. Pure function.
 */
export function repointFolderTypedLinks(
  content: string,
  vaultIndex: VaultIndex,
): { content: string; moved: number } {
  const resolve = buildVaultResolver(vaultIndex);
  let moved = 0;
  const out = content.split('\n').map(line => {
    const r = repointLine(line, resolve, vaultIndex.wikiFolder);
    moved += r.moved;
    return r.line;
  }).join('\n');
  return { content: out, moved };
}

export function correctRelatedLinkPrefixes(
  content: string,
  relatedEntities: string[] | undefined,
  relatedConcepts: string[] | undefined,
  relatedEntitiesLabel: string,
  relatedConceptsLabel: string,
  vaultIndex?: VaultIndex,
): string {
  // The typed-list map (`folderBySlug` below) keys the same way as the vault
  // resolver: it used to take `preserveCase` from the caller, which kept both
  // of its sides consistent with each other but let the lookup miss whenever
  // the typed list and the link differed only in spelling — "Mediterrane
  // Ernährung" in the list, `[[mediterrane ernährung]]` in the body — so the
  // section won over the known type. No caller passes `preserveCase` any more.
  const resolveInVault = buildVaultResolver(vaultIndex);

  // Name→type map from the typed related lists. Catches links mis-sectioned by
  // the LLM (e.g. an entity listed under Related Concepts): the known type wins
  // over the section's implied type. A name in BOTH lists is ambiguous → defer to
  // the section context.
  const folderBySlug = new Map<string, 'entities' | 'concepts'>();
  const ambiguous = new Set<string>();
  const index = (names: string[] | undefined, folder: 'entities' | 'concepts') => {
    for (const n of names ?? []) {
      const s = slugify(n, false);
      if (!s) continue;
      const prev = folderBySlug.get(s);
      if (prev && prev !== folder) { ambiguous.add(s); continue; }
      folderBySlug.set(s, folder);
    }
  };
  index(relatedEntities, 'entities');
  index(relatedConcepts, 'concepts');

  // Section → implied folder. Match the localized headers AND the canonical
  // English ones: pages merged before the #188 fix carry literal English headers
  // regardless of wikiLanguage, so recognizing both also heals that backlog.
  const sectionFolder = new Map<string, 'entities' | 'concepts'>();
  for (const h of [relatedEntitiesLabel.trim(), 'Related Entities']) sectionFolder.set(h, 'entities');
  for (const h of [relatedConceptsLabel.trim(), 'Related Concepts']) sectionFolder.set(h, 'concepts');

  // #307: the pattern used to accept only the three correct folder names, so a link
  // whose prefix was wrong — the very thing this function repairs — never entered the
  // rewrite. The singular forms are added because the model emits them despite the
  // plural in the prompt; they exist nowhere in the project's path generation
  // (`WIKI_SUBFOLDERS` is hardcoded plural), so accepting them cannot shadow a real
  // folder. Any other prefix stays out on purpose: a link like `[[Arzneimittel/X]]`
  // uses a vault-specific tag as a folder, and rewriting it would overwrite a user
  // intent this function cannot read. Case-sensitive on purpose — see the
  // "is case-sensitive on the folder prefix" test for the contract.
  const linkRe = /\[\[(entities|entity|concepts|concept|sources)\/([^\]|]+)(\|[^\]]*)?\]\]/g;
  // #482 stage 2: without a candidate list in the prompt the model also emits
  // bare `[[Name]]`, which the prefixed pattern above cannot see. In these two
  // sections a bare link is always an entity or concept reference, so it gets
  // the same treatment: resolved against the vault, or folder-stamped from the
  // typed lists so the stub path can pick it up.
  const bareLinkRe = /\[\[(?!entities\/|entity\/|concepts\/|concept\/|sources\/)([^\]|/]+)(\|[^\]]*)?\]\]/g;
  // Prose pass: only folder-typed entity/concept links, only re-pointed to a
  // page the vault actually holds. Everything else on the line is left as is.
  const repointInProse = (line: string): string =>
    vaultIndex ? repointLine(line, resolveInVault, vaultIndex.wikiFolder).line : line;

  let current: 'entities' | 'concepts' | undefined;
  return content.split('\n').map(line => {
    const header = /^#{1,6}\s+(.*?)\s*$/.exec(line);
    if (header) {
      current = sectionFolder.get(header[1].trim());
      return line;
    }
    if (!current) return repointInProse(line);
    const rewrite = (target: string, folder: string | undefined, display: string | undefined): string => {
      // The vault's own answer wins: it knows the real path, including the case
      // where `target` is an alias of a page with a different title.
      const inVault = resolveInVault(target);
      if (inVault) {
        // An already-correct link keeps its exact shape, display or not.
        if (folder && inVault === `${folder}/${target}`) return `[[${inVault}${display ?? ''}]]`;
        return `[[${inVault}|${display ? display.slice(1) : target}]]`;
      }
      // Known type wins over section; otherwise the section dictates the folder
      // (within "Related Concepts" every link is a concept, etc.). This also
      // self-heals stale links carried through a merge from the existing body.
      const s = slugify(target, false);
      const correct = (!ambiguous.has(s) && folderBySlug.get(s)) || current;
      // A prefixed link keeps its shape; a bare link gains a display so the
      // rendered text stays the name rather than the path we just added.
      const label = display ? display.slice(1) : (folder ? undefined : target);
      return `[[${correct}/${target}${label === undefined ? '' : `|${label}`}]]`;
    };
    return line
      .replace(linkRe, (full, folder: string, target: string, display?: string) => {
        const out = rewrite(target, folder, display);
        return out === `[[${folder}/${target}${display ?? ''}]]` ? full : out;
      })
      .replace(bareLinkRe, (_full, target: string, display?: string) => rewrite(target, undefined, display));
  }).join('\n');
}
