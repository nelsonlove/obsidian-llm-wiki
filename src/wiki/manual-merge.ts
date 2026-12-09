// Manual merge: fold one wiki page into another with no LLM call.
//
// The command "Merge this page into…" takes the active page as the source and
// a picked page as the target. The source's body goes into the target under
// `## <source title>`, its relation sections join the target's, its frontmatter
// is unioned, every link to it in the vault is rewritten to point at the new
// section, and then it goes to the trash.
//
// The work is split in two, plan and apply, for the same reason
// `planDisplayNameRestores` is: the preview must list every file that will
// change before anything is written, and resolution needs the source to still
// exist. `planManualMerge` reads and computes; `applyManualMerge` writes.
//
// Links inside the two pages being joined are rewritten in memory, from the
// offsets the metadata cache holds BEFORE the target is written. The
// vault-wide pass skips both pages: the target's cache lags its own write,
// so a pass over it would find every offset stale and keep the source.
//
// The lint "merge duplicates" path (`lint/merge-duplicates.ts`) is unchanged.
// This shares its self-pair guard, its frontmatter helpers and its rule that a
// stale link edit keeps the source (#825).

import {
  parseFrontmatter,
  serializeFrontmatter,
  CANONICAL_FRONTMATTER_KEYS,
  type FrontmatterData,
} from '../core/frontmatter';
import {
  planHeadingRetarget,
  applyRetargetEdits,
  referencesInFileTo,
  referencesInFile,
  applyEditsToText,
  rebuildReference,
  tableVariant,
  countFrontmatterLinksTo,
  countTextLinksTo,
  chooseLinkpath,
  type ReferenceEdit,
  type RebuildSpec,
  type HeadingRetargetOptions,
  type FileEdit,
  type InFileReference,
  type RetargetDeps,
  type RetargetFile,
  type RetargetVault,
} from '../core/link-retarget';
import { canonicalPagePath } from './lint/merge-duplicates';
import { MergeError, type MergeFailureCode } from './merge-errors';

/** What the merge reads and writes through. No LLM client is part of it. */
export interface ManualMergeDeps extends RetargetDeps {
  /** `getFiles` lists every file, canvases included; without it no canvas is checked. */
  vault: RetargetVault & { getFiles?(): RetargetFile[] };
  /**
   * False when the metadata cache has not yet read the file as it is now, so
   * its links may be missing from the cache. Without it the cache is trusted.
   */
  isIndexed?(file: RetargetFile): boolean;
  /** Reads any file by path, a canvas included. */
  tryReadFile(path: string): Promise<string | null>;
  /**
   * Write `content` only if the file still holds `expected`, checked inside
   * the write itself; otherwise reject and change nothing. The merge's write
   * is not stopped by an ingest's cancel.
   */
  createOrUpdateFile(path: string, content: string, expected: string): Promise<void>;
  deleteFile(path: string): Promise<void>;
  /**
   * Called with each other note whose links the merge rewrites, before any of
   * them is written. The host registers it as its own write, so a file
   * watcher does not queue it for a re-ingest.
   */
  beforeWrite?(path: string): void;
  /**
   * The key Obsidian compares two headings by when it resolves a `#heading`
   * link (the host passes its `stripHeading`, lowercased). Without it,
   * headings are compared trimmed and lowercased.
   */
  headingKey?(heading: string): string;
}

/** The localized headings of the plugin's own relation sections. */
export interface ManualMergeLabels {
  relatedEntities: string;
  relatedConcepts: string;
  mentionsInSource: string;
}

export interface ManualMergeInput {
  sourcePath: string;
  targetPath: string;
  labels: ManualMergeLabels;
  /** `updated:` value, `YYYY-MM-DD`. */
  today: string;
  /**
   * The write gate `createOrUpdateFile` runs on the target, run here as well
   * so the preview shows the text that will be written. Must be pure.
   */
  finalize?: (content: string) => string;
  /**
   * The wiki folder. A note outside it may be an ingested source note, whose
   * drift check reads link-reduced text (#677), so its rewritten wikilinks
   * keep that text. Unset: every note is treated as inside.
   */
  wikiFolder?: string;
}

/** A source frontmatter value the target's value replaced. */
export interface DroppedFrontmatterValue {
  key: string;
  sourceValue: string;
}

export interface ManualMergePlan {
  sourcePath: string;
  targetPath: string;
  sourceTitle: string;
  /** The heading the source's body goes under. */
  sectionName: string;
  /** True when the section was renamed `<title> (merged)` to avoid a heading clash. */
  collision: boolean;
  /** The target's full new content. */
  mergedContent: string;
  droppedFrontmatter: DroppedFrontmatterValue[];
  /** The target first, then every other file whose links change. The source is trashed, not listed. */
  filesToChange: string[];
  /** Number of link rewrites planned in other files. */
  linkCount: number;
  /** Link edits planned for other files. */
  linkEdits: FileEdit[];
  /**
   * Links in the two pages that cannot be rewritten: in-memory edits that
   * missed, a link to the source left in the merged text. Links in other
   * notes are not here: apply counts those again, from a fresh plan.
   */
  internalStale: number;
  /**
   * Every link the merge cannot rewrite: `internalStale` plus links in other
   * notes whose written form cannot be parsed, links to the
   * source in other notes' properties, in canvases, and in notes the cache
   * has not indexed as they are now. Above 0, the merge is refused before
   * any write, because the source would have to be kept.
   */
  blockedLinks: number;
  /** The files that hold those links, where known. */
  blockedFiles: string[];
  /** Block ids (lower case) that both pages have. Each one counts in `blockedLinks`. */
  duplicateBlockIds: string[];
  /** The options the link edits were planned with; apply plans again with them. */
  retarget: HeadingRetargetOptions;
  /** The contents the plan was built from; apply refuses when either changed. */
  sourceOriginal: string;
  targetOriginal: string;
}

/** `not-merged`: refused before any write, because a link to the source could not be rewritten. */
export type ManualMergeStatus = 'merged' | 'source-kept' | 'source-not-deleted' | 'not-merged';

export interface ManualMergeResult {
  status: ManualMergeStatus;
  filesChanged: number;
  linksRewritten: number;
  /** Links still pointing at the source: stale edits, plus links that appeared after the preview. */
  stale: number;
  /** A step after the target write threw; the merge stopped there and says why (for the console). */
  error?: string;
  /** The reason as a code, when it is a known one, so the caller can say it in the user's language. */
  errorCode?: MergeFailureCode;
  /** For `not-merged`: the files that hold the links that blocked it, where known. */
  blockedFiles?: string[];
  /**
   * For `not-merged`: `blocked` when a link cannot be rewritten (in a
   * property, a canvas, a file not indexed yet); `changed` when the only
   * cause is links that changed since the preview, so a new preview is enough.
   */
  reason?: 'blocked' | 'changed';
}

type RelationKind = 'relatedEntities' | 'relatedConcepts' | 'mentionsInSource';
const RELATION_KINDS: RelationKind[] = ['relatedEntities', 'relatedConcepts', 'mentionsInSource'];

/** A top-level `key:`: double-quoted, single-quoted, or plain (no `:` or `#` in it). */
const TOP_KEY_RE = /^(?:"([^"]*)"|'([^']*)'|([^\s"'#:][^:#]*?))[ \t]*:(?=\s|$)/;

