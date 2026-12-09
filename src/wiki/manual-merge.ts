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
  planSourcesRetarget,
  applySourcesEdits,
  applySourcesEditsToText,
  type SourcesEdit,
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
  createOrUpdateFile(path: string, content: string): Promise<void>;
  deleteFile(path: string): Promise<void>;
  /**
   * Called with each other note whose links the merge rewrites, before any of
   * them is written. The host registers it as its own write, so a file
   * watcher does not queue it for a re-ingest.
   */
  beforeWrite?(path: string): void;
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
   * Both pages are source pages: `sources:` entries in other notes that name
   * the source are rewritten to name the target, so the provenance survives.
   */
  rewriteSourcesLinks?: boolean;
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
  /** `sources:` entries planned for other files, when two source pages merge. */
  sourcesEdits: SourcesEdit[];
  /**
   * Links that cannot be rewritten: in-memory edits that missed, a page with
   * no cache, an unparseable form, a link to the source left in the merged text.
   */
  internalStale: number;
  /**
   * Every link the merge cannot rewrite: `internalStale` plus links to the
   * source in other notes' properties, in canvases, and in notes the cache
   * has not indexed as they are now. Above 0, the merge is refused before
   * any write, because the source would have to be kept.
   */
  blockedLinks: number;
  /** The files that hold those links, where known. */
  blockedFiles: string[];
  /** The options the link edits were planned with; apply plans again with them. */
  retarget: HeadingRetargetOptions;
  rewriteSourcesLinks: boolean;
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
  /** A step after the target write threw; the merge stopped there and says why. */
  error?: string;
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

