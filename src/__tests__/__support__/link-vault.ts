// A vault fake with the two things `src/core/link-retarget.ts` depends on and
// the production mock context does not model: a link cache with positions, and
// a linkpath resolver.
//
// The resolver deliberately mirrors Obsidian's own behaviour, because the
// safeguard under test ("only rewrite links that actually resolve to the page
// being deleted") is only meaningful against a realistic resolver:
//
//   * a linkpath may be a full path, a partial path, or a bare basename
//   * frontmatter aliases are NOT consulted — Obsidian's resolver reads its
//     file lookup, not aliases, so a bare link matching only an alias does not
//     resolve
//   * when several files match, the one in the linking file's own folder wins,
//     then the shortest path
//
// Links inside fenced code blocks are not reported, which is also what the real
// metadata cache does — a quoted `[[Foo]]` in documentation is not a link.

import type { EngineContext } from '../../types';

export interface FakeReference {
  link: string;
  original: string;
  position: { start: { offset: number }; end: { offset: number } };
}

export interface FakeSection {
  type: string;
  position: { start: { offset: number }; end: { offset: number } };
}

export interface FakeHeading {
  heading: string;
  level: number;
  position: { start: { line: number }; end: { line: number } };
}

export interface FakeFrontmatterLink {
  key: string;
  link: string;
  original: string;
}

export interface FakeLinkVault {
  vault: {
    /** The `.md` files, as Obsidian's `getMarkdownFiles` lists them (no canvases). */
    getMarkdownFiles(): Array<{ path: string }>;
    /** Every file, canvases and attachments included. */
    getFiles(): Array<{ path: string }>;
    process(file: { path: string }, fn: (data: string) => string): Promise<string>;
  };
  metadataCache: {
    getFileCache(file: { path: string }): {
      links?: FakeReference[];
      embeds?: FakeReference[];
      sections?: FakeSection[];
      headings?: FakeHeading[];
      frontmatterLinks?: FakeFrontmatterLink[];
      blocks?: Record<string, { id: string }>;
    } | null;
    getFirstLinkpathDest(linkpath: string, sourcePath: string): { path: string } | null;
  };
  read(path: string): string;
  write(path: string, content: string): void;
  /**
   * Remove a file. Added so the fake can be as faithful as production here: it used
   * to record a delete without performing one, which made a caller that read the
   * path back afterwards see the file still present and was the reason a read-back
   * check could not be written for #825.
   */
  remove(path: string): void;
  /**
   * Make the cache of `path` lag its file: from now on the cache reports
   * `cachedContent`, whatever the file holds, until `indexAll` runs.
   */
  staleCache(path: string, cachedContent: string): void;
  indexAll(): void;
  /** False while `staleCache` holds the file: what an mtime check on the real cache tells. */
  isIndexed(file: { path: string }): boolean;
  /** Paths whose content was handed to `vault.process`, in call order. */
  processed: string[];
}