/** Keys that name a page itself, not its content: the source's are never copied to the target. */
const IDENTITY_KEYS = new Set(['title', 'uid', 'id', 'permalink', 'slug']);

const norm = (s: string): string => s.trim().toLowerCase();
const titleOf = (path: string): string => (path.split('/').pop() ?? path).replace(/\.md$/i, '');

// ── Plan ────────────────────────────────────────────────────────────

export async function planManualMerge(
  deps: ManualMergeDeps,
  input: ManualMergeInput
): Promise<ManualMergePlan> {
  const { sourcePath, targetPath, labels, today } = input;
  if (canonicalPagePath(sourcePath) === canonicalPagePath(targetPath)) {
    throw new MergeError('same-page', `Cannot merge: source and target are the same page (${targetPath})`);
  }
  const sourceOriginal = await deps.tryReadFile(sourcePath);
  const targetOriginal = await deps.tryReadFile(targetPath);
  if (sourceOriginal === null || targetOriginal === null) {
    throw new MergeError('not-found', `Cannot merge: source or target page not found (source=${sourcePath}, target=${targetPath})`);
  }

  const sourceTitle = titleOf(sourcePath);
  const key = deps.headingKey ? (s: string): string => deps.headingKey?.(s) ?? norm(s) : norm;
  const relationLabels = new Map<string, RelationKind>(
    RELATION_KINDS.map(k => [key(labels[k]), k])
  );

  // Headings decide the section name, and the section name decides every
  // rewritten link, so they are read first, from the metadata cache (see
  // `cachedHeadings`).
  const targetHeads = cachedHeadings(deps, targetPath, targetOriginal);
  const sourceHeads = cachedHeadings(deps, sourcePath, sourceOriginal);
  const { collision, sectionName, mapSubpath } = planSection(
    sourceTitle, sourceHeads, titleH1Index(sourceOriginal, sourceHeads), targetHeads, relationLabels, key);

  // Links inside the two pages, rewritten in memory from the current cache:
  // the target's links to the source, and the source's links to itself,
  // same-page ones included.
  const internalSpec = (r: InFileReference): RebuildSpec => ({
    linkpath: '',
    anchor: r.subpath ? mapSubpath(r.subpath) : `#${sectionName}`,
    fallbackDisplay: !r.subpath && sectionName !== sourceTitle ? sourceTitle : undefined,
    dropEmbed: true,
    inTable: r.inTable,
  });
  // A page with no cache entry yet cannot be checked for links to the source.
  // Count it as stale: the merge is refused, and no link goes dead unseen.
  const rewriteInternal = (
    text: string,
    inPath: string,
    extra: { edits: ReferenceEdit[]; stale: number } = { edits: [], stale: 0 }
  ): { text: string; stale: number; produced: string[]; producedForPage: string[] } => {
    const refs = referencesInFileTo(deps, inPath, sourcePath);
    if (refs === null) return { text: toLf(text), stale: 1, produced: [], producedForPage: [] };
    let unparsed = extra.stale;
    const edits = [...extra.edits];
    // The same-page links this rewrite writes for links to the source, and
    // the ones of those made from a link to the page itself (no `#subpath`).
    const produced: string[] = [];
    const producedForPage: string[] = [];
    for (const r of refs) {
      const spec = internalSpec(r);
      const replacement = rebuildReference(r.ref, spec);
      if (replacement === null) unparsed++;
      else {
        produced.push(replacement);
        if (!r.subpath) producedForPage.push(replacement);
        if (replacement !== r.ref.original) edits.push(r.editTo(replacement, tableVariant(r.ref, spec, replacement)));
      }
    }
    const result = applyEditsToText(text, edits);
    // The headings are found by line, so a link edit must not move a line.
    const moved = lineCount(result.text) !== lineCount(text) ? 1 : 0;
    return { text: toLf(result.text), stale: result.stale + unparsed + moved, produced, producedForPage };
  };
  const targetEdited = rewriteInternal(targetOriginal, targetPath);
  const sourceEdited = rewriteInternal(sourceOriginal, sourcePath,
    sourceBodyLinks(deps, sourcePath, targetPath, relationSectionTest(sourceOriginal, sourceHeads, relationLabels, key)));

  // Body.
  const target = splitFrontmatter(targetEdited.text);
  const source = splitFrontmatter(sourceEdited.text);
  const prepared = prepareSourceBody(source.body, byBodyLine(sourceEdited.text, source.body, sourceHeads), relationLabels, key);
  const isSelf = (linkpath: string, from: string): boolean => {
    if (!linkpath) return true;
    const dest = deps.metadataCache.getFirstLinkpathDest(linkpath, from)?.path;
    if (dest) return dest === sourcePath || dest === targetPath;
    const base = norm(titleOf(linkpath));
    return base === norm(sourceTitle) || base === norm(titleOf(targetPath));
  };
  // A same-page link in a page's own list is a relation of that page
  // (`[[#Background]]`), unless the rewrite above made it from a link to the
  // source: in the target any such link, in the source one to the page itself.
  // A source link to the target is left as written, and `isSelf` drops it.
  const madeBySelfLink = (item: string, from: string): boolean =>
    (from === targetPath ? targetEdited.produced : sourceEdited.producedForPage).some(r => item.includes(r));
  const keyOf = (item: string, kind: RelationKind, from: string): string | null => {
    const link = /^\s*[-*+]\s+!?\[\[([^\]|#]*)/.exec(item);
    if (kind === 'mentionsInSource' || !link) return `text:${item.trim()}`;
    if (!link[1].trim() && !madeBySelfLink(item, from)) return `text:${item.trim()}`;
    if (isSelf(link[1].trim(), from)) return null;
    const dest = deps.metadataCache.getFirstLinkpathDest(link[1].trim(), from)?.path;
    return `link:${dest ?? norm(titleOf(link[1]))}`;
  };
  const body = mergeBodies(target.body, prepared, {
    sectionName,
    headingAt: byBodyLine(targetEdited.text, target.body, targetHeads),
    key,
    relationLabels,
    labels,
    keyOfTarget: (item, kind) => keyOf(item, kind, targetPath),
    keyOfSource: (item, kind) => keyOf(item, kind, sourcePath),
  });

  const fm = unionFrontmatter(targetEdited.text, sourceEdited.text, sourceTitle, titleOf(targetPath), today);

  const assembled = `${fm.block}\n\n${body}`;
  const mergedContent = input.finalize ? input.finalize(assembled) : assembled;
  // The in-memory rewrite finds links through the cache. The merged text
  // itself is the guarantee: a link to the source still in it (one the cache
  // did not know, one an edit missed) would go dead with the trash.
  const inMerged = countTextLinksTo(deps.metadataCache, mergedContent, targetPath, sourcePath);

  const wiki = input.wikiFolder;
  const keepReducedText = wiki === undefined ? undefined : (p: string): boolean => !p.startsWith(`${wiki}/`);
  const retarget: HeadingRetargetOptions = { section: sectionName, sourceTitle, skipPaths: new Set([targetPath]), mapSubpath, keepReducedText };
  const other = planOtherFiles(deps, sourcePath, targetPath, retarget);
  const { linkEdits, otherFiles, propertyLinks, blockedFiles } = other;
  // `propertyLinks` already counts the target's own property links to the source.
  const leftInMerged = Math.max(0, inMerged - (propertyLinks.byFile.get(targetPath) ?? 0));
  // A missed edit stays in the merged text, so it is counted once.
  const internalStale = Math.max(targetEdited.stale + sourceEdited.stale, leftInMerged);
  if (targetEdited.stale > 0 || leftInMerged > 0) blockedFiles.add(targetPath);
  if (sourceEdited.stale > 0) blockedFiles.add(sourcePath);
  const outside = await linksOutsideTheCache(deps, sourcePath, targetPath);
  for (const f of outside.files) blockedFiles.add(f);
  // Two blocks with one id in the merged page: a `#^id` link could reach
  // either, so the merge is refused until one is renamed.
  const targetBlocks = blockIdsOf(deps, targetPath);
  const duplicateBlockIds = [...blockIdsOf(deps, sourcePath)].filter(id => targetBlocks.has(id)).sort();

  return {
    sourcePath,
    targetPath,
    sourceTitle,
    sectionName,
    collision,
    mergedContent,
    droppedFrontmatter: fm.dropped,
    filesToChange: [targetPath, ...otherFiles],
    linkCount: linkEdits.length,
    linkEdits,
    internalStale,
    blockedLinks: internalStale + other.unhandled + propertyLinks.count + outside.count + duplicateBlockIds.length,
    duplicateBlockIds,
    blockedFiles: [...blockedFiles].sort(),
    retarget,
    sourceOriginal,
    targetOriginal,
  };
}

/** The name of the new section, and the map from the source's anchors to the merged page's. */
function planSection(
  sourceTitle: string,
  sourceHeads: readonly HeadingLine[],
  /** The index in `sourceHeads` of the title H1 the merge drops, or -1. */
  titleH1: number,
  targetHeads: readonly HeadingLine[],
  relationLabels: ReadonlyMap<string, RelationKind>,
  key: (heading: string) => string
): { collision: boolean; sectionName: string; mapSubpath: (subpath: string) => string } {
  const sourceH1 = titleH1 >= 0 ? sourceHeads[titleH1].text : null;
  const movedHeadings = sourceHeads.filter((h, i) =>
    i !== titleH1 && !(h.alone && h.level === 2 && relationLabels.has(key(h.text))));
  const nestedSourceHeadings = movedHeadings.map(h => h.text);

  // Only the section name itself must be unique: a nested heading that the
  // target also has is reached through a nested anchor (`#Section#Notes`).
  // A heading that moves in from the source counts too: `#Section` must not
  // reach it instead of the section.
  const targetKeys = new Set(targetHeads.map(h => key(h.text)));
  const taken = new Set([...targetKeys, ...nestedSourceHeadings.map(key)]);
  const collision = taken.has(key(sourceTitle));
  const sectionName = collision ? uniqueMergedName(sourceTitle, taken, key) : sourceTitle;

  const mapSubpath = subpathMapper({
    sourceH1, nestedSourceHeadings, relationLabels, targetKeys, sectionName, flatten: headingsCollapse(movedHeadings), key,
  });
  return { collision, sectionName, mapSubpath };
}

/** Map a `#subpath` of the source to the anchor it has in the merged page. */
function subpathMapper(o: {
  sourceH1: string | null;
  nestedSourceHeadings: readonly string[];
  relationLabels: ReadonlyMap<string, RelationKind>;
  targetKeys: ReadonlySet<string>;
  sectionName: string;
  /** Two source heading levels land on one level in the merged page. */
  flatten: boolean;
  /** The key two headings are compared by. */
  key: (heading: string) => string;
}): (subpath: string) => string {
  const { key } = o;
  return subpath => {
    if (subpath.startsWith('#^')) return subpath;
    const parts = subpath.slice(1).split('#');
    const first = parts[0];
    // Relation sections are merged into the target's own top-level sections.
    if (o.relationLabels.has(key(first))) return subpath;
    // A nested anchor through headings that now share a level no longer
    // resolves; the last heading, under the new section, does.
    if (o.flatten && parts.length > 1) return `#${o.sectionName}#${parts[parts.length - 1]}`;
    if (o.sourceH1 !== null && key(first) === key(o.sourceH1) && !o.nestedSourceHeadings.some(h => key(h) === key(first))) {
      // The source's H1 is dropped; its anchor is now the new section.
      return `#${o.sectionName}${subpath.slice(1 + first.length)}`;
    }
    return o.targetKeys.has(key(first)) ? `#${o.sectionName}${subpath}` : subpath;
  };
}

/**
 * The index in `heads` of the page's title: an H1 standing alone on the
 * first non-blank line of the body, as `prepareSourceBody` drops it. -1 when
 * the body starts with anything else.
 */
function titleH1Index(content: string, heads: readonly HeadingLine[]): number {
  const text = toLf(content);
  const body = splitFrontmatter(text).body;
  const skipped = lineCount(text.slice(0, text.length - body.length)) - 1;
  const first = body.split('\n').findIndex(l => l.trim() !== '');
  if (first < 0) return -1;
  return heads.findIndex(h => h.alone && h.level === 1 && h.line === first + skipped);
}

/** A page's block ids, in lower case (Obsidian matches `#^id` without case). */
function blockIdsOf(deps: ManualMergeDeps, path: string): Set<string> {
  const file = deps.vault.getMarkdownFiles().find(f => f.path === path);
  const blocks = file ? deps.metadataCache.getFileCache(file)?.blocks : undefined;
  return new Set(Object.keys(blocks ?? {}).map(id => id.toLowerCase()));
}

/** The level a source heading gets under the new section: one deeper, at least H3, at most H6. */
const mergedLevel = (level: number): number => Math.min(6, Math.max(3, level + 1));

/**
 * True when two different levels among the source's moved headings get the
 * same merged level (a second H1 and an H2 both become H3; an H5 and an H6
 * both become H6), so a nested anchor through them stops resolving.
 */
function headingsCollapse(headings: readonly HeadingLine[]): boolean {
  const byMerged = new Map<number, Set<number>>();
  for (const h of headings) {
    const set = byMerged.get(mergedLevel(h.level)) ?? new Set<number>();
    set.add(h.level);
    byMerged.set(mergedLevel(h.level), set);
  }
  return [...byMerged.values()].some(levels => levels.size > 1);
}

/** The edits to other notes, and what blocks the merge there. */
function planOtherFiles(
  deps: ManualMergeDeps,
  sourcePath: string,
  targetPath: string,
  retarget: HeadingRetargetOptions
): {
  linkEdits: FileEdit[];
  otherFiles: string[];
  unhandled: number;
  propertyLinks: { count: number; files: string[]; byFile: Map<string, number> };
  blockedFiles: Set<string>;
} {
  const body = planHeadingRetarget(deps, sourcePath, targetPath, retarget);
  const propertyLinks = countFrontmatterLinksTo(deps, sourcePath);
  return {
    linkEdits: body.edits,
    otherFiles: [...new Set(body.edits.map(e => e.file.path))].sort(),
    unhandled: body.unhandled,
    propertyLinks,
    blockedFiles: new Set([...body.unhandledFiles, ...propertyLinks.files]),
  };
}

/**
 * Links to the source that the cache-based passes cannot see or rewrite:
 *
 * - in a canvas: a file node for the source, or a link in a text node. A
 *   canvas is not rewritten; its links are counted and block the merge.
 * - in a note the cache has not indexed as it is now, or has no entry for
 *   yet: its text is read, and a link to the source in it blocks the merge
 *   until Obsidian catches up. The source and the target themselves must be
 *   indexed.
 */
async function linksOutsideTheCache(
  deps: ManualMergeDeps,
  sourcePath: string,
  targetPath: string
): Promise<{ count: number; files: string[] }> {
  let count = 0;
  const files = new Set<string>();
  const add = (path: string, n: number): void => {
    if (n > 0) { count += n; files.add(path); }
  };
  for (const file of deps.vault.getFiles?.() ?? []) {
    if (!/\.canvas$/i.test(file.path)) continue;
    const text = await deps.tryReadFile(file.path);
    if (text !== null) add(file.path, canvasLinksTo(deps, text, file.path, sourcePath));
  }
  for (const file of deps.vault.getMarkdownFiles()) {
    // No cache object is "not parsed yet" too: Obsidian records a changed
    // file first and parses it after, and the link passes read such a file
    // as one with no links.
    const indexed = deps.isIndexed?.(file) ?? true;
    if (indexed && deps.metadataCache.getFileCache(file) !== null) continue;
    if (file.path === sourcePath || file.path === targetPath) {
      // With no cache object, the in-memory pass already counts the page.
      if (!indexed) add(file.path, 1);
      continue;
    }
    const text = await deps.tryReadFile(file.path);
    if (text !== null) add(file.path, countTextLinksTo(deps.metadataCache, text, file.path, sourcePath));
  }
  return { count, files: [...files].sort() };
}

/** File nodes for `sourcePath`, and links to it in text nodes, in one canvas's JSON. */
function canvasLinksTo(deps: ManualMergeDeps, json: string, canvasPath: string, sourcePath: string): number {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return 0; // Not a canvas Obsidian can open either.
  }
  const nodes = (data as { nodes?: unknown } | null)?.nodes;
  if (!Array.isArray(nodes)) return 0;
  let count = 0;
  for (const node of nodes as Array<{ type?: unknown; file?: unknown; text?: unknown }>) {
    if (node?.type === 'file' && node.file === sourcePath) count++;
    else if (node?.type === 'text' && typeof node.text === 'string') {
      count += countTextLinksTo(deps.metadataCache, node.text, canvasPath, sourcePath);
    }
  }
  return count;
}

const folderOf = (path: string): string => path.slice(0, path.lastIndexOf('/') + 1);

/** The edits to the source's own body, before the same-page rewrite: relocated links and links to the target. */
function sourceBodyLinks(
  deps: ManualMergeDeps,
  sourcePath: string,
  targetPath: string,
  inRelationSection: (offset: number) => boolean
): { edits: ReferenceEdit[]; stale: number } {
  const relocated = relocatedLinks(deps, sourcePath, targetPath);
  const toTarget = linksToTarget(deps, sourcePath, targetPath, inRelationSection);
  return { edits: [...relocated.edits, ...toTarget.edits], stale: relocated.stale + toTarget.stale };
}

/**
 * A test for "this offset of `text` lies in one of the plugin's relation
 * sections" (a level-2 heading with a relation label, up to the next
 * heading). Their items are merged by link, so they are left alone.
 * `headings` holds the page's headings by line of `text`.
 */
function relationSectionTest(
  text: string,
  headings: readonly HeadingLine[],
  relationLabels: ReadonlyMap<string, RelationKind>,
  key: (heading: string) => string
): (offset: number) => boolean {
  const lineStarts: number[] = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lineStarts.push(i + 1);
  const startOf = (line: number): number => lineStarts[line] ?? text.length;
  const ranges: Array<[number, number]> = [];
  const alone = headings.filter(h => h.alone);
  alone.forEach((h, i) => {
    if (h.level !== 2 || !relationLabels.has(key(h.text))) return;
    const next = alone[i + 1];
    ranges.push([startOf(h.line), next ? startOf(next.line) : text.length]);
  });
  return at => ranges.some(([start, end]) => at >= start && at < end);
}

/**
 * Links in the source's body to the target. Once the body is in the target
 * they point at the page they stand in: one with a `#subpath` becomes a
 * same-page link (an embed of the page into itself becomes a link), and one
 * with no subpath gives way to its text, since a link to the page itself
 * goes nowhere.
 */
function linksToTarget(
  deps: ManualMergeDeps,
  sourcePath: string,
  targetPath: string,
  inRelationSection: (offset: number) => boolean
): { edits: ReferenceEdit[]; stale: number } {
  const edits: ReferenceEdit[] = [];
  let stale = 0;
  for (const r of referencesInFileTo(deps, sourcePath, targetPath) ?? []) {
    // A relation item that names the target is dropped as a self item later.
    if (!r.linkpath || inRelationSection(r.ref.position.start.offset)) continue;
    if (!r.subpath) {
      edits.push(r.editTo(displayText(r.ref.original, r.linkpath)));
      continue;
    }
    const spec: RebuildSpec = { linkpath: '', anchor: r.subpath, dropEmbed: true, inTable: r.inTable };
    const replacement = rebuildReference(r.ref, spec);
    if (replacement === null) stale++;
    else edits.push(r.editTo(replacement, tableVariant(r.ref, spec, replacement)));
  }
  return { edits, stale };
}

/** What a link shows: its alias or link text, else the title of its destination. */
function displayText(original: string, linkpath: string): string {
  const wiki = /^!?\[\[[^\]|]*?(?:\\?\|([^\]]*))?\]\]$/.exec(original);
  const md = /^!?\[([^\]]*)\]\(/.exec(original);
  const shown = wiki ? wiki[1] : md ? md[1] : undefined;
  return shown && shown.trim() ? shown : titleOf(linkpath);
}

