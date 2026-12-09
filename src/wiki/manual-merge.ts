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
  /** Links inside the two pages that could not be rewritten in memory. */
  internalStale: number;
  /** The contents the plan was built from; apply refuses when either changed. */
  sourceOriginal: string;
  targetOriginal: string;
}

export type ManualMergeStatus = 'merged' | 'source-kept' | 'source-not-deleted';

export interface ManualMergeResult {
  status: ManualMergeStatus;
  filesChanged: number;
  linksRewritten: number;
  stale: number;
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
  // rewritten link, so they are read first, from the files as they are.
  const targetHeadings = headingsOf(splitFrontmatter(targetOriginal).body).map(h => h.text);
  const sourceScan = headingsOf(splitFrontmatter(sourceOriginal).body);
  const sourceH1 = sourceScan.find(h => h.level === 1)?.text ?? null;
  const nestedSourceHeadings = sourceScan
    .filter(h => !(h.level === 1 && h.text === sourceH1))
    .filter(h => !(h.level === 2 && relationLabels.has(norm(h.text))))
    .map(h => h.text);

  const targetKeys = new Set(targetHeadings.map(norm));
  const collision =
    targetKeys.has(norm(sourceTitle)) || nestedSourceHeadings.some(h => targetKeys.has(norm(h)));
  const sectionName = collision ? uniqueMergedName(sourceTitle, targetKeys) : sourceTitle;

  const mapSubpath = (subpath: string): string => {
    if (subpath.startsWith('#^')) return subpath;
    const first = subpath.slice(1).split('#')[0];
    if (sourceH1 !== null && norm(first) === norm(sourceH1) && !nestedSourceHeadings.some(h => norm(h) === norm(first))) {
      // The source's H1 is dropped; its anchor is now the new section.
      return `#${sectionName}${subpath.slice(1 + first.length)}`;
    }
    return targetKeys.has(norm(first)) ? `#${sectionName}${subpath}` : subpath;
  };

  // Links inside the two pages, rewritten in memory from the current cache.
  const internalLink = (r: InFileReference): string => {
    const anchor = r.subpath ? mapSubpath(r.subpath) : `#${sectionName}`;
    const display = displayTextOf(r.ref.original, r.ref.link);
    if (display !== null) return `[[${anchor}|${display}]]`;
    if (!r.subpath && sectionName !== sourceTitle) return `[[${anchor}|${sourceTitle}]]`;
    return `[[${anchor}]]`;
  };
  // A page with no cache entry yet cannot be checked for links to the source.
  // Count it as stale, so the source is kept and no link goes dead unseen.
  const rewriteInternal = (text: string, inPath: string): { text: string; stale: number } => {
    const refs = referencesInFileTo(deps, inPath, sourcePath);
    if (refs === null) return { text, stale: 1 };
    return applyEditsToText(text, refs.map(r => r.editTo(internalLink(r))));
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

  const mergedContent = `${fm.block}\n\n${body}`;

  const linkEdits = planHeadingRetarget(deps, sourcePath, targetPath, {
    section: sectionName,
    sourceTitle,
    skipPaths: new Set([targetPath]),
    mapSubpath,
  });
  const otherFiles = [...new Set(linkEdits.map(e => e.file.path))].sort();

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
    internalStale: targetEdited.stale + sourceEdited.stale,
    sourceOriginal,
    targetOriginal,
  };
}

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

  await deps.createOrUpdateFile(plan.targetPath, plan.mergedContent);
  const retargeted = await applyRetargetEdits(deps, plan.linkEdits);
  const stale = retargeted.stale + plan.internalStale;
  const base = { filesChanged: retargeted.filesChanged, linksRewritten: retargeted.linksRewritten, stale };

  // #825: a link that could not be rewritten would go dead with the source.
  if (stale > 0) return { status: 'source-kept', ...base };

  await deps.deleteFile(plan.sourcePath);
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

/** The text after `|` in a reference, or null when it has none. */
function displayTextOf(original: string, link: string): string | null {
  const after = original.slice(original.indexOf('[[') + 2 + link.length);
  const m = /^\\?\|([\s\S]*)\]\]$/.exec(after);
  return m ? m[1] : null;
}

interface PreparedSource {
  /** Lines of the body to nest, headings already demoted. */
  lines: string[];
  relations: Map<RelationKind, string[]>;
}

/**
 * Drop the source's first H1, take its relation sections out, and move every
 * other heading down one level (clamped at H6). Fenced code is left alone.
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
      if (!inRelation) { lines.push(`${'#'.repeat(Math.min(6, level + 1))} ${m[2]}`); continue; }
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
  const t: FrontmatterData = parseFrontmatter(targetContent) ?? {};
  const s: FrontmatterData = parseFrontmatter(sourceContent) ?? {};
  const tGroups = frontmatterGroups(targetContent);
  const sGroups = frontmatterGroups(sourceContent);
  const dropped: DroppedFrontmatterValue[] = [];

  const arr = (fm: FrontmatterData, key: 'aliases' | 'sources' | 'tags'): string[] =>
    Array.isArray(fm[key]) ? fm[key] : [];
  const excluded = new Set([norm(targetTitle), ...(typeof t.title === 'string' ? [norm(t.title)] : [])]);
  const aliases = dedupe([...arr(t, 'aliases'), sourceTitle, ...arr(s, 'aliases')])
    .filter(a => !excluded.has(norm(a)));
  const sources = dedupe([...arr(t, 'sources'), ...arr(s, 'sources')], v => v.trim().toLowerCase());
  const tags = dedupe([...arr(t, 'tags'), ...arr(s, 'tags')]);
  const created = [t.created, s.created].filter((d): d is string => !!d).sort()[0];

  const pick = <K extends 'type' | 'reviewed'>(key: K): FrontmatterData[K] => {
    if (!tGroups.has(key)) return s[key];
    if (sGroups.has(key) && t[key] !== s[key]) {
      dropped.push({ key, sourceValue: shownValue(s[key], sGroups.get(key) ?? []) });
    }
    return t[key];
  };
  const type = pick('type');
  const reviewed = pick('reviewed');

  const passthrough = extractPassthroughLines(targetContent);
  for (const [key, lines] of sGroups) {
    if (CANONICAL_FRONTMATTER_KEYS.has(key)) continue;
    const tLines = tGroups.get(key);
    if (!tLines) {
      passthrough.push(...lines);
      continue;
    }
    // A nested map parses to nothing on both sides; compare its raw lines then.
    const differs = t[key] !== undefined || s[key] !== undefined
      ? JSON.stringify(t[key]) !== JSON.stringify(s[key])
      : lines.map(l => l.trim()).join('\n') !== tLines.map(l => l.trim()).join('\n');
    if (differs) dropped.push({ key, sourceValue: shownValue(s[key], lines) });
  }

  const block = serializeFrontmatter(
    { type, created, updated: today, sources, tags, reviewed, aliases },
    { passthroughLines: passthrough }
  );
  return { block, dropped };
}
