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
  extractPassthroughLines,
  CANONICAL_FRONTMATTER_KEYS,
  type FrontmatterData,
} from '../core/frontmatter';
import {
  planHeadingRetarget,
  applyRetargetEdits,
  referencesInFileTo,
  applyEditsToText,
  rebuildReference,
  tableVariant,
  countFrontmatterLinksTo,
  type RebuildSpec,
  type HeadingRetargetOptions,
  type FileEdit,
  type InFileReference,
  type RetargetDeps,
} from '../core/link-retarget';
import { canonicalPagePath } from './lint/merge-duplicates';

/** What the merge reads and writes through. No LLM client is part of it. */
export interface ManualMergeDeps extends RetargetDeps {
  tryReadFile(path: string): Promise<string | null>;
  createOrUpdateFile(path: string, content: string): Promise<void>;
  deleteFile(path: string): Promise<void>;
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
  /** Links that cannot be rewritten: in-memory edits that missed, a page with no cache, an unparseable form. */
  internalStale: number;
  /**
   * Every link the merge cannot rewrite: `internalStale` plus links to the
   * source in other notes' properties. Above 0, the merge is refused before
   * any write, because the source would have to be kept.
   */
  blockedLinks: number;
  /** The files that hold those links, where known. */
  blockedFiles: string[];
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
  /** A step after the target write threw; the merge stopped there and says why. */
  error?: string;
  /** For `not-merged`: the files that hold the links that blocked it, where known. */
  blockedFiles?: string[];
}

type RelationKind = 'relatedEntities' | 'relatedConcepts' | 'mentionsInSource';
const RELATION_KINDS: RelationKind[] = ['relatedEntities', 'relatedConcepts', 'mentionsInSource'];

const FENCE_RE = /^\s*(```|~~~)/;
const HEADING_RE = /^(#{1,6})[ \t]+(.+?)[ \t]*$/;
const TOP_KEY_RE = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:/;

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
  const nestedSourceHeadings = sourceScan
    .filter((h, i) => i !== firstH1)
    .filter(h => !(h.level === 2 && relationLabels.has(norm(h.text))))
    .map(h => h.text);

  // Only the section name itself must be unique: a nested heading that the
  // target also has is reached through a nested anchor (`#Section#Notes`).
  const targetKeys = new Set(targetHeadings.map(norm));
  const collision = targetKeys.has(norm(sourceTitle));
  const sectionName = collision ? uniqueMergedName(sourceTitle, targetKeys) : sourceTitle;

  const mapSubpath = (subpath: string): string => {
    if (subpath.startsWith('#^')) return subpath;
    const first = subpath.slice(1).split('#')[0];
    // Relation sections are merged into the target's own top-level sections.
    if (relationLabels.has(norm(first))) return subpath;
    if (sourceH1 !== null && norm(first) === norm(sourceH1) && !nestedSourceHeadings.some(h => norm(h) === norm(first))) {
      // The source's H1 is dropped; its anchor is now the new section.
      return `#${sectionName}${subpath.slice(1 + first.length)}`;
    }
    return targetKeys.has(norm(first)) ? `#${sectionName}${subpath}` : subpath;
  };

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
  const rewriteInternal = (text: string, inPath: string): { text: string; stale: number } => {
    const refs = referencesInFileTo(deps, inPath, sourcePath);
    if (refs === null) return { text: toLf(text), stale: 1 };
    let unparsed = 0;
    const edits = [];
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
  const sourceEdited = rewriteInternal(sourceOriginal, sourcePath);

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

  // Frontmatter.
  const fm = unionFrontmatter(targetEdited.text, sourceEdited.text, sourceTitle, titleOf(targetPath), today);

  const assembled = `${fm.block}\n\n${body}`;
  const mergedContent = input.finalize ? input.finalize(assembled) : assembled;

  const retarget: HeadingRetargetOptions = {
    section: sectionName,
    sourceTitle,
    skipPaths: new Set([targetPath]),
    mapSubpath,
  };
  const { edits: linkEdits, unhandled, unhandledFiles } = planHeadingRetarget(deps, sourcePath, targetPath, retarget);
  const otherFiles = [...new Set(linkEdits.map(e => e.file.path))].sort();
  const internalStale = targetEdited.stale + sourceEdited.stale + unhandled;
  const propertyLinks = countFrontmatterLinksTo(deps, sourcePath);
  const blockedFiles = new Set([...unhandledFiles, ...propertyLinks.files]);
  if (targetEdited.stale > 0) blockedFiles.add(targetPath);
  if (sourceEdited.stale > 0) blockedFiles.add(sourcePath);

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
    blockedLinks: internalStale + propertyLinks.count,
    blockedFiles: [...blockedFiles].sort(),
    retarget,
    sourceOriginal,
    targetOriginal,
  };
}

const toLf = (text: string): string => text.replace(/\r\n/g, '\n');