/**
 * Links in the source's body that resolve differently once the body is in the
 * target's folder (`./a.png`, `../concepts/Foo.md`, a bare title two folders
 * hold). Each is written again with a linkpath that resolves from the target
 * to the same file. Links to either page are left to the same-page rewrite.
 */
function relocatedLinks(
  deps: ManualMergeDeps,
  sourcePath: string,
  targetPath: string
): { edits: ReferenceEdit[]; stale: number } {
  if (folderOf(sourcePath) === folderOf(targetPath)) return { edits: [], stale: 0 };
  const refs = referencesInFile(deps, sourcePath);
  if (refs === null) return { edits: [], stale: 0 }; // counted by the same-page pass
  const edits: ReferenceEdit[] = [];
  let stale = 0;
  for (const r of refs) {
    if (!r.linkpath) continue;
    const dest = deps.metadataCache.getFirstLinkpathDest(r.linkpath, sourcePath);
    if (!dest || dest.path === sourcePath || dest.path === targetPath) continue;
    if (deps.metadataCache.getFirstLinkpathDest(r.linkpath, targetPath)?.path === dest.path) continue;
    const spec: RebuildSpec = {
      linkpath: chooseLinkpath(deps.metadataCache, targetPath, r.linkpath, dest.path),
      anchor: r.subpath,
      inTable: r.inTable,
    };
    const replacement = rebuildReference(r.ref, spec);
    if (replacement === null) stale++;
    else if (replacement !== r.ref.original) edits.push(r.editTo(replacement, tableVariant(r.ref, spec, replacement)));
  }
  return { edits, stale };
}

