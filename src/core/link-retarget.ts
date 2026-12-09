// Issue #386 — retarget every link that points at a page before that page is
// deleted.
//
// `mergeDuplicatePages` merges a duplicate into its target and then deletes the
// duplicate. Every link still pointing at the deleted page is dead from that
// moment on, and the deletion is what makes it unfindable afterwards: no scan
// can report a reference to a file that no longer exists.
//
// The rewrite this replaces looked only inside the wiki folder, and searched
// only for the wiki-relative form (`[[entities/Foo]]`). Measured on a vault
// with 2824 wiki pages and 473 notes outside the wiki: of the links pointing
// from outside into the wiki, 1762 (across 340 notes) were written as a bare
// title `[[Foo]]` and none carried a folder prefix — the bare form is what
// Obsidian's own autocomplete inserts. Widening the radius without widening
// the link form would therefore have changed nothing at all.
//
// Two properties this module is built around:
//
//   * Resolve before replacing. A bare `[[Foo]]` is not evidence that this
//     page is meant: another note named `Foo` elsewhere in the vault owns that
//     link. Every candidate is resolved through the same resolver the app uses
//     (`getFirstLinkpathDest`, which is source-file relative), and only a link
//     that actually lands on the page being deleted is touched. Frontmatter
//     aliases are deliberately NOT consulted, because Obsidian's resolver does
//     not consult them either — a bare link matching only an alias does not
//     resolve today, and pretending otherwise here would rewrite links that
//     were never pointing at this page.
//
//   * Write surgically. Foreign notes are the user's own files. Replacements
//     are applied at the offsets the metadata cache reports, so nothing else
//     in the file is reformatted, and links inside code blocks are left alone
//     because the cache does not report them as links. This is also why the
//     write goes through `vault.process` rather than the wiki's own write gate
//     (`createOrUpdateFile`), which normalizes `sources:` frontmatter and
//     corrects link pollution on every write — appropriate for a generated
//     wiki page, not for someone's own note.
//
// The module is deliberately free of wiki vocabulary (no `wikiFolder`, no page
// types) so the same primitive serves a rename or a redirect feature later.

/** The subset of `TFile` this module needs. */
export interface RetargetFile {
  path: string;
}

/** The subset of `Reference` (link and embed cache entries) this module needs. */
export interface RetargetReference {
  /** Link destination as written, including any `#subpath`. */
  link: string;
  /** The reference exactly as it appears in the document, e.g. `[[a/b|c]]`. */
  original: string;
  position: { start: { offset: number }; end: { offset: number } };
}

/** The subset of `MetadataCache` this module needs. */
export interface RetargetMetadataCache {
  getFileCache(file: RetargetFile): {
    links?: RetargetReference[];
    embeds?: RetargetReference[];
    /** Block sections; only `type === 'table'` is read, to escape an alias pipe. */
    sections?: Array<{ type: string; position: { start: { offset: number }; end: { offset: number } } }>;
    /** The headings as Obsidian parsed them, by line. A manual merge reads them instead of scanning the text. */
    headings?: Array<{ heading: string; level: number; position: { start: { line: number }; end: { line: number } } }>;
    /** Links in frontmatter properties. They carry no offsets, so they are counted, never rewritten. */
    frontmatterLinks?: Array<{ key: string; link: string; original: string }>;
    /** Block ids (`^id`), keyed by id. A manual merge refuses two pages that share one. */
    blocks?: Record<string, unknown>;
  } | null;
  getFirstLinkpathDest(linkpath: string, sourcePath: string): RetargetFile | null;
}

/** The subset of `Vault` this module needs. */
export interface RetargetVault {
  getMarkdownFiles(): RetargetFile[];
  process(file: RetargetFile, fn: (data: string) => string): Promise<string>;
}

export interface RetargetDeps {
  vault: RetargetVault;
  metadataCache: RetargetMetadataCache;
}

export interface RetargetResult {
  /** Files whose content was rewritten. */
  filesChanged: number;
  /** Individual references rewritten. */
  linksRewritten: number;
  /**
   * References that resolved to the page but could not be rewritten because
   * the file on disk no longer matched the cached position. Non-zero means
   * those links are about to go dead — the caller should surface it.
   */
  stale: number;
  /** Set when a file write threw: the pass stopped there, and the counts above are what it did first. */
  error?: string;
  /** Planned edits the pass never reached because a write threw. */
  notReached?: number;
}

/**
 * Every linkpath under which `filePath` is addressable, shortest first:
 * `Foo`, `entities/Foo`, `wiki/entities/Foo`. Which of them actually resolves
 * to this file depends on the linking file and is decided by the resolver.
 */
function addressableForms(filePath: string): string[] {
  const withoutExt = filePath.replace(/\.md$/, '');
  const segments = withoutExt.split('/');
  const forms: string[] = [];
  for (let i = segments.length - 1; i >= 0; i--) {
    forms.push(segments.slice(i).join('/'));
  }
  return forms;
}

