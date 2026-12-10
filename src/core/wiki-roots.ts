// One wiki across several folders.
//
// The home folder (`settings.wikiFolder`) is always the first wiki folder
// ("root"). It alone holds index.md, log.md, schema/, contradictions/ and
// sources/. The rows in `settings.wikiFolderRows` add more roots, and each
// root keeps its own `entities/` and `concepts/` subfolders.
//
// Every reader of wiki pages reads all roots, so the roots form one wiki:
// a page in one root is found, deduplicated and linked from every root.
// Only the place where a NEW page is written changes per page.
//
// Rules for which folders count as roots:
//   - the home folder first; nothing inside it and none of its parents;
//   - rows in order; the first row that claims a folder wins;
//   - a folder inside an accepted root is not a root (no page is counted twice);
//   - a folder with a reserved segment (entities, concepts, sources, schema,
//     contradictions) is not a root;
//   - the config folder is not a root;
//   - a `folder` row counts even when its folder does not exist yet;
//   - a `glob` or `regex` row matches only folders that exist, tested against
//     the whole folder path.
//
// Pure apart from `getWikiRoots`, which reads the folder list from the vault.

import type { WikiFolderRow } from '../types';

export const RESERVED_WIKI_SUBFOLDERS: readonly string[] = [
  'entities', 'concepts', 'sources', 'schema', 'contradictions',
];

export interface WikiRoot {
  /** Vault path of the root folder, without a trailing slash. */
  path: string;
  /** True for the home folder. */
  home: boolean;
  /** The user's description, '' when none. */
  description: string;
  /** The row that added this root (absent for the home folder). */
  rowId?: string;
  rowIndex?: number;
}

export type CompiledWikiFolderRow =
  | { ok: true; test: (folderPath: string) => boolean }
  | { ok: false; error: string };

/** Trim, drop leading and trailing slashes. */
export function normalizeFolderPath(p: string): string {
  return p.trim().replace(/^\/+/, '').replace(/\/+$/, '');
}

const REGEX_META = /[\\^$.*+?()[\]{}|]/;

/**
 * Turn a glob into an anchored regular expression.
 * `*` matches inside one path segment, `**` matches across segments,
 * a `**` followed by a slash also matches zero segments, and `?` matches one character that is
 * not a slash. Every other character is literal.
 */
export function globToRegExp(glob: string): RegExp {
  const g = normalizeFolderPath(glob);
  let out = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (REGEX_META.test(c)) {
      out += `\\${c}`;
    } else {
      out += c;
    }
  }
  return new RegExp(`^${out}$`);
}