const toLf = (text: string): string => text.replace(/\r\n/g, '\n');

const linkKey = (e: FileEdit): string => `${e.file.path}\u0000${e.edit.original}\u0000${e.edit.replacement}`;

/**
 * Pair fresh edits with planned ones by key, as multisets. `matched` holds the
 * fresh twins. `unpaired` counts the links that changed: in each file, the
 * larger of its planned edits with no twin and its fresh edits with no
 * planned one, so a link that was only changed counts once. `unpairedFiles`
 * names those files.
 */
function pairEdits<E extends { file: { path: string } }>(
  planned: readonly E[],
  fresh: readonly E[],
  key: (e: E) => string
): { matched: E[]; unpaired: number; unpairedFiles: string[] } {
  const left = new Map<string, E[]>();
  for (const e of planned) left.set(key(e), [...(left.get(key(e)) ?? []), e]);
  const matched: E[] = [];
  const freshOnly = new Map<string, number>();
  const plannedOnly = new Map<string, number>();
  const bump = (m: Map<string, number>, path: string): void => { m.set(path, (m.get(path) ?? 0) + 1); };
  for (const e of fresh) {
    const twins = left.get(key(e));
    if (twins && twins.length > 0) { twins.pop(); matched.push(e); }
    else bump(freshOnly, e.file.path);
  }
  for (const twins of left.values()) {
    for (const e of twins) bump(plannedOnly, e.file.path);
  }
  const files = [...new Set([...freshOnly.keys(), ...plannedOnly.keys()])].sort();
  const unpaired = files.reduce((n, f) => n + Math.max(freshOnly.get(f) ?? 0, plannedOnly.get(f) ?? 0), 0);
  return { matched, unpaired, unpairedFiles: files };
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// ── Apply ───────────────────────────────────────────────────────────

export async function applyManualMerge(
  deps: ManualMergeDeps,
  plan: ManualMergePlan
): Promise<ManualMergeResult> {
  const sourceNow = await deps.tryReadFile(plan.sourcePath);
  const targetNow = await deps.tryReadFile(plan.targetPath);
  if (sourceNow !== plan.sourceOriginal || targetNow !== plan.targetOriginal) {
    throw new MergeError('changed',
      `Cannot merge: ${plan.sourcePath} or ${plan.targetPath} changed after the preview. Run the merge again.`
    );
  }

  // Plan the vault links again and pair each fresh edit with a previewed one,
  // by file and text, not offset. A paired edit is applied with its fresh
  // offsets, so a link that only moved since the preview is still rewritten.
  // A link that appeared since, or a previewed one with no fresh twin
  // (removed or changed), blocks the merge: the preview did not show it.
  const blockedFiles = new Set(plan.blockedFiles);
  const changedFiles = new Set<string>();
  const fresh = planHeadingRetarget(deps, plan.sourcePath, plan.targetPath, plan.retarget);
  const links = pairEdits(plan.linkEdits, fresh.edits, linkKey);
  for (const f of fresh.unhandledFiles) blockedFiles.add(f);
  for (const f of links.unpairedFiles) changedFiles.add(f);
  const propertyLinks = countFrontmatterLinksTo(deps, plan.sourcePath);
  for (const f of propertyLinks.files) blockedFiles.add(f);
  const outside = await linksOutsideTheCache(deps, plan.sourcePath, plan.targetPath);
  for (const f of outside.files) blockedFiles.add(f);

  // #825: a link that cannot be rewritten would go dead with the source, so
  // the source would be kept. Known now, before any write: refuse, rather
  // than write the target and leave the text on both pages. A link that only
  // changed since the preview needs a new preview, not a fix: its own reason.
  // Both pages are unchanged since the preview (checked above), so their block ids are too.
  const blocked = plan.internalStale + propertyLinks.count + outside.count + fresh.unhandled + plan.duplicateBlockIds.length;
  const changed = links.unpaired;
  if (blocked + changed > 0) {
    const reason = blocked > 0 ? 'blocked' : 'changed';
    const files = reason === 'blocked' ? new Set([...blockedFiles, ...changedFiles]) : changedFiles;
    return {
      status: 'not-merged', reason, filesChanged: 0, linksRewritten: 0, stale: blocked + changed,
      blockedFiles: [...files].sort(),
    };
  }

  // Nothing is written before this line, so a throw here is a plain failure.
  // The write itself checks that the target still holds the previewed text,
  // so an edit made since the check above is refused, not overwritten.
  await deps.createOrUpdateFile(plan.targetPath, plan.mergedContent, plan.targetOriginal);

  // The other notes about to change are the merge's own writes: tell the host
  // first, so a watcher does not take them for edits to ingest. Only now, so
  // a refused target write leaves no note marked as about to change.
  for (const path of new Set(links.matched.map(e => e.file.path))) deps.beforeWrite?.(path);

  // From here on the target is written. A throw must not read as "nothing
  // happened": it becomes a result with the counts so far, so the caller
  // still logs and re-indexes. The edits never reached count as stale.
  const body = await applyRetargetEdits(deps, links.matched);
  const stale = body.stale + (body.notReached ?? 0);
  const base = { filesChanged: body.filesChanged, linksRewritten: body.linksRewritten, stale };
  if (body.error !== undefined) return { status: 'source-kept', ...base, error: body.error };

  // #825: an edit that went stale between the re-plan and the write.
  if (stale > 0) return { status: 'source-kept', ...base };

  // An edit to the source since the preview is not in the target: keep the page.
  if ((await deps.tryReadFile(plan.sourcePath)) !== plan.sourceOriginal) {
    return { status: 'source-not-deleted', ...base, error: `${plan.sourcePath} changed after the preview`, errorCode: 'changed' };
  }
  try {
    await deps.deleteFile(plan.sourcePath);
  } catch (err) {
    return { status: 'source-not-deleted', ...base, error: errorText(err) };
  }
  // The delete resolves the path exactly; a read normalises it. Read back, as
  // `mergeDuplicatePages` does, so the result never claims a trash that missed.
  if ((await deps.tryReadFile(plan.sourcePath)) !== null) {
    return {
      status: 'source-not-deleted', ...base,
      error: `${plan.sourcePath} is still there after the move to the trash`, errorCode: 'still-there',
    };
  }
  return { status: 'merged', ...base };
}

// ── Helpers (pure) ──────────────────────────────────────────────────

/** The frontmatter block and the body. An empty block (`---` then `---`) and fences with spaces after them count. */
function splitFrontmatter(content: string): { block: string | null; body: string } {
  const m = /^---[ \t]*\n(?:[\s\S]*?\n)?---[ \t]*(?:\n|$)/.exec(content);
  if (!m) return { block: null, body: content };
  return { block: m[0].replace(/\n$/, ''), body: content.slice(m[0].length) };
}

/**
 * A heading as the metadata cache reports it. `line` to `endLine` are lines
 * of the whole file. `alone` is false for a heading inside a quote, a callout
 * or a list item: a link can still address it, but it is part of that block,
 * so it neither starts nor ends a section of the page.
 */
interface HeadingLine { level: number; text: string; line: number; endLine: number; alone: boolean }

const lineCount = (text: string): number => text.split('\n').length;

/**
 * The headings of a page as Obsidian parsed them, in document order, with
 * `content` the page's text. The cache holds the parse Obsidian resolves a
 * `#heading` link with, so the collision test and the anchors agree with it
 * for every heading form (a closing `#` run, a setext heading, a fence inside
 * a fence); the text is not scanned for headings. Both pages must be indexed
 * as they are now, which `linksOutsideTheCache` checks. Empty when the page
 * has no cache entry: the link pass counts that page as stale, so the merge
 * is refused anyway.
 */
function cachedHeadings(deps: ManualMergeDeps, path: string, content: string): HeadingLine[] {
  const file = deps.vault.getMarkdownFiles().find(f => f.path === path);
  const cache = file ? deps.metadataCache.getFileCache(file) : null;
  const lines = toLf(content).split('\n');
  return (cache?.headings ?? [])
    .map(h => ({ level: h.level, text: h.heading, line: h.position.start.line, endLine: h.position.end.line }))
    .filter(h => h.line < lines.length)
    .map(h => ({ ...h, alone: standsAlone(lines, h.line, h.endLine) }))
    .sort((a, b) => a.line - b.line);
}

/**
 * The headings of a page keyed by line of `body`, where `body` is `content`
 * without its frontmatter. The link edits keep every line where it was, so
 * the cache's lines still hold in the edited text.
 */
function byBodyLine(content: string, body: string, headings: readonly HeadingLine[]): Map<number, HeadingLine> {
  const skipped = lineCount(content.slice(0, content.length - body.length)) - 1;
  const lines = body.split('\n');
  const out = new Map<number, HeadingLine>();
  for (const h of headings) {
    const at = h.line - skipped;
    // A blank line is no heading: the cache was not of this text.
    if (at >= 0 && at < lines.length && lines[at].trim() !== '') out.set(at, { ...h, line: at, endLine: h.endLine - skipped });
  }
  return out;
}

/** The markers of a quote, a callout or a list item at the start of a line. */
const CONTAINER_RE = /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d+[.)](?=[ \t])))+[ \t]*/;