/**
 * Pick the linkpath to write for a link that lived in `fromFile` and pointed at
 * the page now being replaced by `toPath`.
 *
 * Preference order is *shape first*: a link written with two segments is
 * rewritten with two segments where that resolves. The wiki writes its own
 * internal links folder-prefixed and a user note writes bare titles; a rewrite
 * that silently converted between the two would be a second, unasked-for change
 * to the file. Only when the original's shape does not resolve does this fall
 * back to the shortest form that does, and finally to the full path, which
 * always resolves.
 */
export function chooseLinkpath(
  metadataCache: RetargetMetadataCache,
  linkingFilePath: string,
  originalLinkpath: string,
  toPath: string
): string {
  const forms = addressableForms(toPath);
  const resolvesToTarget = (candidate: string): boolean =>
    metadataCache.getFirstLinkpathDest(candidate, linkingFilePath)?.path === toPath;

  const originalDepth = originalLinkpath.split('/').length;
  const sameShape = forms.find(f => f.split('/').length === originalDepth);
  if (sameShape && resolvesToTarget(sameShape)) return sameShape;

  const shortestResolving = forms.find(resolvesToTarget);
  if (shortestResolving) return shortestResolving;

  return forms[forms.length - 1];
}

/**
 * Rewrite every link in the vault that resolves to `fromPath` so it points at
 * `toPath` instead. Call this BEFORE deleting `fromPath` — resolution depends
 * on the file still existing.
 *
 * `fromPath` itself is skipped: its own links are about to disappear with it.
 */
export async function retargetLinksToPage(
  deps: RetargetDeps,
  fromPath: string,
  toPath: string
): Promise<RetargetResult> {
  if (fromPath === toPath) return { filesChanged: 0, linksRewritten: 0, stale: 0 };

  const edits: FileEdit[] = [];
  for (const found of collectResolvingReferences(deps, new Set([fromPath]))) {
    const newLinkpath = chooseLinkpath(deps.metadataCache, found.file.path, found.linkpath, toPath);
    // Rebuild from `original` so display text (`|…`), the embed marker (`!`)
    // and the subpath survive verbatim; only the destination changes.
    const replacement = found.ref.original.replace(
      `[[${found.ref.link}`,
      `[[${newLinkpath}${found.subpath}`
    );
    if (replacement === found.ref.original) continue;
    edits.push({ file: found.file, edit: editFor(found.ref, replacement) });
  }

  const { filesChanged, linksWritten, stale, failure } = await applyFileEdits(deps, edits);
  // The lint merge path keeps its old contract: a failed write throws.
  if (failure) throw failure.error;
  return { filesChanged, linksRewritten: linksWritten, stale };
}

/**
 * Options for retargeting links to a heading of the target page, for a manual
 * merge: the source's body now lives under `## <section>` in the target.
 */
export interface HeadingRetargetOptions {
  /** The heading in the target that holds the source's body. */
  section: string;
  /** Display text for a link that had none: the source's title, so the rendered text does not change. */
  sourceTitle: string;
  /** Files to leave alone. The target goes here: it is rewritten whole, and its cache lags that write. */
  skipPaths?: ReadonlySet<string>;
  /**
   * Map a `#subpath` of the source (`#History`, `#^block`) to the anchor it has
   * in the target. Default: unchanged. The caller uses it to nest a heading
   * that the target already has (`#Notes` → `#Section#Notes`).
   */
  mapSubpath?: (subpath: string) => string;
  /**
   * Files whose wikilinks keep their link-reduced text (#677): a link with no
   * display text gets the old link's last path segment and subpath as its
   * display (`[[Source#H]]` → `[[Target#H|Source#H]]`), so a note's
   * link-reduced fingerprint does not move and the drift check does not call
   * it edited. An embed takes no display text this way (`|` sets its size or
   * alt text), so a rewritten embed, and a markdown link, still read as an edit.
   */
  keepReducedText?: (filePath: string) => boolean;
}

/**
 * Plan the rewrite of every link that resolves to `fromPath` so it points at
 * the section of `toPath` that now holds the source's body:
 *
 *   `[[Source]]`        → `[[Target#Section|Source]]`
 *   `[[Source|text]]`   → `[[Target#Section|text]]`
 *   `[[Source#H]]`      → `[[Target#H]]` (through `mapSubpath`)
 *   `![[Source]]`       → `![[Target#Section]]`
 *
 * A markdown link keeps its text: `[text](Source.md)` → `[text](Target.md#Section)`,
 * with the URL encoded as Obsidian writes it.
 *
 * The link shape (bare title or folder path) is kept as `retargetLinksToPage`
 * keeps it. Planning is separate from applying so a preview can list every
 * file before anything is written; call it while `fromPath` still exists.
 * A reference whose written form cannot be parsed is not guessed at: it is
 * counted in `unhandled`, and the caller keeps the source.
 */