const FENCE = /^\s*(```|~~~)/;

function fencedLineRanges(content: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let offset = 0;
  let openedAt: number | null = null;
  for (const line of content.split('\n')) {
    if (FENCE.test(line)) {
      if (openedAt === null) openedAt = offset;
      else {
        ranges.push([openedAt, offset + line.length]);
        openedAt = null;
      }
    }
    offset += line.length + 1;
  }
  if (openedAt !== null) ranges.push([openedAt, content.length]);
  return ranges;
}

/** The length of a leading `---` frontmatter block (empty, or with spaces after a fence), or 0. */
function frontmatterEnd(content: string): number {
  const m = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(content);
  return m ? m[0].length : 0;
}

/** Block ids as the cache's `blocks` reports them: keyed by the id in lower case. */
function scanBlocks(content: string): Record<string, { id: string }> {
  const out: Record<string, { id: string }> = {};
  for (const m of content.slice(frontmatterEnd(content)).matchAll(/\s\^([A-Za-z0-9-]+)[ \t]*$/gm)) {
    out[m[1].toLowerCase()] = { id: m[1] };
  }
  return out;
}

/**
 * Links in frontmatter properties, as the cache's `frontmatterLinks` reports
 * them: no offsets, a `key` (`up`, or `related.1` for a list entry), the link
 * and its original text.
 */
function scanFrontmatterLinks(content: string): FakeFrontmatterLink[] {
  const end = frontmatterEnd(content);
  if (end === 0) return [];
  const out: FakeFrontmatterLink[] = [];
  let key = '';
  let index = 0;
  for (const line of content.slice(0, end).split('\n').slice(1, -1)) {
    const top = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:/.exec(line);
    if (top) { key = top[1]; index = 0; }
    const isItem = !top && /^\s+-\s/.test(line);
    for (const m of line.matchAll(/\[\[([^\][|#]+)(#[^\][|]*)?(?:\|[^\][]*)?\]\]/g)) {
      out.push({ key: isItem ? `${key}.${index}` : key, link: m[1] + (m[2] ?? ''), original: m[0] });
    }
    if (isItem) index++;
  }
  return out;
}

function scanReferences(content: string): { links: FakeReference[]; embeds: FakeReference[] } {
  const fenced = fencedLineRanges(content);
  // Frontmatter links are not body links: the cache reports them apart.
  const fmEnd = frontmatterEnd(content);
  const inFence = (offset: number): boolean =>
    offset < fmEnd || fenced.some(([start, end]) => offset >= start && offset < end);

  const links: FakeReference[] = [];
  const embeds: FakeReference[] = [];
  const pattern = /(!?)\[\[([^\][]+)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    if (inFence(match.index)) continue;
    const inner = match[2];
    const pipe = inner.indexOf('|');
    // A table row escapes the alias pipe as `\|`; the backslash is not part of the link.
    const link = pipe >= 0 ? inner.slice(0, pipe).replace(/\\$/, '') : inner;
    const reference: FakeReference = {
      link,
      original: match[0],
      position: {
        start: { offset: match.index },
        end: { offset: match.index + match[0].length },
      },
    };
    (match[1] === '!' ? embeds : links).push(reference);
  }

  // Markdown links to a vault file, as the cache reports them: `link` is the
  // URL decoded, `original` the whole `[text](url "title")`. External URLs are not links.
  const mdPattern = /(!?)\[([^\]]*)\]\(([^)\s]+|<[^>]+>)(?:\s+"[^"]*")?\)/g;
  while ((match = mdPattern.exec(content)) !== null) {
    if (inFence(match.index)) continue;
    const url = match[3].replace(/^<|>$/g, '');
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) continue;
    const reference: FakeReference = {
      link: decodeURI(url),
      original: match[0],
      position: {
        start: { offset: match.index },
        end: { offset: match.index + match[0].length },
      },
    };
    (match[1] === '!' ? embeds : links).push(reference);
  }
  const byOffset = (a: FakeReference, b: FakeReference): number => a.position.start.offset - b.position.start.offset;
  return { links: links.sort(byOffset), embeds: embeds.sort(byOffset) };
}

/** Table sections: runs of lines that start with `|`, as the cache's `sections` reports them. */
function scanTables(content: string): FakeSection[] {
  const sections: FakeSection[] = [];
  let offset = 0;
  let open: number | null = null;
  let end = 0;
  for (const line of content.split('\n')) {
    if (/^\s*\|/.test(line)) {
      if (open === null) open = offset;
      end = offset + line.length;
    } else if (open !== null) {
      sections.push({ type: 'table', position: { start: { offset: open }, end: { offset: end } } });
      open = null;
    }
    offset += line.length + 1;
  }
  if (open !== null) sections.push({ type: 'table', position: { start: { offset: open }, end: { offset: end } } });
  return sections;
}

/**
 * Headings as the cache's `headings` reports them, by line: ATX headings (up
 * to three spaces of indent, a closing `#` run taken off) and setext headings
 * (one text line over `===` or `---`). Frontmatter and fenced code are
 * skipped; a fence closes only on its own character, at least as long.
 */
function scanHeadings(content: string): FakeHeading[] {
  const out: FakeHeading[] = [];
  const lines = content.split('\n').map(l => l.replace(/\r$/, ''));
  let i = 0;
  if (lines[0].trimEnd() === '---') {
    const close = lines.findIndex((l, j) => j > 0 && l.trimEnd() === '---');
    if (close > 0) i = close + 1;
  }
  let fence: { char: string; length: number } | null = null;
  for (; i < lines.length; i++) {
    const line = lines[i];
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (f && f[1][0] === fence.char && f[1].length >= fence.length && /^[ \t]*$/.test(line.slice(f[0].length))) fence = null;
      continue;
    }
    if (f) { fence = { char: f[1][0], length: f[1].length }; continue; }
    // A heading inside a quote or a callout is reported too, as a heading of the page.
    const atx = /^(?: {0,3}|(?:[ \t]*>)+[ \t]*)(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (atx) {
      out.push({ heading: (atx[2] ?? '').trim(), level: atx[1].length, position: { start: { line: i }, end: { line: i } } });
      continue;
    }
    const under = /^ {0,3}(=+|-+)[ \t]*$/.exec(lines[i + 1] ?? '');
    if (under && line.trim() !== '' && !/^\s*([-*+>|]|\d+[.)]\s)/.test(line)) {
      out.push({ heading: line.trim(), level: under[1][0] === '=' ? 1 : 2, position: { start: { line: i }, end: { line: i + 1 } } });
      i++;
    }
  }
  return out;
}