/**
 * True for a heading that stands on its own line(s), `at` to `endLine`: an
 * ATX heading at the start of its line, or a setext heading (text over
 * `===` or `---`) outside a quote, a callout and a list item.
 */
function standsAlone(lines: readonly string[], at: number, endLine: number): boolean {
  if (/^ {0,3}#{1,6}(?=[ \t\r]|$)/.test(lines[at])) return true;
  return endLine > at && !lines.slice(at, endLine + 1).some(l => CONTAINER_RE.test(l));
}

/**
 * Write the heading on line `at` again at `level`. An ATX heading keeps
 * everything around its `#` run as written, the markers of a quote or list
 * item before it included. A setext heading that stands alone (lines `at`
 * to `h.endLine`) becomes an ATX one. Null when the line holds neither: it
 * is then kept as written.
 */
function atLevel(lines: readonly string[], at: number, h: HeadingLine, level: number): string | null {
  const hashes = '#'.repeat(level);
  const line = lines[at];
  const atx = /^ {0,3}#{1,6}(?=[ \t]|$)/.exec(line);
  if (atx) return `${hashes}${line.slice(atx[0].length)}`;
  const container = CONTAINER_RE.exec(line);
  const nested = container ? /^#{1,6}(?=[ \t]|$)/.exec(line.slice(container[0].length)) : null;
  if (container && nested) return `${container[0]}${hashes}${line.slice(container[0].length + nested[0].length)}`;
  if (!h.alone || h.endLine <= at) return null;
  return `${hashes} ${lines.slice(at, h.endLine).map(l => l.trim()).join(' ')}`;
}

function uniqueMergedName(title: string, taken: ReadonlySet<string>, key: (heading: string) => string): string {
  let name = `${title} (merged)`;
  for (let n = 2; taken.has(key(name)); n++) name = `${title} (merged ${n})`;
  return name;
}

interface PreparedSource {
  /** Lines of the body to nest, headings already demoted. */
  lines: string[];
  relations: Map<RelationKind, string[]>;
}

/**
 * Drop the source's title H1 (an H1 on the body's first non-blank line; an
 * H1 after text is a heading of the page and moves like the others), take
 * its relation sections out, and move every other heading down one level
 * (clamped at H6). A later H1 goes to H3, like
 * an H2, so it stays under the new `## Section` instead of ending it. A
 * relation section ends at the next heading of any level, so a sub-heading
 * in it moves with the body and is not read as a list item. `headingAt`
 * holds the headings by line of `body`; no other line is a heading.
 */
function prepareSourceBody(
  body: string,
  headingAt: ReadonlyMap<number, HeadingLine>,
  relationLabels: ReadonlyMap<string, RelationKind>,
  key: (heading: string) => string
): PreparedSource {
  const lines: string[] = [];
  const relations = new Map<RelationKind, string[]>();
  let inRelation: RelationKind | null = null;
  let relationLines: string[] = [];
  const closeRelation = (): void => {
    if (inRelation) {
      relations.set(inRelation, [...(relations.get(inRelation) ?? []), ...groupItems(relationLines)]);
    }
    inRelation = null;
    relationLines = [];
  };

  const all = body.split('\n');
  // Only an H1 on the body's first line is the page's title, and dropped.
  const lead = all.findIndex(l => l.trim() !== '');
  for (let i = 0; i < all.length; i++) {
    const h = headingAt.get(i);
    if (h && h.alone) {
      closeRelation();
      const kind = h.level === 2 ? relationLabels.get(key(h.text)) : undefined;
      if (h.level === 1 && i === lead) { /* the title: dropped */ }
      else if (kind) inRelation = kind;
      else lines.push(atLevel(all, i, h, mergedLevel(h.level)) ?? all[i]);
      // A setext heading's underline belongs to the heading.
      i = Math.max(i, h.endLine);
      continue;
    }
    // A heading inside a quote or a list item moves down with the others,
    // in its place; it does not end a relation section.
    if (h && !inRelation) {
      lines.push(atLevel(all, i, h, mergedLevel(h.level)) ?? all[i]);
      continue;
    }
    if (inRelation) relationLines.push(all[i]);
    else lines.push(all[i]);
  }
  closeRelation();
  return { lines: trimBlankEdges(lines), relations };
}

/** List items with their continuation lines; any other text line is its own item. */
function groupItems(lines: readonly string[]): string[] {
  const items: string[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const startsItem = /^[-*+]\s/.test(line) || /^\d+[.)]\s/.test(line);
    if (!startsItem && /^\s/.test(line) && items.length > 0) items[items.length - 1] += `\n${line}`;
    else items.push(line);
  }
  return items;
}