const FENCE_RE = /^\s*(```|~~~)/;
const HEADING_RE = /^(#{1,6})[ \t]+(.+?)[ \t]*$/;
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
    throw new Error(`Cannot merge: source and target are the same page (${targetPath})`);
  }
  const sourceOriginal = await deps.tryReadFile(sourcePath);
  const targetOriginal = await deps.tryReadFile(targetPath);
  if (sourceOriginal === null || targetOriginal === null) {
    throw new Error(`Cannot merge: source or target page not found (source=${sourcePath}, target=${targetPath})`);
  }

  const sourceTitle = titleOf(sourcePath);
  const relationLabels = new Map<string, RelationKind>(
    RELATION_KINDS.map(k => [norm(labels[k]), k])
  );

  // Headings decide the section name, and the section name decides every
  // rewritten link, so they are read first. CRLF is folded here and after the
  // in-memory link edits, which use the cache's offsets into the raw text.
  const targetHeadings = headingsOf(splitFrontmatter(toLf(targetOriginal)).body).map(h => h.text);
  const sourceScan = headingsOf(splitFrontmatter(toLf(sourceOriginal)).body);
  const firstH1 = sourceScan.findIndex(h => h.level === 1);
  const sourceH1 = firstH1 >= 0 ? sourceScan[firstH1].text : null;
  const movedHeadings = sourceScan.filter((h, i) => i !== firstH1 && !(h.level === 2 && relationLabels.has(norm(h.text))));
  const nestedSourceHeadings = movedHeadings.map(h => h.text);

  // Only the section name itself must be unique: a nested heading that the
  // target also has is reached through a nested anchor (`#Section#Notes`).
  const targetKeys = new Set(targetHeadings.map(norm));
  const collision = targetKeys.has(norm(sourceTitle));
  const sectionName = collision ? uniqueMergedName(sourceTitle, targetKeys) : sourceTitle;

  const mapSubpath = subpathMapper({
    sourceH1, nestedSourceHeadings, relationLabels, targetKeys, sectionName, flatten: headingsCollapse(movedHeadings),
  });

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
  ): { text: string; stale: number } => {
    const refs = referencesInFileTo(deps, inPath, sourcePath);
    if (refs === null) return { text: toLf(text), stale: 1 };
    let unparsed = extra.stale;
    const edits = [...extra.edits];
    for (const r of refs) {
      const spec = internalSpec(r);
      const replacement = rebuildReference(r.ref, spec);
      if (replacement === null) unparsed++;
      else if (replacement !== r.ref.original) edits.push(r.editTo(replacement, tableVariant(r.ref, spec, replacement)));
    }
    const result = applyEditsToText(text, edits);
    return { text: toLf(result.text), stale: result.stale + unparsed };
  };
  const targetEdited = rewriteInternal(targetOriginal, targetPath);
  const sourceEdited = rewriteInternal(sourceOriginal, sourcePath,
    sourceBodyLinks(deps, sourcePath, targetPath, relationSectionTest(sourceOriginal, relationLabels)));

  // Body.
  const target = splitFrontmatter(targetEdited.text);
  const source = splitFrontmatter(sourceEdited.text);
  const prepared = prepareSourceBody(source.body, relationLabels);
  const isSelf = (linkpath: string, from: string): boolean => {
    if (!linkpath) return true;
    const dest = deps.metadataCache.getFirstLinkpathDest(linkpath, from)?.path;
    if (dest) return dest === sourcePath || dest === targetPath;
    const base = norm(titleOf(linkpath));
    return base === norm(sourceTitle) || base === norm(titleOf(targetPath));
  };
  const keyOf = (item: string, kind: RelationKind, from: string): string | null => {
    const link = /^\s*[-*+]\s+!?\[\[([^\]|#]*)/.exec(item);
    if (kind === 'mentionsInSource' || !link) return `text:${item.trim()}`;
    if (isSelf(link[1].trim(), from)) return null;
    const dest = deps.metadataCache.getFirstLinkpathDest(link[1].trim(), from)?.path;
    return `link:${dest ?? norm(titleOf(link[1]))}`;
  };
  const body = mergeBodies(target.body, prepared, {
    sectionName,
    relationLabels,
    labels,
    keyOfTarget: (item, kind) => keyOf(item, kind, targetPath),
    keyOfSource: (item, kind) => keyOf(item, kind, sourcePath),
  });

  // Frontmatter. A `sources:` entry that names either page would be a link to
  // the trashed source or to the merged page itself, so it is dropped.
  const fm = unionFrontmatter(
    targetEdited.text, sourceEdited.text, sourceTitle, titleOf(targetPath), today,
    entryNamesEither(deps, sourcePath, targetPath)
  );

  const assembled = `${fm.block}\n\n${body}`;
  const mergedContent = input.finalize ? input.finalize(assembled) : assembled;
  // The in-memory rewrite finds links through the cache. The merged text
  // itself is the guarantee: a link to the source still in it (one the cache
  // did not know, one an edit missed) would go dead with the trash.
  const leftInMerged = countTextLinksTo(deps.metadataCache, mergedContent, targetPath, sourcePath);

  const retarget: HeadingRetargetOptions = { section: sectionName, sourceTitle, skipPaths: new Set([targetPath]), mapSubpath };
  const rewriteSourcesLinks = input.rewriteSourcesLinks === true;
  const other = planOtherFiles(deps, sourcePath, targetPath, retarget, rewriteSourcesLinks);
  const { linkEdits, sourcesEdits, otherFiles, propertyLinks, blockedFiles } = other;
  // A missed edit stays in the merged text, so it is counted once.
  const internalStale = Math.max(targetEdited.stale + sourceEdited.stale, leftInMerged) + other.unhandled;
  if (targetEdited.stale > 0 || leftInMerged > 0) blockedFiles.add(targetPath);
  if (sourceEdited.stale > 0) blockedFiles.add(sourcePath);
  const outside = await linksOutsideTheCache(deps, sourcePath, targetPath, sourcesEdits);
  for (const f of outside.files) blockedFiles.add(f);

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
    sourcesEdits,
    internalStale,
    blockedLinks: internalStale + propertyLinks.count + outside.count,
    blockedFiles: [...blockedFiles].sort(),
    retarget,
    rewriteSourcesLinks,
    sourceOriginal,
    targetOriginal,
  };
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
}): (subpath: string) => string {
  return subpath => {
    if (subpath.startsWith('#^')) return subpath;
    const parts = subpath.slice(1).split('#');
    const first = parts[0];
    // Relation sections are merged into the target's own top-level sections.
    if (o.relationLabels.has(norm(first))) return subpath;
    // A nested anchor through headings that now share a level no longer
    // resolves; the last heading, under the new section, does.
    if (o.flatten && parts.length > 1) return `#${o.sectionName}#${parts[parts.length - 1]}`;
    if (o.sourceH1 !== null && norm(first) === norm(o.sourceH1) && !o.nestedSourceHeadings.some(h => norm(h) === norm(first))) {
      // The source's H1 is dropped; its anchor is now the new section.
      return `#${o.sectionName}${subpath.slice(1 + first.length)}`;
    }
    return o.targetKeys.has(norm(first)) ? `#${o.sectionName}${subpath}` : subpath;
  };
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
  retarget: HeadingRetargetOptions,
  rewriteSourcesLinks: boolean
): {
  linkEdits: FileEdit[];
  sourcesEdits: SourcesEdit[];
  otherFiles: string[];
  unhandled: number;
  propertyLinks: { count: number; files: string[] };
  blockedFiles: Set<string>;
} {
  const body = planHeadingRetarget(deps, sourcePath, targetPath, retarget);
  const sources = rewriteSourcesLinks
    ? planSourcesRetarget(deps, sourcePath, targetPath, retarget.skipPaths)
    : { edits: [], unhandled: 0, unhandledFiles: [] };
  const propertyLinks = countFrontmatterLinksTo(deps, sourcePath);
  return {
    linkEdits: body.edits,
    sourcesEdits: sources.edits,
    otherFiles: [...new Set([...body.edits, ...sources.edits].map(e => e.file.path))].sort(),
    unhandled: body.unhandled + sources.unhandled,
    propertyLinks,
    blockedFiles: new Set([...body.unhandledFiles, ...sources.unhandledFiles, ...propertyLinks.files]),
  };
}