const editKey = (e: FileEdit): string => `${e.file.path}\u0000${e.edit.original}\u0000${e.edit.replacement}`;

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

  // Plan the vault links again. Only the previewed edits are applied, because
  // the preview listed those files; a link that appeared since blocks the
  // merge like one the plan could not rewrite.
  // Edits are matched by file and text, not offset: a link that only moved is
  // caught by the stale check when it is applied, and must not count twice.
  const fresh = planHeadingRetarget(deps, plan.sourcePath, plan.targetPath, plan.retarget);
  const planned = new Map<string, number>();
  for (const e of plan.linkEdits) planned.set(editKey(e), (planned.get(editKey(e)) ?? 0) + 1);
  let appeared = fresh.unhandled;
  const blockedFiles = new Set([...plan.blockedFiles, ...fresh.unhandledFiles]);
  for (const e of fresh.edits) {
    const left = planned.get(editKey(e)) ?? 0;
    if (left > 0) planned.set(editKey(e), left - 1);
    else { appeared++; blockedFiles.add(e.file.path); }
  }
  const propertyLinks = countFrontmatterLinksTo(deps, plan.sourcePath);
  for (const f of propertyLinks.files) blockedFiles.add(f);

  // #825: a link that cannot be rewritten would go dead with the source, so
  // the source would be kept. Known now, before any write: refuse, rather
  // than write the target and leave the text on both pages.
  const blocked = plan.internalStale + propertyLinks.count + appeared;
  if (blocked > 0) {
    return {
      status: 'not-merged', filesChanged: 0, linksRewritten: 0, stale: blocked,
      blockedFiles: [...blockedFiles].sort(),
    };
  }

  // Nothing is written before this line, so a throw here is a plain failure.
  await deps.createOrUpdateFile(plan.targetPath, plan.mergedContent);

  // From here on the target is written. A throw must not read as "nothing
  // happened": it becomes a result with the counts so far, so the caller
  // still logs and re-indexes. The edits never reached count as stale.
  const retargeted = await applyRetargetEdits(deps, plan.linkEdits);
  const stale = retargeted.stale + (retargeted.notReached ?? 0);
  const base = { filesChanged: retargeted.filesChanged, linksRewritten: retargeted.linksRewritten, stale };
  if (retargeted.error !== undefined) return { status: 'source-kept', ...base, error: retargeted.error };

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
    return { status: 'source-not-deleted', ...base };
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
      if (!inRelation) { lines.push(`${'#'.repeat(Math.min(6, Math.max(3, level + 1)))} ${m[2]}`); continue; }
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

  for (const block of blocks) {
    if (!block.kind) continue;
    const seen = new Set<string>();
    const items: string[] = [];
    const add = (item: string, key: string | null): void => {
      if (key === null || seen.has(key)) return;
      seen.add(key);
      items.push(item);
    };
    for (const item of groupItems(block.lines)) add(item, opts.keyOfTarget(item, block.kind));
    for (const item of source.relations.get(block.kind) ?? []) add(item, opts.keyOfSource(item, block.kind));
    source.relations.delete(block.kind);
    block.lines = items;
  }

  let insertAt = blocks.length;
  while (insertAt > 1 && blocks[insertAt - 1].kind) insertAt--;
  const section: Block = { heading: `## ${opts.sectionName}`, lines: source.lines };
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
    if (items.length > 0) blocks.push({ heading: `## ${opts.labels[kind]}`, kind, lines: items });
  }

  const parts: string[] = [];
  for (const block of blocks) {
    const content = trimBlankEdges(block.lines);
    const lines = block.heading
      ? [block.heading, ...(content.length > 0 ? ['', ...content] : [])]
      : content;
    if (lines.length > 0) parts.push(lines.join('\n'));
  }
  return parts.join('\n\n') + '\n';
}

/** Top-level keys of a frontmatter block, with their raw lines. */
function frontmatterGroups(content: string): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  const block = splitFrontmatter(content).block;
  if (!block) return groups;
  let current: string | null = null;
  for (const line of block.split('\n').slice(1, -1)) {
    const m = /^[ \t]/.test(line) ? null : TOP_KEY_RE.exec(line);
    if (m) {
      current = m[1];
      groups.set(current, [line]);
    } else if (current && line !== '') {
      groups.get(current)?.push(line);
    }
  }
  return groups;
}

/** Each top-level key's value, parsed from that key's own lines alone. */
function topLevelValues(groups: ReadonlyMap<string, string[]>): FrontmatterData {
  const out: FrontmatterData = {};
  for (const [key, lines] of groups) {
    const parsed = parseFrontmatter(`---\n${lines.join('\n')}\n---\n`);
    if (parsed && key in parsed) out[key] = parsed[key];
  }
  return out;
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

  const arr = (fm: FrontmatterData, key: 'aliases' | 'sources' | 'tags'): string[] =>
    Array.isArray(fm[key]) ? fm[key] : [];
  const excluded = new Set([norm(targetTitle), ...(typeof t.title === 'string' ? [norm(t.title)] : [])]);
  const aliases = dedupe([...arr(t, 'aliases'), sourceTitle, ...arr(s, 'aliases')], norm)
    .filter(a => !excluded.has(norm(a)));
  const sources = dedupe([...arr(t, 'sources'), ...arr(s, 'sources')], v => v.trim().toLowerCase());
  const tags = dedupe([...arr(t, 'tags'), ...arr(s, 'tags')]);
  const created = [t.created, s.created].filter((d): d is string => !!d).sort()[0];

  let type = s.type;
  if (tGroups.has('type')) {
    if (sGroups.has('type') && t.type !== s.type) {
      dropped.push({ key: 'type', sourceValue: shownValue(s.type, sGroups.get('type') ?? []) });
    }
    type = t.type;
  }
  // The merged page holds text from both, so it counts as reviewed only when both were.
  const reviewed = !!t.reviewed && !!s.reviewed;

  const passthrough = extractPassthroughLines(targetContent);
  for (const [key, lines] of sGroups) {
    if (CANONICAL_FRONTMATTER_KEYS.has(key)) continue;
    const tLines = tGroups.get(key);
    if (!tLines) {
      passthrough.push(...lines);
      continue;
    }
    // A nested map or a block scalar (`desc: |`) parses to '' or '|' on both
    // sides and would compare equal; compare those by their raw lines.
    const raw = isStructured(lines) || isStructured(tLines);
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