function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start++;
  while (end > start && !lines[end - 1].trim()) end--;
  return lines.slice(start, end);
}

interface Block {
  /** The H2 line, or null for the text before the first H2. */
  heading: string | null;
  kind?: RelationKind;
  lines: string[];
}

/** Split a body at its H2 headings, which `headingAt` holds by line. Every line is kept as written. */
function blocksOf(
  body: string,
  headingAt: ReadonlyMap<number, HeadingLine>,
  relationLabels: ReadonlyMap<string, RelationKind>,
  key: (heading: string) => string
): Block[] {
  const blocks: Block[] = [{ heading: null, lines: [] }];
  body.split('\n').forEach((line, i) => {
    const h = headingAt.get(i);
    if (h && h.alone && h.level === 2) blocks.push({ heading: line, kind: relationLabels.get(key(h.text)), lines: [] });
    else blocks[blocks.length - 1].lines.push(line);
  });
  return blocks;
}

interface MergeBodyOpts {
  sectionName: string;
  /** The target's headings by line of its body. */
  headingAt: ReadonlyMap<number, HeadingLine>;
  key: (heading: string) => string;
  relationLabels: ReadonlyMap<string, RelationKind>;
  labels: ManualMergeLabels;
  keyOfTarget: (item: string, kind: RelationKind) => string | null;
  keyOfSource: (item: string, kind: RelationKind) => string | null;
}