export function createFakeLinkVault(initial: Record<string, string>): FakeLinkVault {
  const files = new Map<string, string>(Object.entries(initial));
  const processed: string[] = [];

  const resolve = (linkpath: string, sourcePath: string): { path: string } | null => {
    const wanted = linkpath.replace(/\.md$/, '');
    const sourceFolder = sourcePath.slice(0, sourcePath.lastIndexOf('/') + 1);
    // A relative linkpath (`./a.png`, `../concepts/Foo`) resolves from the
    // linking file's folder only, as Obsidian resolves it.
    if (/^\.\.?\//.test(linkpath)) {
      const parts: string[] = [];
      for (const seg of `${sourceFolder}${wanted}`.split('/')) {
        if (seg === '..') parts.pop();
        else if (seg !== '.' && seg !== '') parts.push(seg);
      }
      const joined = parts.join('/');
      const hit = [...files.keys()].find(p => p === joined || p === `${joined}.md`);
      return hit ? { path: hit } : null;
    }
    const matches = [...files.keys()].filter(path => {
      const withoutExt = path.replace(/\.md$/, '');
      if (withoutExt === wanted) return true;
      if (withoutExt.endsWith(`/${wanted}`)) return true;
      return false;
    });
    if (matches.length === 0) return null;
    matches.sort((a, b) => {
      const exact = (p: string): number => (p.replace(/\.md$/, '') === wanted ? 0 : 1);
      if (exact(a) !== exact(b)) return exact(a) - exact(b);
      const local = (p: string): number => (p.startsWith(sourceFolder) ? 0 : 1);
      if (local(a) !== local(b)) return local(a) - local(b);
      if (a.length !== b.length) return a.length - b.length;
      return a.localeCompare(b);
    });
    return { path: matches[0] };
  };

  const cachedText = new Map<string, string>();

  return {
    vault: {
      getMarkdownFiles: () => [...files.keys()].filter(path => /\.md$/i.test(path)).map(path => ({ path })),
      getFiles: () => [...files.keys()].map(path => ({ path })),
      process: async (file, fn) => {
        processed.push(file.path);
        const next = fn(files.get(file.path) ?? '');
        files.set(file.path, next);
        return next;
      },
    },
    metadataCache: {
      getFileCache: file => {
        if (!files.has(file.path)) return null;
        const content = cachedText.get(file.path) ?? files.get(file.path);
        if (content === undefined) return null;
        return { ...scanReferences(content), sections: scanTables(content), headings: scanHeadings(content), frontmatterLinks: scanFrontmatterLinks(content), blocks: scanBlocks(content) };
      },
      getFirstLinkpathDest: resolve,
    },
    read: path => files.get(path) ?? '',
    write: (path, content) => { files.set(path, content); },
    remove: path => { files.delete(path); },
    staleCache: (path, cachedContent) => { cachedText.set(path, cachedContent); },
    indexAll: () => { cachedText.clear(); },
    isIndexed: file => !cachedText.has(file.path),
    processed,
  };
}

/**
 * EngineContext wrapper over a FakeLinkVault, for tests that drive a
 * lint/wiki module through ctx methods (mergeDuplicatePages and friends).
 * Mirrors what the three merge-duplicates test files used to hand-roll:
 * tryReadFile falls back to the vault fake, createOrUpdateFile writes
 * through, deleteFile pushes into the optional `deleted` capture array.
 */
export function createMergeCtx(
  files: Record<string, string>,
  opts: { captureDeletes?: boolean } = {},
): { ctx: EngineContext; fake: FakeLinkVault; deleted: string[] } {
  const fake = createFakeLinkVault(files);
  const deleted: string[] = [];
  const ctx = {
    app: { vault: fake.vault, metadataCache: fake.metadataCache },
    settings: { wikiFolder: 'wiki', language: 'en' },
    getClient: () => null,
    tryReadFile: async (path: string) => (files[path] === undefined ? fake.read(path) || null : fake.read(path)),
    createOrUpdateFile: async (path: string, content: string) => { fake.write(path, content); },
    deleteFile: async (path: string) => { if (opts.captureDeletes) deleted.push(path); fake.remove(path); },
    getSchemaContext: async () => undefined,
  } as unknown as EngineContext;
  return { ctx, fake, deleted };
}