/** A test for "this `sources:` entry links to the source or the target page". */
function entryNamesEither(deps: ManualMergeDeps, sourcePath: string, targetPath: string): (entry: string) => boolean {
  return entry => {
    const m = /^\[\[([^\]|#]+)/.exec(entry.trim());
    if (!m) return false;
    const dest = deps.metadataCache.getFirstLinkpathDest(m[1].trim(), targetPath)?.path
      ?? deps.metadataCache.getFirstLinkpathDest(m[1].trim(), sourcePath)?.path;
    return dest === sourcePath || dest === targetPath;
  };
}

/**
 * Links to the source that the cache-based passes cannot see or rewrite:
 *
 * - in a canvas: a file node for the source, or a link in a text node. A
 *   canvas is not rewritten; its links are counted and block the merge.
 * - in a note the cache has not indexed as it is now: its text is read, and
 *   a link to the source in it blocks the merge until Obsidian catches up.
 *   The source and the target themselves must be indexed.
 * - in `sources:`: an entry the cache reports but the text step cannot
 *   rewrite in the file as it is now (a form it does not know). The cache
 *   gives these entries no offsets, so the text is the check.
 */
async function linksOutsideTheCache(
  deps: ManualMergeDeps,
  sourcePath: string,
  targetPath: string,
  sourcesEdits: readonly SourcesEdit[]
): Promise<{ count: number; files: string[] }> {
  let count = 0;
  const files = new Set<string>();
  const add = (path: string, n: number): void => {
    if (n > 0) { count += n; files.add(path); }
  };
  for (const [path, edits] of groupByFile(sourcesEdits)) {
    const text = await deps.tryReadFile(path);
    add(path, text === null ? edits.length : applySourcesEditsToText(text, edits).stale);
  }
  for (const file of deps.vault.getFiles?.() ?? []) {
    if (!/\.canvas$/i.test(file.path)) continue;
    const text = await deps.tryReadFile(file.path);
    if (text !== null) add(file.path, canvasLinksTo(deps, text, file.path, sourcePath));
  }
  if (deps.isIndexed) {
    for (const file of deps.vault.getMarkdownFiles()) {
      if (deps.isIndexed(file)) continue;
      if (file.path === sourcePath || file.path === targetPath) { add(file.path, 1); continue; }
      const text = await deps.tryReadFile(file.path);
      if (text !== null) add(file.path, countTextLinksTo(deps.metadataCache, text, file.path, sourcePath));
    }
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
 * sections" (a level-2 heading with a relation label, up to the next heading
 * of level 1 or 2). Their items are merged by link, so they are left alone.
 */
function relationSectionTest(text: string, relationLabels: ReadonlyMap<string, RelationKind>): (offset: number) => boolean {
  const ranges: Array<[number, number]> = [];
  let open: number | null = null;
  let inFence = false;
  let offset = 0;
  for (const line of text.split('\n')) {
    if (FENCE_RE.test(line)) inFence = !inFence;
    const m = inFence ? null : HEADING_RE.exec(line.replace(/\r$/, ''));
    if (m && m[1].length <= 2) {
      if (open !== null) ranges.push([open, offset]);
      open = m[1].length === 2 && relationLabels.has(norm(m[2])) ? offset : null;
    }
    offset += line.length + 1;
  }
  if (open !== null) ranges.push([open, text.length]);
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
const sourcesKey = (e: SourcesEdit): string => `${e.file.path}\u0000${e.original}\u0000${e.replacement}`;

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

function groupByFile(edits: readonly SourcesEdit[]): Map<string, SourcesEdit[]> {
  const out = new Map<string, SourcesEdit[]>();
  for (const e of edits) out.set(e.file.path, [...(out.get(e.file.path) ?? []), e]);
  return out;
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
    throw new Error(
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
  const freshSources = plan.rewriteSourcesLinks
    ? planSourcesRetarget(deps, plan.sourcePath, plan.targetPath, plan.retarget.skipPaths)
    : { edits: [], unhandled: 0, unhandledFiles: [] };
  const sources = pairEdits(plan.sourcesEdits, freshSources.edits, sourcesKey);
  for (const f of [...fresh.unhandledFiles, ...freshSources.unhandledFiles]) blockedFiles.add(f);
  for (const f of [...links.unpairedFiles, ...sources.unpairedFiles]) changedFiles.add(f);
  const propertyLinks = countFrontmatterLinksTo(deps, plan.sourcePath);
  for (const f of propertyLinks.files) blockedFiles.add(f);
  // Also checks, on the text, that each `sources:` entry can be rewritten.
  const outside = await linksOutsideTheCache(deps, plan.sourcePath, plan.targetPath, sources.matched);
  for (const f of outside.files) blockedFiles.add(f);

  // #825: a link that cannot be rewritten would go dead with the source, so
  // the source would be kept. Known now, before any write: refuse, rather
  // than write the target and leave the text on both pages. A link that only
  // changed since the preview needs a new preview, not a fix: its own reason.
  const blocked = plan.internalStale + propertyLinks.count + outside.count + fresh.unhandled + freshSources.unhandled;
  const changed = links.unpaired + sources.unpaired;
  if (blocked + changed > 0) {
    const reason = blocked > 0 ? 'blocked' : 'changed';
    const files = reason === 'blocked' ? new Set([...blockedFiles, ...changedFiles]) : changedFiles;
    return {
      status: 'not-merged', reason, filesChanged: 0, linksRewritten: 0, stale: blocked + changed,
      blockedFiles: [...files].sort(),
    };
  }

  // The other notes about to change are the merge's own writes: tell the host
  // first, so a watcher does not take them for edits to ingest.
  for (const path of new Set([...links.matched, ...sources.matched].map(e => e.file.path))) deps.beforeWrite?.(path);

  // Nothing is written before this line, so a throw here is a plain failure.
  await deps.createOrUpdateFile(plan.targetPath, plan.mergedContent);

  // From here on the target is written. A throw must not read as "nothing
  // happened": it becomes a result with the counts so far, so the caller
  // still logs and re-indexes. The edits never reached count as stale.
  const body = await applyRetargetEdits(deps, links.matched);
  const props = body.error === undefined
    ? await applySourcesEdits(deps, sources.matched)
    : { filesChanged: 0, linksRewritten: 0, stale: 0, notReached: sources.matched.length };
  const error = body.error ?? props.error;
  const stale = body.stale + (body.notReached ?? 0) + props.stale + (props.notReached ?? 0);
  const base = {
    filesChanged: body.filesChanged + props.filesChanged,
    linksRewritten: body.linksRewritten + props.linksRewritten,
    stale,
  };
  if (error !== undefined) return { status: 'source-kept', ...base, error };

  // #825: an edit that went stale between the re-plan and the write.
  if (stale > 0) return { status: 'source-kept', ...base };

  try {
    await deps.deleteFile(plan.sourcePath);
  } catch (err) {
    return { status: 'source-not-deleted', ...base, error: errorText(err) };
  }
  // The delete resolves the path exactly; a read normalises it. Read back, as
  // `mergeDuplicatePages` does, so the result never claims a trash that missed.
  if ((await deps.tryReadFile(plan.sourcePath)) !== null) {
    return { status: 'source-not-deleted', ...base, error: 'the page is still there after the move to the trash' };
  }
  return { status: 'merged', ...base };
}

// ── Helpers (pure) ──────────────────────────────────────────────────

function splitFrontmatter(content: string): { block: string | null; body: string } {
  const m = /^---\n[\s\S]*?\n---(?:\n|$)/.exec(content);
  if (!m) return { block: null, body: content };
  return { block: m[0].replace(/\n$/, ''), body: content.slice(m[0].length) };
}

interface HeadingLine { level: number; text: string }

/** ATX headings outside fenced code blocks. */
function headingsOf(body: string): HeadingLine[] {
  const out: HeadingLine[] = [];
  let inFence = false;
  for (const line of body.split('\n')) {
    if (FENCE_RE.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = HEADING_RE.exec(line);
    if (m) out.push({ level: m[1].length, text: m[2] });
  }
  return out;
}

function uniqueMergedName(title: string, taken: ReadonlySet<string>): string {
  let name = `${title} (merged)`;
  for (let n = 2; taken.has(norm(name)); n++) name = `${title} (merged ${n})`;
  return name;
}

interface PreparedSource {
  /** Lines of the body to nest, headings already demoted. */
  lines: string[];
  relations: Map<RelationKind, string[]>;
}

/**
 * Drop the source's first H1, take its relation sections out, and move every
 * other heading down one level (clamped at H6). A later H1 goes to H3, like
 * an H2, so it stays under the new `## Section` instead of ending it. Fenced
 * code is left alone.
 */
function prepareSourceBody(body: string, relationLabels: ReadonlyMap<string, RelationKind>): PreparedSource {
  const lines: string[] = [];
  const relations = new Map<RelationKind, string[]>();
  let inFence = false;
  let droppedH1 = false;
  let inRelation: RelationKind | null = null;
  let relationLines: string[] = [];
  const closeRelation = (): void => {
    if (inRelation) {
      relations.set(inRelation, [...(relations.get(inRelation) ?? []), ...groupItems(relationLines)]);
    }
    inRelation = null;
    relationLines = [];
  };

  for (const line of body.split('\n')) {
    if (FENCE_RE.test(line)) inFence = !inFence;
    const m = !inFence && !FENCE_RE.test(line) ? HEADING_RE.exec(line) : null;
    if (m) {
      const level = m[1].length;
      if (inRelation && level <= 2) closeRelation();
      if (level === 1 && !droppedH1) { droppedH1 = true; continue; }
      const kind = level === 2 ? relationLabels.get(norm(m[2])) : undefined;
      if (kind) { inRelation = kind; continue; }
      if (!inRelation) { lines.push(`${'#'.repeat(mergedLevel(level))} ${m[2]}`); continue; }
    }
    if (inRelation) relationLines.push(line);
    else lines.push(line);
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

/** Split a body at its H2 headings outside fenced code. */
function blocksOf(body: string, relationLabels: ReadonlyMap<string, RelationKind>): Block[] {
  const blocks: Block[] = [{ heading: null, lines: [] }];
  let inFence = false;
  for (const line of body.split('\n')) {
    if (FENCE_RE.test(line)) inFence = !inFence;
    const m = !inFence && !FENCE_RE.test(line) ? HEADING_RE.exec(line) : null;
    if (m && m[1].length === 2) {
      blocks.push({ heading: line, kind: relationLabels.get(norm(m[2])), lines: [] });
      continue;
    }
    blocks[blocks.length - 1].lines.push(line);
  }
  return blocks;
}

interface MergeBodyOpts {
  sectionName: string;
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
  const blocks = blocksOf(targetBody, opts.relationLabels);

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
  today: string,
  /** A `sources:` entry to leave out: one that names either of the two pages. */
  namesAPage: (entry: string) => boolean = () => false
): { block: string; dropped: DroppedFrontmatterValue[] } {
  // Each top-level key is parsed from its own lines only. A whole-block parse
  // also reads indented lines as keys, so a nested `type:` or `created:` under
  // a map would overwrite the top-level one.
  const tGroups = frontmatterGroups(targetContent);
  const sGroups = frontmatterGroups(sourceContent);
  const t = topLevelValues(tGroups);
  const s = topLevelValues(sGroups);
  const dropped: DroppedFrontmatterValue[] = [];

  const arr = (fm: FrontmatterData, key: 'aliases' | 'sources' | 'tags'): string[] =>
    Array.isArray(fm[key]) ? fm[key] : [];
  const excluded = new Set([norm(targetTitle), ...(typeof t.title === 'string' ? [norm(t.title)] : [])]);
  const aliases = dedupe([...arr(t, 'aliases'), sourceTitle, ...arr(s, 'aliases')], norm)
    .filter(a => !excluded.has(norm(a)));
  const sources = dedupe([...arr(t, 'sources'), ...arr(s, 'sources')], v => v.trim().toLowerCase())
    .filter(v => !namesAPage(v));
  const tags = dedupe([...arr(t, 'tags'), ...arr(s, 'tags')]);
  const created = [unquote(t.created), unquote(s.created)].filter((d): d is string => !!d).sort()[0];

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

  const block = serializeFrontmatter(
    { type, created, updated: today, sources, tags, reviewed, aliases },
    { passthroughLines: passthrough }
  );
  return { block, dropped };
}