/**
 * Put the source section into the target body, before the target's trailing
 * relation sections so those stay last, and union the relation items.
 */
function mergeBodies(targetBody: string, source: PreparedSource, opts: MergeBodyOpts): string {
  const blocks = blocksOf(targetBody, opts.headingAt, opts.relationLabels, opts.key);

  // In a target relation section only list items change: the target's own
  // items that now link to the merged page itself go, and the source's new
  // items join after the last item. Other lines and blank lines stay, and a
  // section that neither changes keeps its text.
  for (const block of blocks) {
    if (!block.kind) continue;
    const kind = block.kind;
    const spans = itemSpans(block.lines);
    const seen = new Set<string>();
    const drop = new Set<number>();
    for (const span of spans) {
      const key = opts.keyOfTarget(block.lines.slice(span.start, span.end).join('\n'), kind);
      if (key === null) drop.add(span.start);
      else seen.add(key);
    }
    const added: string[] = [];
    for (const item of source.relations.get(kind) ?? []) {
      const key = opts.keyOfSource(item, kind);
      if (key === null || seen.has(key)) continue;
      seen.add(key);
      added.push(item);
    }
    source.relations.delete(kind);
    if (drop.size === 0 && added.length === 0) continue;

    const kept = spans.filter(s => !drop.has(s.start));
    const lastKept = kept.length > 0 ? kept[kept.length - 1].end : -1;
    const out: string[] = [];
    let i = 0;
    for (const span of spans) {
      out.push(...block.lines.slice(i, span.start));
      if (!drop.has(span.start)) out.push(...block.lines.slice(span.start, span.end));
      if (span.end === lastKept) out.push(...added.flatMap(a => a.split('\n')));
      i = span.end;
    }
    out.push(...block.lines.slice(i));
    if (lastKept < 0 && added.length > 0) {
      const body = trimBlankEdges(out);
      block.lines = ['', ...body, ...(body.length > 0 ? [''] : []), ...added.flatMap(a => a.split('\n'))];
    } else {
      block.lines = out;
    }
  }

  let insertAt = blocks.length;
  while (insertAt > 1 && blocks[insertAt - 1].kind) insertAt--;
  const section: Block = { heading: `## ${opts.sectionName}`, lines: ['', ...source.lines] };
  blocks.splice(insertAt, 0, section);

  for (const kind of RELATION_KINDS) {
    const leftover = source.relations.get(kind);
    if (!leftover) continue;
    const seen = new Set<string>();
    const items = leftover.filter(item => {
      const key = opts.keyOfSource(item, kind);
      if (key === null || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (items.length > 0) blocks.push({ heading: `## ${opts.labels[kind]}`, kind, lines: ['', ...items] });
  }

  // Each block keeps its own lines; only blank lines at its end go, because
  // blocks are joined with one blank line.
  const parts: string[] = [];
  for (const [index, block] of blocks.entries()) {
    let lines = block.heading ? [block.heading, ...block.lines] : block.lines;
    while (lines.length > 0 && !lines[lines.length - 1].trim()) lines = lines.slice(0, -1);
    if (index === 0) lines = trimBlankEdges(lines);
    if (lines.length > 0) parts.push(lines.join('\n'));
  }
  return parts.join('\n\n') + '\n';
}

/** The list items of a block, each with its indented continuation lines, as line ranges. */
function itemSpans(lines: readonly string[]): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const startsItem = (line: string): boolean => /^[-*+]\s/.test(line) || /^\d+[.)]\s/.test(line);
  for (let i = 0; i < lines.length; i++) {
    if (!startsItem(lines[i])) continue;
    let end = i + 1;
    while (end < lines.length && /^\s+\S/.test(lines[end]) && !startsItem(lines[end])) end++;
    spans.push({ start: i, end });
    i = end - 1;
  }
  return spans;
}

/**
 * Top-level keys of a frontmatter block, unquoted, with their raw lines. Any
 * unindented line that is not a list item or a comment and holds a `key:`
 * starts a group: a plain key in any script, with spaces, or a quoted one
 * (`作者:`, `date created:`, `"a b":`). Other lines join the group above.
 */
function frontmatterGroups(content: string): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  const block = splitFrontmatter(content).block;
  if (!block) return groups;
  let current: string | null = null;
  for (const line of block.split('\n').slice(1, -1)) {
    const m = /^[ \t]|^-(\s|$)|^#/.test(line) ? null : TOP_KEY_RE.exec(line);
    if (m) {
      current = m[1] ?? m[2] ?? m[3].trim();
      groups.set(current, [line]);
    } else if (current && line !== '') {
      groups.get(current)?.push(line);
    }
  }
  return groups;
}

/**
 * Each top-level key's value, parsed from that key's own lines alone, with the
 * key written plain so the parser reads a quoted one. A key the parser cannot
 * read is left out, and compared by its raw lines.
 */
function topLevelValues(groups: ReadonlyMap<string, string[]>): FrontmatterData {
  const out: FrontmatterData = {};
  for (const [key, lines] of groups) {
    const first = lines[0].replace(TOP_KEY_RE, () => `${key}:`);
    const parsed = parseFrontmatter(`---\n${[first, ...lines.slice(1)].join('\n')}\n---\n`);
    if (parsed && key in parsed) out[key] = parsed[key];
  }
  return out;
}

/** A scalar with its YAML quotes taken off. */
function unquote(value: unknown): string | undefined {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value !== 'string') return undefined;
  const m = /^(["'])([\s\S]*)\1$/.exec(value.trim());
  return m ? m[2] : value.trim();
}

/** A key whose value spans lines, or is empty or a block-scalar marker on its own line. */
function isStructured(lines: readonly string[]): boolean {
  if (lines.length > 1) return true;
  const value = lines[0].slice(lines[0].indexOf(':') + 1).trim();
  return value === '' || /^[|>][+-]?\d*$/.test(value);
}

function shownValue(value: unknown, raw: readonly string[]): string {
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') return String(value);
  return raw.map(l => l.trim()).join(' ');
}

type ListKey = 'aliases' | 'sources' | 'tags';

/** The text before a ` #` comment that is outside quotes. */
function stripComment(text: string): string {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === '"' && c === '\\') {
      i++;
    } else if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i);
    }
  }
  return text;
}

/** One YAML scalar, its quotes taken off; null for a quote that is not closed. */
function readScalar(raw: string): string | null {
  const v = raw.trim();
  if (v.startsWith('"')) {
    if (v.length < 2 || !v.endsWith('"')) return null;
    try {
      const parsed: unknown = JSON.parse(v);
      return typeof parsed === 'string' ? parsed : null;
    } catch {
      return null;
    }
  }
  if (v.startsWith("'")) {
    if (v.length < 2 || !v.endsWith("'")) return null;
    const inner = v.slice(1, -1);
    return /'(?!')/.test(inner.replace(/''/g, '')) ? null : inner.replace(/''/g, "'");
  }
  return v;
}