export function planHeadingRetarget(
  deps: RetargetDeps,
  fromPath: string,
  toPath: string,
  opts: HeadingRetargetOptions
): HeadingRetargetPlan {
  if (fromPath === toPath) return { edits: [], unhandled: 0, unhandledFiles: [] };
  const mapSubpath = opts.mapSubpath ?? ((s: string) => s);
  const edits: FileEdit[] = [];
  let unhandled = 0;
  const unhandledFiles = new Set<string>();
  for (const found of collectResolvingReferences(deps, new Set([fromPath]), opts.skipPaths)) {
    const newLinkpath = chooseLinkpath(deps.metadataCache, found.file.path, found.linkpath, toPath);
    const reduced = opts.keepReducedText?.(found.file.path)
      ? `${found.linkpath.slice(found.linkpath.lastIndexOf('/') + 1)}${found.subpath}`
      : undefined;
    const spec: RebuildSpec = {
      linkpath: newLinkpath,
      anchor: found.subpath ? mapSubpath(found.subpath) : `#${opts.section}`,
      fallbackDisplay: reduced ?? (found.subpath ? undefined : opts.sourceTitle),
      inTable: found.inTable,
    };
    const replacement = rebuildReference(found.ref, spec);
    if (replacement === null) {
      unhandled++;
      unhandledFiles.add(found.file.path);
      continue;
    }
    if (replacement === found.ref.original) continue;
    edits.push({ file: found.file, edit: editFor(found.ref, replacement, tableVariant(found.ref, spec, replacement)) });
  }
  return { edits, unhandled, unhandledFiles: [...unhandledFiles].sort() };
}

/**
 * The replacement to use if the reference turns out to sit in a table row the
 * cache does not report as a table (one inside a callout or a blockquote).
 * `applyEditsToText` decides from the reference's own line.
 */
export function tableVariant(ref: RetargetReference, spec: RebuildSpec, replacement: string): string | undefined {
  if (spec.inTable) return undefined;
  const inTable = rebuildReference(ref, { ...spec, inTable: true });
  return inTable !== null && inTable !== replacement ? inTable : undefined;
}

/**
 * Every link and embed written in one file's body, with its linkpath and
 * subpath split, in document order. Null when the file has no cache entry.
 */
export function referencesInFile(deps: RetargetDeps, filePath: string): InFileReference[] | null {
  const file = deps.vault.getMarkdownFiles().find(f => f.path === filePath);
  const cache = file ? deps.metadataCache.getFileCache(file) : null;
  if (!cache) return null;
  const inTable = tableTest(cache);
  return [...(cache.links ?? []), ...(cache.embeds ?? [])]
    .sort((a, b) => a.position.start.offset - b.position.start.offset)
    .map(ref => {
      const hashIndex = ref.link.indexOf('#');
      return {
        ref,
        linkpath: hashIndex >= 0 ? ref.link.slice(0, hashIndex) : ref.link,
        subpath: hashIndex >= 0 ? ref.link.slice(hashIndex) : '',
        inTable: inTable(ref),
        editTo: (replacement: string, tableReplacement?: string) => editFor(ref, replacement, tableReplacement),
      };
    });
}

/**
 * Count the links in frontmatter properties, in every file but `destPath`
 * itself, that resolve to `destPath`. `sources:` entries are left out: #835
 * keeps them as provenance records, and the dead-link scan reports them.
 *
 * The cache gives these links no offsets, and rewriting through the YAML
 * would re-serialise the whole block, so a caller that must not leave a link
 * dead counts them and keeps the page.
 */
export function countFrontmatterLinksTo(
  deps: RetargetDeps,
  destPath: string
): { count: number; files: string[]; byFile: Map<string, number> } {
  let count = 0;
  const files = new Set<string>();
  const byFile = new Map<string, number>();
  for (const file of deps.vault.getMarkdownFiles()) {
    if (file.path === destPath) continue;
    const links = deps.metadataCache.getFileCache(file)?.frontmatterLinks ?? [];
    for (const link of links) {
      if (link.key === 'sources' || link.key.startsWith('sources.')) continue;
      const hashIndex = link.link.indexOf('#');
      const linkpath = hashIndex >= 0 ? link.link.slice(0, hashIndex) : link.link;
      if (!linkpath) continue;
      if (deps.metadataCache.getFirstLinkpathDest(linkpath, file.path)?.path !== destPath) continue;
      count++;
      files.add(file.path);
      byFile.set(file.path, (byFile.get(file.path) ?? 0) + 1);
    }
  }
  return { count, files: [...files].sort(), byFile };
}

/**
 * Fenced code blocks dropped, as CommonMark reads them: a backtick fence's
 * info string holds no backtick, and the closing run is the same character,
 * at least as long, with nothing after it. A fence that is never closed is
 * read as text, so it can only block a merge, never hide a link.
 */
function withoutFences(text: string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (open && !(open[1][0] === '`' && open[2].includes('`'))) {
      const fence = open[1];
      const close = lines.findIndex((line, j) => {
        if (j <= i) return false;
        const m = /^[ \t]*(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
        return !!m && m[1][0] === fence[0] && m[1].length >= fence.length;
      });
      if (close >= 0) { i = close; continue; }
    }
    out.push(lines[i]);
  }
  return out.join('\n');
}

/**
 * Fenced code blocks, inline code spans (opened and closed by backtick runs
 * of the same length, inside one paragraph) and `%%` comments, blanked so
 * their links are not read. A comment with no closing `%%` runs to the end.
 */