/** Compile one row. An invalid row reports its error and matches nothing. */
export function compileWikiFolderRow(row: WikiFolderRow): CompiledWikiFolderRow {
  const raw = typeof row.value === 'string' ? row.value : '';
  // Whitespace or slashes alone name no folder, whatever the row type.
  if (normalizeFolderPath(raw).length === 0) return { ok: false, error: 'empty' };
  if (row.type === 'folder') {
    const target = normalizeFolderPath(raw);
    return { ok: true, test: p => normalizeFolderPath(p) === target };
  }
  if (row.type === 'glob') {
    const re = globToRegExp(raw);
    return { ok: true, test: p => re.test(normalizeFolderPath(p)) };
  }
  if (row.type === 'regex') {
    try {
      // Compile the value alone first: an unbalanced `)` that would close the
      // anchor group (`music)|(.*`) is refused here, not wrapped into a pattern
      // that matches every folder. The whole path must then be the match.
      new RegExp(raw.trim());
      const re = new RegExp(`^(?:${raw.trim()})$`);
      return {
        ok: true,
        test: p => {
          const path = normalizeFolderPath(p);
          const m = re.exec(path);
          return m !== null && m.index === 0 && m[0] === path;
        },
      };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }
  return { ok: false, error: `unknown row type` };
}

/** True when `inner` is `outer` or a folder inside it. */
function isAtOrUnder(inner: string, outer: string): boolean {
  return inner === outer || inner.startsWith(`${outer}/`);
}

function hasReservedSegment(path: string): boolean {
  return path.split('/').some(seg => RESERVED_WIKI_SUBFOLDERS.includes(seg));
}

/**
 * Why a folder a row matched is not a wiki folder: it is in the config
 * folder, it has a reserved segment, it is the home folder, inside it or a
 * parent of it, or it is inside another wiki folder or holds one.
 */
export type RootRefusal = 'config' | 'reserved' | 'home' | 'nested';

/**
 * The roots, home first. Pure: `allFolders` is the vault's folder list.
 * `onRefused` is told each folder a row matched but could not add, and why;
 * a folder that is already a wiki folder by an earlier row is not refused.
 */
export function computeWikiRoots(
  homeFolder: string,
  homeDescription: string,
  rows: readonly WikiFolderRow[] | undefined,
  allFolders: readonly string[],
  configDir?: string,
  onRefused?: (path: string, rowIndex: number, reason: RootRefusal) => void,
): WikiRoot[] {
  const home = normalizeFolderPath(homeFolder);
  const roots: WikiRoot[] = [{ path: home, home: true, description: homeDescription ?? '' }];
  if (!rows || rows.length === 0) return roots;

  const config = configDir ? normalizeFolderPath(configDir) : '';
  const folders = [...new Set(allFolders.map(normalizeFolderPath).filter(p => p.length > 0))].sort();

  const refusalOf = (path: string): RootRefusal | null => {
    if (config && isAtOrUnder(path, config)) return 'config';
    if (hasReservedSegment(path)) return 'reserved';
    // Home: nothing inside it, none of its parents.
    if (home.length > 0 && (isAtOrUnder(path, home) || isAtOrUnder(home, path))) return 'home';
    // Other roots: no nesting either way.
    if (roots.some(r => !r.home && (isAtOrUnder(path, r.path) || isAtOrUnder(r.path, path)))) return 'nested';
    return null;
  };

  // A pattern row matches many folders by design, so its refusals are only
  // the ones the user can act on: a reserved folder (`sources/`, …) and a
  // folder inside or holding a root the same row added are expected and
  // not reported. A folder row names one folder, and hears every reason.
  const worthReporting = (path: string, row: WikiFolderRow, rowIndex: number, refusal: RootRefusal): boolean => {
    if (row.type === 'folder') return true;
    if (refusal === 'reserved') return false;
    if (refusal !== 'nested') return true;
    return roots.some(r => !r.home && r.rowIndex !== rowIndex && (isAtOrUnder(path, r.path) || isAtOrUnder(r.path, path)));
  };

  const accept = (path: string, row: WikiFolderRow, rowIndex: number): void => {
    if (path.length === 0) return;
    const refusal = refusalOf(path);
    if (refusal !== null) {
      if (!roots.some(r => !r.home && r.path === path) && worthReporting(path, row, rowIndex, refusal)) {
        onRefused?.(path, rowIndex, refusal);
      }
      return;
    }
    roots.push({
      path,
      home: false,
      description: typeof row.description === 'string' ? row.description : '',
      rowId: row.id,
      rowIndex,
    });
  };

  rows.forEach((row, rowIndex) => {
    // Rows come from data.json; a malformed entry is skipped, not trusted.
    if (!row) return;
    const compiled = compileWikiFolderRow(row);
    if (!compiled.ok) return;
    if (row.type === 'folder') {
      accept(normalizeFolderPath(row.value), row, rowIndex);
      return;
    }
    for (const f of folders) {
      if (compiled.test(f)) accept(f, row, rowIndex);
    }
  });
  return roots;
}

/** The vault shape `getWikiRoots` reads. `App` satisfies it. */
export interface WikiRootsApp {
  vault: {
    getAllFolders?: (includeRoot?: boolean) => Array<{ path: string }>;
    getMarkdownFiles?: () => Array<{ path: string }>;
    configDir?: string;
  };
}

export interface WikiRootsSettings {
  wikiFolder: string;
  wikiHomeDescription?: string;
  wikiFolderRows?: WikiFolderRow[];
}

/**
 * A copy of each folder row, for the settings tab. `data.json` is not trusted:
 * a value that is not a list reads as no rows, and an entry that is not an
 * object is dropped.
 */
export function copyWikiFolderRows(value: unknown): WikiFolderRow[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((r): r is WikiFolderRow => typeof r === 'object' && r !== null && !Array.isArray(r))
    .map(r => ({ ...r }));
}

/** Every folder in the vault, by `getAllFolders`, or derived from file paths. */
export function listVaultFolders(app: WikiRootsApp): string[] {
  const vault = app.vault;
  if (typeof vault.getAllFolders === 'function') {
    return vault.getAllFolders(false).map(f => f.path);
  }
  const out = new Set<string>();
  const files = typeof vault.getMarkdownFiles === 'function' ? vault.getMarkdownFiles() : [];
  for (const f of files) {
    const parts = f.path.split('/');
    for (let i = 1; i < parts.length; i++) out.add(parts.slice(0, i).join('/'));
  }
  return [...out];
}

/**
 * The roots of the wiki. With no rows this is the home folder alone, and the
 * vault's folder list is not read.
 */
export function getWikiRoots(app: WikiRootsApp, settings: WikiRootsSettings): WikiRoot[] {
  const rows = Array.isArray(settings.wikiFolderRows) ? settings.wikiFolderRows : [];
  if (rows.length === 0) {
    // The value as stored, not normalized: with no rows every caller sees
    // exactly the home folder string it saw before the rows existed.
    return [{ path: settings.wikiFolder, home: true, description: settings.wikiHomeDescription ?? '' }];
  }
  const [home, ...others] = computeWikiRoots(
    settings.wikiFolder ?? '',
    settings.wikiHomeDescription ?? '',
    rows,
    listVaultFolders(app),
    app.vault.configDir,
  );
  // The home folder as stored here too: the rows are checked against its
  // normalized path, but a caller that compares a root with
  // `settings.wikiFolder` must get the same answer with rows and without.
  return [{ ...home, path: settings.wikiFolder ?? '' }, ...others];
}

/** The root paths, home first. */
export function getWikiRootPaths(app: WikiRootsApp, settings: WikiRootsSettings): string[] {
  return getWikiRoots(app, settings).map(r => r.path);
}

/**
 * The folders that hold wiki content, from the root paths (home first): the
 * home folder whole, and only `entities/` and `concepts/` of every other root.
 * A non-home wiki folder is the user's own folder (shape 1): every other note
 * in it is the user's, never indexed, never linted, and still a source. With
 * one root this is that root alone, unchanged.
 */
export function wikiContentFolders(rootPaths: readonly string[]): string[] {
  if (rootPaths.length <= 1) return [...rootPaths];
  const [home, ...others] = rootPaths;
  return [home, ...others.flatMap(r => [`${r}/entities`, `${r}/concepts`])];
}

/**
 * Where a caller may find the wiki folders already computed: the engine's
 * cache (`wikiEngine.getWikiRootPaths`, or a context's `getWikiRoots`), else
 * the settings.
 */
export interface WikiRootsSource {
  app: unknown;
  settings: WikiRootsSettings;
  getWikiRoots?: () => ReadonlyArray<{ path: string }>;
  wikiEngine?: { getWikiRootPaths?: () => string[] };
}

/** The root paths, home first, from the engine's cache when one is given. */
export function heldWikiRootPaths(src: WikiRootsSource): string[] {
  const engine = src.wikiEngine;
  if (engine && typeof engine.getWikiRootPaths === 'function') return engine.getWikiRootPaths();
  if (typeof src.getWikiRoots === 'function') return src.getWikiRoots().map(r => r.path);
  return getWikiRootPaths(src.app as WikiRootsApp, src.settings);
}

/** `wikiContentFolders` of `heldWikiRootPaths`. */
export function heldWikiContentFolders(src: WikiRootsSource): string[] {
  return wikiContentFolders(heldWikiRootPaths(src));
}

/**
 * Where a page planned before filing will be found: the home path when that
 * page exists or no wiki folder holds it, else the first other wiki folder
 * that already holds it. A new page is planned in the home folder; the filing
 * step may still place it elsewhere.
 */
export function plannedPagePath(
  homeFolder: string,
  rootPaths: readonly string[],
  sub: 'entities' | 'concepts',
  slug: string,
  exists: (path: string) => boolean,
): string {
  const home = `${homeFolder}/${sub}/${slug}.md`;
  if (rootPaths.length <= 1 || exists(home)) return home;
  for (const r of rootPaths) {
    if (r === homeFolder) continue;
    const p = `${r}/${sub}/${slug}.md`;
    if (exists(p)) return p;
  }
  return home;
}

/** The root a vault path is inside, or null. */
export function rootOf(path: string, roots: readonly string[]): string | null {
  for (const r of roots) {
    if (r.length > 0 && path.startsWith(`${r}/`)) return r;
  }
  return null;
}

/**
 * The link form of a page: home pages are home-relative (`entities/x`), pages
 * in another root keep their full vault path (`topics/music/entities/x`).
 * The `.md` suffix is dropped.
 *
 * Readers also accept a home page by its full vault path (`wiki/entities/x`),
 * the form a link written by hand may take.
 */
export function wikiRelPath(vaultPath: string, homeFolder: string): string {
  const noExt = vaultPath.endsWith('.md') ? vaultPath.slice(0, -3) : vaultPath;
  return stripHomePrefix(noExt, homeFolder);
}

/**
 * The path without a LEADING home-folder prefix; the extension is kept. A
 * path elsewhere is returned as is: `archive/wiki/x.md` stays whole with the
 * home folder `wiki`, which `path.replace(home + '/', '')` would not do.
 */
export function stripHomePrefix(vaultPath: string, homeFolder: string): string {
  const home = normalizeFolderPath(homeFolder);
  return home.length > 0 && vaultPath.startsWith(`${home}/`) ? vaultPath.slice(home.length + 1) : vaultPath;
}

/**
 * A query answer's links, after the home folder was put in front of each one:
 * the query prompt asks for that prefix on every link, but a page in another
 * wiki folder is linked by its full vault path. `[[wiki/topics/music/entities/x]]`
 * becomes `[[topics/music/entities/x]]`; only that folder's entities/ and
 * concepts/ hold wiki pages. With one wiki folder nothing changes.
 */
export function unprefixOtherRootLinks(content: string, homeFolder: string, otherRoots: readonly string[]): string {
  const home = normalizeFolderPath(homeFolder);
  if (!content || home.length === 0) return content;
  let out = content;
  for (const root of otherRoots) {
    if (root.length === 0) continue;
    for (const sub of ['entities', 'concepts']) {
      out = out.split(`[[${home}/${root}/${sub}/`).join(`[[${root}/${sub}/`);
    }
  }
  return out;
}

/** The inverse of `wikiRelPath`: a link form back to a vault path. */
export function resolveWikiRelPath(rel: string, homeFolder: string, roots: readonly string[]): string {
  const home = normalizeFolderPath(homeFolder);
  if (home.length > 0 && isAtOrUnder(rel, home)) return rel;
  for (const r of roots) {
    if (r !== home && r.length > 0 && isAtOrUnder(rel, r)) return rel;
  }
  return home.length > 0 ? `${home}/${rel}` : rel;
}

export type RowClaim =
  | { kind: 'home' }
  | { kind: 'row'; index: number }
  | { kind: 'reserved' }
  /** A row matches the path (or a parent of it), but that folder is not
   *  added as a wiki folder; `reason` says why. */
  | { kind: 'refused'; index: number; reason: Exclude<RootRefusal, 'reserved'> }
  | { kind: 'none' };

/**
 * Which row claims a folder path, for the "test a folder" box: the row of the
 * root that holds the path, as `computeWikiRoots` decides it (nesting, the
 * config folder and reserved names included). A path inside a root is
 * claimed by the same row. The path and its parents count as folders even
 * before they exist, so a planned folder can be tested.
 */
export function claimingRow(
  homeFolder: string,
  rows: readonly WikiFolderRow[],
  folderPath: string,
  allFolders: readonly string[] = [],
  configDir?: string,
): RowClaim {
  const path = normalizeFolderPath(folderPath);
  if (path.length === 0) return { kind: 'none' };
  const parts = path.split('/');
  const prefixes = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  const refusals: Array<{ path: string; index: number; reason: RootRefusal }> = [];
  const roots = computeWikiRoots(homeFolder, '', rows, [...allFolders, ...prefixes], configDir,
    (p, index, reason) => { refusals.push({ path: p, index, reason }); });
  const root = roots.find(r => r.path.length > 0 && isAtOrUnder(path, r.path));
  if (root?.home) return { kind: 'home' };
  if (root && root.rowIndex !== undefined) return { kind: 'row', index: root.rowIndex };
  if (hasReservedSegment(path)) return { kind: 'reserved' };
  const refused = refusals.find(r => isAtOrUnder(path, r.path) && r.reason !== 'reserved');
  if (refused && refused.reason !== 'reserved') return { kind: 'refused', index: refused.index, reason: refused.reason };
  return { kind: 'none' };
}

export type RowMatchPreview =
  | { ok: true; count: number; sample: string[]; refused: Array<{ path: string; reason: RootRefusal }> }
  | { ok: false; error: string };

/** The roots one row adds, as a count and the first few paths. */
export function rowMatchPreview(
  homeFolder: string,
  rows: readonly WikiFolderRow[],
  index: number,
  allFolders: readonly string[],
  limit = 5,
  configDir?: string,
): RowMatchPreview {
  const row = rows[index];
  if (!row) return { ok: false, error: 'no row' };
  const compiled = compileWikiFolderRow(row);
  if (!compiled.ok) return { ok: false, error: compiled.error };
  const refused: Array<{ path: string; reason: RootRefusal }> = [];
  const roots = computeWikiRoots(homeFolder, '', rows, allFolders, configDir, (path, rowIndex, reason) => {
    if (rowIndex === index) refused.push({ path, reason });
  })
    .filter(r => r.rowIndex === index)
    .map(r => r.path);
  return { ok: true, count: roots.length, sample: roots.slice(0, limit), refused };
}

/**
 * The `entities|concepts/<slug>` pages (without `.md`) that a row's wiki
 * folders hold while home or another wiki folder holds the same: one page
 * name twice, which a home-relative link cannot tell apart. Sorted, each
 * once. Pure: `pagePaths` is the vault's markdown file paths. The row is
 * only warned about, never refused.
 */
export function rowTwinPages(
  homeFolder: string,
  rows: readonly WikiFolderRow[],
  index: number,
  allFolders: readonly string[],
  pagePaths: readonly string[],
  configDir?: string,
): string[] {
  const roots = computeWikiRoots(homeFolder, '', rows, allFolders, configDir);
  const rootPaths = roots.map(r => r.path);
  const mine = new Set(roots.filter(r => r.rowIndex === index).map(r => r.path));
  if (mine.size === 0) return [];
  // For each page name: whether a row folder holds it, and in how many folders.
  const held = new Map<string, { mine: boolean; count: number }>();
  for (const path of pagePaths) {
    const root = rootOf(path, rootPaths);
    if (root === null) continue;
    const rel = path.slice(root.length + 1);
    if (!/^(entities|concepts)\/[^/]+\.md$/.test(rel)) continue;
    const name = rel.slice(0, -3);
    const entry = held.get(name) ?? { mine: false, count: 0 };
    entry.count += 1;
    if (mine.has(root)) entry.mine = true;
    held.set(name, entry);
  }
  return [...held].filter(([, e]) => e.mine && e.count > 1).map(([name]) => name).sort();
}