/**
 * The items of a flow list (`["Smith, John", JS]`), split on the commas
 * outside quotes. Null when the text is not one flat, closed flow list.
 */
function readFlowList(text: string): string[] | null {
  const v = text.trim();
  if (!v.startsWith('[') || !v.endsWith(']')) return null;
  const items: string[] = [];
  let quote: string | null = null;
  let start = 1;
  for (let i = 1; i < v.length - 1; i++) {
    const c = v[i];
    if (quote === '"' && c === '\\') {
      i++;
    } else if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '[' || c === ']' || c === '{' || c === '}') {
      return null;
    } else if (c === ',') {
      items.push(v.slice(start, i));
      start = i + 1;
    }
  }
  if (quote) return null;
  items.push(v.slice(start, v.length - 1));
  const out: string[] = [];
  for (const item of items) {
    if (item.trim() === '') continue;
    const value = readScalar(item);
    if (value === null) return null;
    out.push(value);
  }
  return out;
}

/**
 * A list key's values, read from its own lines: a block list, a flow list
 * (quote-aware, so a comma inside a quoted item stays), or a scalar, which
 * is a one-item list. A scalar `tags:` is split on commas and spaces, as
 * Obsidian reads it. Null when the lines cannot be read without loss.
 * The shared `parseFrontmatter` splits a flow list on every comma, which is
 * why the merge does not take these keys from it.
 */
function readList(lines: readonly string[] | undefined, key: ListKey): string[] | null {
  if (!lines || lines.length === 0) return [];
  const head = stripComment(lines[0].slice(lines[0].indexOf(':') + 1)).trim();
  const rest = lines.slice(1).map(l => stripComment(l).trim()).filter(l => l !== '');
  if (head === '') {
    const items: string[] = [];
    for (const line of rest) {
      const m = /^-(?:\s+(.*))?$/.exec(line);
      if (!m) return null;
      const value = readScalar(m[1] ?? '');
      if (value === null) return null;
      if (value !== '') items.push(value);
    }
    return items;
  }
  // `[[Note]]` alone is a link written without quotes, not a nested list.
  if (head.startsWith('[') && !/^\[\[[^\]]*\]\]$/.test(head)) return readFlowList([head, ...rest].join(' '));
  if (rest.length > 0) return null;
  const value = readScalar(head);
  if (value === null) return null;
  if (key === 'tags') return value.split(/[\s,]+/).filter(Boolean);
  return value === '' ? [] : [value];
}

function dedupe(values: readonly string[], keyFn: (v: string) => string = v => v): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const k = keyFn(v);
    if (!v || seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out;
}

/**
 * aliases, sources and tags are unioned, the source title becomes an alias,
 * `created` takes the earlier date and `updated` today. For any other key the
 * target's value wins; a source-only key is added; a conflicting source value
 * is reported so the preview can name it.
 */
function unionFrontmatter(
  targetContent: string,
  sourceContent: string,
  sourceTitle: string,
  targetTitle: string,
  today: string
): { block: string; dropped: DroppedFrontmatterValue[] } {
  // Each top-level key is parsed from its own lines only. A whole-block parse
  // also reads indented lines as keys, so a nested `type:` or `created:` under
  // a map would overwrite the top-level one.
  const tGroups = frontmatterGroups(targetContent);
  const sGroups = frontmatterGroups(sourceContent);
  const t = topLevelValues(tGroups);
  const s = topLevelValues(sGroups);
  const dropped: DroppedFrontmatterValue[] = [];

  // The three list keys are read from their own lines (see `readList`). A
  // source list that cannot be read is reported; a target list that cannot
  // be read is kept as written, and the source's values for it are reported.
  const verbatim: string[] = [];
  const union = (key: ListKey, fromSourceExtra: string[], keyFn?: (v: string) => string): string[] => {
    const tList = readList(tGroups.get(key), key);
    const sList = readList(sGroups.get(key), key);
    if (sList === null) dropped.push({ key, sourceValue: shownValue(undefined, sGroups.get(key) ?? []) });
    const fromSource = [...fromSourceExtra, ...(sList ?? [])];
    if (tList === null) {
      verbatim.push(...(tGroups.get(key) ?? []));
      if (fromSource.length > 0) dropped.push({ key, sourceValue: fromSource.join(', ') });
      return [];
    }
    return dedupe([...tList, ...fromSource], keyFn);
  };
  const excluded = new Set([norm(targetTitle), ...(typeof t.title === 'string' ? [norm(t.title)] : [])]);
  const aliases = union('aliases', [sourceTitle], norm).filter(a => !excluded.has(norm(a)));
  const sources = union('sources', [], v => v.trim().toLowerCase());
  const tags = union('tags', []);
  // The earlier date, compared only when both are ISO dates; otherwise the target's value stands.
  const tCreated = unquote(t.created) || undefined;
  const sCreated = unquote(s.created) || undefined;
  const isoDate = (d: string): boolean => /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(d);
  const created = tCreated && sCreated
    ? (isoDate(tCreated) && isoDate(sCreated) && sCreated < tCreated ? sCreated : tCreated)
    : tCreated ?? sCreated;

  let type = unquote(s.type);
  if (tGroups.has('type')) {
    if (sGroups.has('type') && unquote(t.type) !== unquote(s.type)) {
      dropped.push({ key: 'type', sourceValue: shownValue(unquote(s.type), sGroups.get('type') ?? []) });
    }
    type = unquote(t.type);
  }
  // The merged page holds text from both, so it counts as reviewed only when both were.
  const reviewed = !!t.reviewed && !!s.reviewed;

  // The target's other keys stay as written, in their order, whatever the parser makes of them.
  const passthrough: string[] = [];
  for (const [key, lines] of tGroups) {
    if (!CANONICAL_FRONTMATTER_KEYS.has(key)) passthrough.push(...lines);
  }
  for (const [key, lines] of sGroups) {
    if (CANONICAL_FRONTMATTER_KEYS.has(key)) continue;
    const tLines = tGroups.get(key);
    if (!tLines) {
      // A key that names the source page itself would rename the target.
      if (IDENTITY_KEYS.has(key)) dropped.push({ key, sourceValue: shownValue(s[key], lines) });
      else passthrough.push(...lines);
      continue;
    }
    // A nested map or a block scalar (`desc: |`) parses to '' or '|' on both
    // sides and would compare equal, and a key the parser cannot read gives
    // nothing; compare those by their raw lines.
    const raw = isStructured(lines) || isStructured(tLines) || t[key] === undefined || s[key] === undefined;
    const differs = raw
      ? lines.map(l => l.trimEnd()).join('\n') !== tLines.map(l => l.trimEnd()).join('\n')
      : JSON.stringify(t[key]) !== JSON.stringify(s[key]);
    if (differs) dropped.push({ key, sourceValue: shownValue(raw ? undefined : s[key], lines) });
  }
  passthrough.push(...verbatim);

  const block = serializeFrontmatter(
    { type, created, updated: today, sources, tags, reviewed, aliases },
    { passthroughLines: passthrough }
  );
  return { block, dropped };
}