function withoutCode(text: string): string {
  return withoutFences(text)
    // No lookbehind (the Obsidian rules forbid it): `$1` is the character
    // before the span. The length cap keeps a text with many unpaired
    // backticks fast; a longer span is read as text, which can only block.
    .replace(/(^|[^`])(`+)(?!`)(?:(?:[^\n]|\n(?![ \t]*\n)){0,1000}?[^`\n])?\2(?!`)/g, '$1')
    .replace(/%%[\s\S]*?(?:%%|(?![\s\S]))/g, '');
}

/**
 * The text with the frontmatter `sources:` key and its value lines left out,
 * as `countFrontmatterLinksTo` leaves them out (#835: provenance records).
 * A value line is indented, a list item, a comment, or a flow list's `]`.
 */
function withoutSourcesKey(text: string): string {
  const lines = text.split('\n');
  if (lines[0].trimEnd() !== '---') return text;
  const end = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(l));
  if (end < 0) return text;
  const out = [lines[0]];
  let inSources = false;
  for (const line of lines.slice(1, end)) {
    if (/^sources\s*:/.test(line)) inSources = true;
    else if (inSources && !/^([ \t]|-|#|\]|\r?$)/.test(line)) inSources = false;
    if (!inSources) out.push(line);
  }
  return [...out, ...lines.slice(end)].join('\n');
}

/** The linkpath of a markdown link destination: no `<>`, no title, no `#subpath`, decoded. */
function markdownLinkpath(dest: string): string | null {
  const trimmed = dest.trim();
  const angled = /^<([^>]*)>?/.exec(trimmed);
  const url = angled ? angled[1] : trimmed.split(/\s+/)[0];
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return null;
  const path = url.split('#')[0];
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

/**
 * Count the links in `text`, read as the content of `fromPath`, that resolve
 * to `destPath`: wikilinks and embeds, markdown links, in the body and in
 * frontmatter. Code is skipped. This reads the text itself, not the cache, so
 * it also sees a link written after the last time Obsidian indexed the file.
 */
export function countTextLinksTo(
  metadataCache: RetargetMetadataCache,
  text: string,
  fromPath: string,
  destPath: string
): number {
  const plain = withoutCode(withoutSourcesKey(text));
  const resolves = (linkpath: string | null): boolean =>
    !!linkpath && metadataCache.getFirstLinkpathDest(linkpath, fromPath)?.path === destPath;
  let count = 0;
  for (const m of plain.matchAll(/!?\[\[([^\]\n]+?)\]\]/g)) {
    if (resolves(m[1].split(/\\?\|/)[0].split('#')[0].trim())) count++;
  }
  for (const { dest, raw } of markdownDestinations(plain)) {
    if (dest !== null ? resolves(markdownLinkpath(dest)) : couldName(raw, resolves, destPath)) count++;
  }
  return count;
}

/**
 * True when the raw text of a destination that does not parse could name
 * `destPath`, so it blocks: its first word resolves to it, or the whole text
 * has its basename (each decoded, without `<>`, `#…` and `.md`). Any other
 * one, such as a URL with a space, is not a link Obsidian follows to the page.
 */
function couldName(raw: string, resolves: (linkpath: string) => boolean, destPath: string): boolean {
  const clean = (s: string): string => {
    let p = s.replace(/^</, '').replace(/>$/, '').split('#')[0];
    try {
      p = decodeURI(p);
    } catch {
      // Keep it as written.
    }
    return p.replace(/\.md$/i, '').trim();
  };
  const first = clean(raw.trim().split(/\s+/)[0] ?? '');
  if (first && !/^[a-z][a-z0-9+.-]*:/i.test(first) && resolves(first)) return true;
  const base = (p: string): string => (p.split('/').pop() ?? p).toLowerCase();
  return base(clean(raw)) === base(destPath.replace(/\.md$/i, ''));
}

/**
 * The destinations of the markdown links in `text`, each the whole text
 * between `](` and its closing `)`: a `<…>` part is read whole, and a bare
 * one with balanced parentheses, so `[a](<Page (old).md>)` is one link to
 * `Page (old).md`. `dest` is null for a link whose destination does not
 * parse; `raw` is its text then (to the end of the line when no `)` closes it).
 */
function markdownDestinations(text: string): Array<{ dest: string | null; raw: string }> {
  const out: Array<{ dest: string | null; raw: string }> = [];
  const open = /!?\[[^\]\n]*\]\(/g;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const start = m.index + m[0].length;
    const end = destinationEnd(text, start);
    if (end < 0) {
      const eol = text.indexOf('\n', start);
      out.push({ dest: null, raw: text.slice(start, eol < 0 ? text.length : eol) });
      continue;
    }
    const inner = text.slice(start, end).trim();
    out.push({ dest: inner === '' || MD_DEST_RE.test(inner) ? inner : null, raw: inner });
    open.lastIndex = end + 1;
  }
  return out;
}

/** The index of the `)` that closes a markdown destination starting at `start`, or -1. */
function destinationEnd(text: string, start: number): number {
  let i = start;
  while (text[i] === ' ' || text[i] === '\t') i++;
  if (text[i] === '<') {
    const close = text.slice(i).search(/[>\n]/);
    if (close < 0 || text[i + close] !== '>') return -1;
    i += close + 1;
  }
  let depth = 0;
  for (; i < text.length && text[i] !== '\n'; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if ((c === '"' || c === "'") && /\s/.test(text[i - 1])) {
      // A title: `Page.md "A (title)"`. A quote inside a path is not one.
      const close = text.indexOf(c, i + 1);
      if (close < 0 || text.slice(i, close).includes('\n')) return -1;
      i = close;
    } else if (c === '(') depth++;
    else if (c === ')') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

export interface HeadingRetargetPlan {
  edits: FileEdit[];
  /** References that resolve to the source but whose written form could not be parsed. */
  unhandled: number;
  /** The files that hold them. */
  unhandledFiles: string[];
}

export interface RebuildSpec {
  /** The new destination without its anchor; the empty string for a same-page link. */
  linkpath: string;
  /** The new anchor with its `#`, or the empty string. */
  anchor: string;
  /** Display text for a wikilink that had none. Never added to an embed. */
  fallbackDisplay?: string;
  /** Write the reference as a link, not an embed. */
  dropEmbed?: boolean;
  /** The reference sits in a table, so an added alias pipe is written `\|`. */
  inTable?: boolean;
}

const MD_LINK_RE = /^(!?)\[([^\]]*)\]\(([\s\S]*)\)$/;
const WIKI_LINK_RE = /^(!?)\[\[([\s\S]*)\]\]$/;
/** A markdown link's destination: the URL (bare or `<…>`) and an optional quoted or parenthesised title. */
const MD_DEST_RE = /^(<[^>]*>|[^\s<>]+)(\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?$/;

const MD_URL_ESCAPES: Record<string, string> = { '%': '%25', ' ': '%20', '(': '%28', ')': '%29', '<': '%3C', '>': '%3E' };

/**
 * Encode a markdown link URL part as Obsidian writes it: only the characters
 * that would end or break the destination are escaped, and `%`, which the
 * reader decodes. Other characters, non-ASCII ones included, are written as
 * they are. One pass, so an added `%20` is not encoded again.
 */
function encodeMarkdownUrl(raw: string): string {
  return raw.replace(/[% ()<>]/g, c => MD_URL_ESCAPES[c]);
}

/**
 * Write `ref` again with a new destination and anchor, keeping its form: a
 * wikilink stays a wikilink with its display text and its pipe (`|` or a
 * table's `\|`), a markdown link keeps its text and its `.md` extension.
 * Returns null when the written form is not one of the two.
 */
export function rebuildReference(ref: RetargetReference, spec: RebuildSpec): string | null {
  const hashIndex = ref.link.indexOf('#');
  const oldLinkpath = hashIndex >= 0 ? ref.link.slice(0, hashIndex) : ref.link;

  const wiki = WIKI_LINK_RE.exec(ref.original);
  if (wiki) {
    const embed = wiki[1] === '!' && !spec.dropEmbed;
    const inner = wiki[2];
    if (!inner.startsWith(ref.link)) return null;
    const rest = inner.slice(ref.link.length);
    const display = /^(\\?\|)([\s\S]*)$/.exec(rest);
    if (rest !== '' && !display) return null;
    let tail = '';
    if (display) tail = display[1] + display[2];
    else if (spec.fallbackDisplay && wiki[1] !== '!') tail = `${spec.inTable ? '\\|' : '|'}${spec.fallbackDisplay}`;
    return `${embed ? '!' : ''}[[${spec.linkpath}${spec.anchor}${tail}]]`;
  }

  const md = MD_LINK_RE.exec(ref.original);
  if (md) {
    // The part in parentheses is a URL and an optional title: `Beta.md "A title"`.
    const parts = MD_DEST_RE.exec(md[3]);
    if (!parts) return null;
    const angled = parts[1].startsWith('<');
    const keepExt = /\.md$/i.test(oldLinkpath) && spec.linkpath !== '' && !/\.md$/i.test(spec.linkpath);
    const dest = `${spec.linkpath}${keepExt ? '.md' : ''}${spec.anchor}`;
    const url = angled ? `<${dest}>` : encodeMarkdownUrl(dest);
    return `${md[1] === '!' && !spec.dropEmbed ? '!' : ''}[${md[2]}](${url}${parts[2] ?? ''})`;
  }
  return null;
}

/** Apply edits planned by `planHeadingRetarget`, one `vault.process` per file. */
export async function applyRetargetEdits(
  deps: RetargetDeps,
  edits: readonly FileEdit[]
): Promise<RetargetResult> {
  const { filesChanged, linksWritten, stale, failure } = await applyFileEdits(deps, edits);
  if (!failure) return { filesChanged, linksRewritten: linksWritten, stale };
  const error = failure.error instanceof Error ? failure.error.message : String(failure.error);
  return { filesChanged, linksRewritten: linksWritten, stale, error, notReached: failure.notReached };
}

type CachedFile = NonNullable<ReturnType<RetargetMetadataCache['getFileCache']>>;

/** A test for "this offset sits inside a table" over one file's cached sections. */
function tableTest(cache: CachedFile): (ref: RetargetReference) => boolean {
  const tables = (cache.sections ?? []).filter(s => s.type === 'table');
  return ref => tables.some(t =>
    ref.position.start.offset >= t.position.start.offset && ref.position.start.offset < t.position.end.offset);
}

/** A reference inside one file, resolved to a given page. */
export interface InFileReference {
  ref: RetargetReference;
  /** The link's destination without its `#subpath`; empty for a same-page link. */
  linkpath: string;
  /** The `#subpath`, or the empty string. */
  subpath: string;
  /** The reference sits in a table row. */
  inTable: boolean;
  /** The edit that puts `replacement` where the reference stands; `tableReplacement` if its line is a table row. */
  editTo(replacement: string, tableReplacement?: string): ReferenceEdit;
}

/**
 * Every reference written in `filePath` that resolves to `destPath`, in
 * document order. Unlike the vault-wide collector this reads the one file a
 * caller names, the file that is going away included: a merge needs the links
 * inside the two pages it joins, to turn them into same-page heading links.
 *
 * Returns null when the file is not in the vault's file list or has no cache
 * entry yet. That is not "no links": the caller cannot tell, so it must not
 * act as if every link was handled.
 *
 * When `filePath` is `destPath`, same-page links (`[[#Heading]]`) are included:
 * they address the page itself, and a merge must move their anchors too.
 */
export function referencesInFileTo(
  deps: RetargetDeps,
  filePath: string,
  destPath: string
): InFileReference[] | null {
  // The real cache takes a `TFile`; hand it the vault's own file object.
  const file = deps.vault.getMarkdownFiles().find(f => f.path === filePath);
  const cache = file ? deps.metadataCache.getFileCache(file) : null;
  if (!cache) return null;
  const inTable = tableTest(cache);
  const references = [...(cache.links ?? []), ...(cache.embeds ?? [])]
    .sort((a, b) => a.position.start.offset - b.position.start.offset);
  const out: InFileReference[] = [];
  for (const ref of references) {
    const hashIndex = ref.link.indexOf('#');
    const linkpath = hashIndex >= 0 ? ref.link.slice(0, hashIndex) : ref.link;
    const subpath = hashIndex >= 0 ? ref.link.slice(hashIndex) : '';
    if (!linkpath) {
      if (filePath !== destPath || !subpath) continue;
    } else {
      const dest = deps.metadataCache.getFirstLinkpathDest(linkpath, filePath);
      if (dest?.path !== destPath) continue;
    }
    out.push({
      ref, linkpath, subpath, inTable: inTable(ref),
      editTo: (replacement, tableReplacement) => editFor(ref, replacement, tableReplacement),
    });
  }
  return out;
}

/**
 * Apply edits to a string, descending so earlier offsets stay valid. An edit
 * whose position no longer holds what the cache promised is counted as stale,
 * never guessed at.
 *
 * An edit with a `tableReplacement` uses it when the reference's own line is
 * a table row: after any `>` callout or quote markers it starts with `|`. The
 * cache reports a table inside a callout as a callout, not a table, so the
 * line is the only sure test there.
 */
export function applyEditsToText(
  text: string,
  edits: readonly ReferenceEdit[]
): { text: string; applied: number; stale: number } {
  let next = text;
  let applied = 0;
  let stale = 0;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    if (next.slice(edit.start, edit.end) !== edit.original) {
      stale++;
      continue;
    }
    const replacement = edit.tableReplacement !== undefined && isTableRowAt(next, edit.start)
      ? edit.tableReplacement
      : edit.replacement;
    next = next.slice(0, edit.start) + replacement + next.slice(edit.end);
    applied++;
  }
  return { text: next, applied, stale };
}

const QUOTE_PREFIX_RE = /^(?:[ \t]*>)+/;
/** A table's delimiter row, with or without outer pipes: `|---|:-:|` or `--- | ---`. */
const DELIMITER_ROW_RE = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*\|/;

function isTableRowAt(text: string, offset: number): boolean {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  if (/^(?:[ \t]*>)*[ \t]*\|/.test(text.slice(lineStart, offset))) return true;
  // In a quote or callout a table may be written without outer pipes. The
  // line is a row then when it has a pipe and its quote block has a
  // delimiter row.
  const lineEnd = text.indexOf('\n', offset);
  const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
  if (!QUOTE_PREFIX_RE.test(line) || !line.includes('|')) return false;
  const lines = text.split('\n');
  const at = text.slice(0, lineStart).split('\n').length - 1;
  const inBlock = (i: number): boolean => i >= 0 && i < lines.length && QUOTE_PREFIX_RE.test(lines[i]);
  let first = at;
  while (inBlock(first - 1)) first--;
  for (let i = first; inBlock(i); i++) {
    if (DELIMITER_ROW_RE.test(lines[i].replace(QUOTE_PREFIX_RE, ''))) return true;
  }
  return false;
}

/** A reference somewhere in the vault that resolves to one of the pages asked about. */
interface ResolvedReference {
  /** The file the reference is written in. */
  file: RetargetFile;
  ref: RetargetReference;
  /** The page it resolves to — one of the targets. */
  dest: RetargetFile;
  /** The link's destination without its `#subpath`. */
  linkpath: string;
  /** The `#subpath`, or the empty string. */
  subpath: string;
  /** The reference sits in a table row. */
  inTable: boolean;
}

/**
 * Every reference in the vault that resolves to one of `targets`, target files
 * themselves excluded — their own links are about to disappear with them.
 *
 * This is the half both callers share, and the half that carries the module's
 * first property: resolve before replacing. A bare `[[Foo]]` is not evidence
 * that a particular page is meant, so every candidate goes through the app's
 * own resolver and only a link that actually lands on a target is handed back.
 */
function collectResolvingReferences(
  deps: RetargetDeps,
  targets: ReadonlySet<string>,
  skipPaths?: ReadonlySet<string>
): ResolvedReference[] {
  const found: ResolvedReference[] = [];
  if (targets.size === 0) return found;

  for (const file of deps.vault.getMarkdownFiles()) {
    if (targets.has(file.path)) continue;
    if (skipPaths?.has(file.path)) continue;

    const cache = deps.metadataCache.getFileCache(file);
    // BODY LINKS ONLY, and #835 is the decision that keeps it that way.
    //
    // Obsidian keeps frontmatter links in a third array, `frontmatterLinks`. A
    // `sources:` entry that resolves to a page this merge deletes is therefore
    // not retargeted here. It survives the delete. That is deliberate, and
    // #386 scoped the pass this way before #590 recorded the reason.
    //
    // `sources:` is the ATTRIBUTION surface — which source note produced this
    // page — and #729's provenance work reads it. Rewriting an entry during a
    // merge would change a provenance record, not a link.
    //
    // Reconsidering it in 2026-10-24 found a second reason. Measured on three
    // vaults, 0.2 % to 18.5 % of `sources:` entries name an entity or concept
    // rather than a source note, and the samples read like
    // `concepts/addcommand.md -> concepts/registerview`. Those records were
    // wrong when they were written. Retargeting them would keep the wrong
    // record and make it look maintained.
    //
    // The cost of not retargeting is a leftover dead link, and that cost is
    // paid visibly: `scanDeadLinks` runs its regex over the whole file,
    // frontmatter included, so the leftover entry is reported like any other.
    // `scanners.test.ts` pins that, because it is now the justification for
    // this decision rather than an incidental property.
    const references = [...(cache?.links ?? []), ...(cache?.embeds ?? [])];
    if (references.length === 0 || !cache) continue;
    const inTable = tableTest(cache);

    for (const ref of references) {
      const hashIndex = ref.link.indexOf('#');
      const linkpath = hashIndex >= 0 ? ref.link.slice(0, hashIndex) : ref.link;
      const subpath = hashIndex >= 0 ? ref.link.slice(hashIndex) : '';
      // `[[#Heading]]` addresses the current file and has no linkpath.
      if (!linkpath) continue;

      const dest = deps.metadataCache.getFirstLinkpathDest(linkpath, file.path);
      if (!dest || !targets.has(dest.path)) continue;

      found.push({ file, ref, dest, linkpath, subpath, inTable: inTable(ref) });
    }
  }

  return found;
}

/** The edit that puts `replacement` where `ref` stands. */
function editFor(ref: RetargetReference, replacement: string, tableReplacement?: string): ReferenceEdit {
  return {
    start: ref.position.start.offset,
    end: ref.position.end.offset,
    original: ref.original,
    replacement,
    ...(tableReplacement !== undefined ? { tableReplacement } : {}),
  };
}

/** An edit together with the file it belongs to. */
export interface FileEdit {
  file: RetargetFile;
  edit: ReferenceEdit;
}

/**
 * Apply edits, one `vault.process` call per file so several edits in the same
 * note land in one pass and keep each other's offsets valid.
 */
async function applyFileEdits(
  deps: RetargetDeps,
  edits: readonly FileEdit[]
): Promise<{
  filesChanged: number;
  linksWritten: number;
  stale: number;
  /** The first write that threw; the pass stopped there. `notReached` counts the edits left. */
  failure: { error: unknown; notReached: number } | null;
}> {
  const byFile = new Map<string, { file: RetargetFile; edits: ReferenceEdit[] }>();
  for (const { file, edit } of edits) {
    const entry = byFile.get(file.path);
    if (entry) entry.edits.push(edit);
    else byFile.set(file.path, { file, edits: [edit] });
  }

  let filesChanged = 0;
  let linksWritten = 0;
  let stale = 0;
  let done = 0;
  for (const entry of byFile.values()) {
    let applied: { applied: number; stale: number };
    try {
      applied = await applyEdits(deps, entry.file, entry.edits);
    } catch (error) {
      return { filesChanged, linksWritten, stale, failure: { error, notReached: edits.length - done } };
    }
    done += entry.edits.length;
    stale += applied.stale;
    if (applied.applied > 0) {
      filesChanged++;
      linksWritten += applied.applied;
    }
  }
  return { filesChanged, linksWritten, stale, failure: null };
}

/** One in-place replacement of a reference, at the offsets the cache reported. */
export interface ReferenceEdit {
  start: number;
  end: number;
  original: string;
  replacement: string;
  /** Used instead of `replacement` when the reference's line is a table row (see `applyEditsToText`). */
  tableReplacement?: string;
}

/**
 * Apply the edits to one file through `vault.process`, descending so an
 * earlier edit's offsets stay valid. The cache can lag the file, and splicing
 * on a stale offset would corrupt the note — a position that no longer holds
 * what the cache promised is counted, never guessed at.
 */
async function applyEdits(
  deps: RetargetDeps,
  file: RetargetFile,
  edits: ReferenceEdit[]
): Promise<{ applied: number; stale: number }> {
  let applied = 0;
  let stale = 0;
  await deps.vault.process(file, data => {
    const result = applyEditsToText(data, edits);
    applied = result.applied;
    stale = result.stale;
    return result.text;
  });
  return { applied, stale };
}

export interface PlannedRestore {
  /** The page whose deletion makes this edit due. */
  targetPath: string;
  file: RetargetFile;
  edit: ReferenceEdit;
}

export interface RestorePlan {
  /** One entry per reference that can be handed its name back. */
  restores: PlannedRestore[];
  /**
   * References resolving to one of the targets that were left as written: one
   * without display text carries no name to restore, one with a `#subpath`
   * addressed a heading of the page that is going, and a display text carrying
   * link syntax of its own cannot become a target. All stay dead.
   */
  left: number;
}

export interface ApplyRestoreResult {
  /** Files whose content was rewritten. */
  filesChanged: number;
  /** References whose display text became the link target again. */
  linksRestored: number;
  /** As in `RetargetResult`: cached position no longer matched the file. */
  stale: number;
}

/**
 * Plan the counterpart to `retargetLinksToPage`, for deletions with no
 * successor page to point at: give every link that resolves to one of
 * `targetPaths` its display text back as the target, so
 * `[[entities/Vitamin-B12|Vitamin B12]]` becomes `[[Vitamin B12]]`.
 *
 * Fix Dead Links creates a placeholder page and repoints the referring link at
 * it, carrying the author's name over as display text. When Delete Empty Stubs
 * collects that placeholder again, this puts the link back the way it was
 * written instead of leaving a folder-typed path to a file that is gone.
 *
 * Planning and applying are separate because the two halves have opposite
 * timing constraints. Resolving needs the pages to still exist — after the
 * delete, `getFirstLinkpathDest` cannot confirm that a link ever pointed at
 * them. Writing must not happen until the delete has actually succeeded, or a
 * failed delete leaves the links pointing away from a page that is still
 * there. So: plan, delete, then apply what the delete made due.
 *
 * One pass over the vault for all targets, not one pass each: a note that
 * references two collected stubs is rewritten once, with both edits applied
 * together. Rewriting it twice would shift the offsets of the second set under
 * a metadata cache that has not re-indexed yet, and the stale guard would drop
 * exactly the links this exists to save.
 *
 * The restored link is the one its author wrote, so it resolves exactly as it
 * did before Fix Dead Links ran — to nothing, or to a page of that name that
 * has since appeared. That is the same outcome as never having run the action,
 * which is the point; this heals nothing on its own.
 */
export function planDisplayNameRestores(
  deps: RetargetDeps,
  targetPaths: ReadonlySet<string>
): RestorePlan {
  const plan: RestorePlan = { restores: [], left: 0 };

  for (const found of collectResolvingReferences(deps, targetPaths)) {
    const name = restorableName(found.ref, found.subpath !== '');
    if (!name) {
      plan.left++;
      continue;
    }

    const replacement = `${found.ref.original.startsWith('!') ? '!' : ''}[[${name}]]`;
    if (replacement === found.ref.original) continue;

    plan.restores.push({
      targetPath: found.dest.path,
      file: found.file,
      edit: editFor(found.ref, replacement),
    });
  }

  return plan;
}

/**
 * Apply the planned restores, one `vault.process` call per file so several
 * edits in the same note land in one pass and keep each other's offsets valid.
 */
export async function applyRestorePlan(
  deps: RetargetDeps,
  restores: readonly PlannedRestore[]
): Promise<ApplyRestoreResult> {
  const { filesChanged, linksWritten, stale } = await applyFileEdits(deps, restores);
  return { filesChanged, linksRestored: linksWritten, stale };
}

/**
 * The display text of `ref`, if it can stand as a link target on its own, else
 * null. A subpath disqualifies the reference outright — it addressed a heading
 * of the page being deleted. So does a display text carrying link syntax of its
 * own: `[[a|b|c]]` reads as target `b`, alias `c` once rewritten, which is a
 * different link than the one that was there.
 */
function restorableName(ref: RetargetReference, hasSubpath: boolean): string | null {
  if (hasSubpath) return null;
  const pipeIndex = ref.original.indexOf('|');
  if (pipeIndex < 0) return null;
  const name = ref.original.slice(pipeIndex + 1, ref.original.lastIndexOf(']]')).trim();
  if (!name || /[[\]|#]/.test(name)) return null;
  return name;
}
