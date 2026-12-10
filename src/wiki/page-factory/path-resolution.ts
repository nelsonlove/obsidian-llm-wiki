// page-factory/path-resolution.ts — resolve the file path for a new entity/
// concept page and build the LLM candidate list shown to dedup prompts.
//
// Extracted from the original page-factory.ts god-class so the slug-vs-LLM
// resolution logic and the LLM candidate-list shape are independently
// testable.
//
// Behavior (v1.24.1 Phase 2 refactor — preserved verbatim):
//   - resolvePagePath: exact-slug fast path → ConflictResolver (same-type
//     slug/alias match) → LLM semantic dedup fallback. Issue #472 both ways:
//     the opposite folder never decides deterministically — in neither
//     direction. A cross-folder slug/alias hit routes the resolution through
//     the semantic dedup call with that page in the candidate list: merging on
//     it blindly mistakes a shared designator for a shared referent (the KHK
//     case), ignoring it blindly mints a twin page whenever the extraction
//     types the same referent differently across notes (measured: 18 twin
//     pairs in one 83-note batch, every one the same referent).
//   - buildPagesListForPrompt: filters out sources/ by default (#234) and
//     polluted basenames (L2); caps at MAX_PAGES=50 with entity/concept
//     bias based on includePaths; emits a "(truncated)" suffix when the cap
//     fires; optionally appends includePaths that aren't already in the
//     list.

import { MIN_DEDUP_NAME_LENGTH, WIKI_SUBFOLDERS, TOKENS_DEDUP_RESOLUTION, DEDUP_CANDIDATE_TOP_K } from '../../constants';
import { slugify } from '../../core/slug';
import { ConflictResolver } from '../../core/conflict-resolver';
import { selectCandidateWindow } from '../../core/candidate-window';
import { PROMPTS } from '../../prompts';
import { parseJsonResult } from '../../core/json';
import { normalizeLLMPath } from '../../core/prompt-builders';
import { renderTemplate } from '../../core/template-renderer';
import { resolveModelForTask } from '../../core/model-resolver';
import { appendAliases, aliasClaimsFromPages, type AliasesContext } from './aliases';
import { parseFrontmatter } from '../../core/frontmatter';
import { PathResolutionLLMSchema, PathResolutionWithFolderLLMSchema } from '../../llm-sdk/output-schemas';
import { getWikiRoots, normalizeFolderPath, rootOf, type WikiRoot, type WikiRootsApp } from '../../core/wiki-roots';
import { callLlm, type LlmCallArgs, type LlmMessageArgs } from '../../core/llm-dispatch';
import type { PageMove, WikiPageRef } from '../../types';

/** Page shape consumed by the dedup candidate pre-filter. */
export interface DedupCandidatePage {
  path: string;
  title: string;
  aliases?: string[];
  /** The page's prose, lower-cased — ranks the window by what the page says. */
  text?: string;
}

/**
 * Pre-filter the same-type page list before it is rendered into the
 * semantic dedup prompt: the top-K of the shared candidate window
 * (`core/candidate-window.ts`), ranked on title, aliases AND the page's own
 * prose against the candidate's name and summary.
 *
 * This used to fall back to the FULL same-type list whenever the name shared
 * no token with any title — "recall over cost", on the reasoning that a
 * missed duplicate becomes a duplicate page. Measured, the fallback fired on
 * 61 % of entity candidates (41 % of concepts) at ~40K prompt tokens each,
 * and the model found a synonym's target in that list 0 of 18 times while it
 * found the same targets 9 of 9 times in a 30-entry window that contained
 * them. The list held the target; it did not deliver it. The prose signal is
 * what moves the target into the window: 42 % of hidden-alias trials against
 * 25 % for the name gate, and 7 of 10 synonym cases against 2 of 10.
 */
export function selectDedupCandidates(
  name: string,
  summary: string,
  sameTypePages: DedupCandidatePage[],
): DedupCandidatePage[] {
  return selectCandidateWindow({ name, context: summary }, sameTypePages, DEDUP_CANDIDATE_TOP_K);
}

/** Mirrors the subset of PageCreationResult we return. */
export interface ResolvedPathResult {
  path: string | null;
}

/**
 * Minimal context contract required by `resolvePagePath` and
 * `buildPagesListForPrompt`. Production callers pass the real EngineContext;
 * tests inject a mock with the same shape. Accepts the full `LLMWikiSettings`
 * shape (no index signature) since production callers want type-safe access
 * to other settings (provider, model, etc.).
 */
export interface PathResolutionContext extends AliasesContext {
  app: unknown;
  settings: import('../../types').LLMWikiSettings;
  getClient(): {
    // Real parameter types, not `unknown[]`: since #816 turned on
    // `strictFunctionTypes`, a method accepting a specific object no longer stands
    // in for one accepting anything, so the widened form rejected `LLMClient`.
    createMessage: (params: LlmMessageArgs) => Promise<string>;
    // v1.26.3 PATCH Issue #443 expanded scope: typed-output path. Optional
    // so legacy clients (Anthropic/OpenAI/Codex) and test mocks without the
    // method still type-check; the call site falls back to createMessage.
    createMessageWithOutput?: (params: LlmCallArgs) => Promise<{ text: string }>;
  } | null;
  buildSystemPrompt(mode: 'full' | 'compact' | 'merge' | 'index'): Promise<string>;
  /** The wiki page index, through the engine's own held copy (Issue #662). */
  getExistingWikiPages(): Promise<WikiPageRef[]>;
  /** Told when a classification decision moves a page (#677); see
   *  `applyClassificationDecision`. Optional: a caller that keeps no log gets
   *  no report, and that is the only difference. */
  onPageMoved?: (move: PageMove) => void;
  /** Told when the filing step could not place a new page and used the home
   *  folder instead (unknown folder, failed call, no call). For the log. */
  onFilingFallback?: (fallback: FilingFallback) => void;
  /** Told when a source note's `wiki-folder:` value names no wiki folder,
   *  once per source in a run. For the log. */
  onIgnoredWikiFolder?: (notice: { source: string; value: string }) => void;
  /** "Ask me" mode: show the filing pick with the other folders and return
   *  the folder to use, or null to keep the pick. Only called when the
   *  `wikiFilingAskMe` setting is on. */
  confirmFiling?: (request: FilingConfirmRequest) => Promise<string | null>;
  /** True for a user-started ingest. "Ask me" is asked only then, never for
   *  the watcher or auto-maintain. */
  isInteractiveRun?: () => boolean;
  /** The run's abort signal: a cancel closes the "ask me" modal. */
  getAbortSignal?: () => AbortSignal | undefined;
  /** State the filing step keeps for one ingest run; see `FilingRunState`. */
  getFilingRun?: () => FilingRunState | undefined;
  /** The wiki folders as the engine holds them between runs (cached, and
   *  dropped on a settings or folder change). Without it they are computed. */
  getWikiRoots?: () => WikiRoot[];
}

/**
 * What the filing step keeps for one ingest run. The engine makes a fresh one
 * per run; without one every call stands alone.
 */
export interface FilingRunState {
  /** The wiki folders, computed once for the run. */
  roots?: WikiRoot[];
  /** Same-type, same-slug names resolved in this run: the first one's path,
   *  so two pages resolved in parallel do not land in two folders. */
  claims: Map<string, Promise<string | null>>;
  /** The name each claim was first made for, so another spelling reusing
   *  the claim is added to the page as an alias. */
  claimNames?: Map<string, string>;
  /** Aliases from another spelling whose claimed page was not written yet,
   *  by page path; `applyQueuedAliases` adds them once the run's pages are. */
  queuedAliases?: Map<string, string[]>;
  /** The `wiki-folder:` read per source note, read once: the promise is
   *  stored before it settles, so parallel pages share it. */
  sourceFolders: Map<string, Promise<string | null>>;
}

export function createFilingRunState(): FilingRunState {
  return { claims: new Map(), claimNames: new Map(), queuedAliases: new Map(), sourceFolders: new Map() };
}

/**
 * Add the aliases a run queued for pages that were not written when another
 * spelling reused their claim. Called once the run's pages are written
 * (`WikiEngine.repointLinksAfterRun`); the queue is emptied, so a second
 * call adds nothing.
 */
export async function applyQueuedAliases(
  ctx: AliasesContext & Pick<PathResolutionContext, 'getExistingWikiPages'>,
  run: FilingRunState,
): Promise<void> {
  const queued = run.queuedAliases;
  if (!queued || queued.size === 0) return;
  const entries = [...queued];
  queued.clear();
  const pages = await ctx.getExistingWikiPages();
  for (const [path, names] of entries) {
    await appendAliases(ctx, path, names, aliasClaimsFromPages(pages, path));
  }
}

/** A new page the filing step put in the home folder for want of a pick. */
export interface FilingFallback {
  name: string;
  reason: string;
}

/** What "ask me" mode shows: the page, the model's pick and every folder. */
export interface FilingConfirmRequest {
  name: string;
  pageType: 'entity' | 'concept';
  summary: string;
  pick: string;
  folders: string[];
  /** The run's abort signal: when it fires, the modal closes and the pick
   *  stands. */
  signal?: AbortSignal;
}

/** Optional facts about the source note that a filing decision may use. */
export interface FilingSource {
  /** Vault path of the source note; its `wiki-folder:` frontmatter wins. */
  sourcePath?: string;
}

/** Most page titles per folder sent when `wikiFilingSampleTitles` is on. */
const FILING_SAMPLE_TITLES = 5;

/** The `wiki-folder:` value of the source note, when it names a wiki folder. */
async function readFrontmatterFolder(
  ctx: PathResolutionContext,
  sourcePath: string | undefined,
  roots: readonly WikiRoot[],
): Promise<string | null> {
  // Only a markdown note carries frontmatter; a PDF or an image is not read.
  if (!sourcePath || !sourcePath.toLowerCase().endsWith('.md')) return null;
  // The read in flight goes in the run's cache before the await, so pages
  // resolved in parallel share one read, and only the first reports.
  const cache = ctx.getFilingRun?.()?.sourceFolders;
  const cached = cache?.get(sourcePath);
  const pending = cached ?? readWikiFolderValue(ctx, sourcePath);
  if (cached === undefined) cache?.set(sourcePath, pending);
  const raw = await pending;
  if (raw === null) return null;
  const wanted = normalizeFolderPath(raw);
  const found = roots.find(r => normalizeFolderPath(r.path) === wanted)?.path ?? null;
  // A value naming no wiki folder is ignored (the model files the page), and
  // the log says so with the value, so a typo in the note can be found. Once
  // per source: a cached value was reported when it was read.
  if (found === null && cached === undefined) ctx.onIgnoredWikiFolder?.({ source: sourcePath, value: raw });
  return found;
}

/** The raw `wiki-folder:` string of a source note, or null. */
async function readWikiFolderValue(ctx: PathResolutionContext, sourcePath: string): Promise<string | null> {
  const content = await ctx.tryReadFile(sourcePath);
  const value: unknown = content ? parseFrontmatter(content)?.['wiki-folder'] : undefined;
  return typeof value === 'string' ? value : null;
}

/** The folder block for the dedup prompt: each folder's path and description,
 *  and sample titles only when the setting asks for them. */
function renderFolderChoice(
  roots: readonly WikiRoot[],
  pages: readonly WikiPageRef[],
  withTitles: boolean,
): string {
  const lines = roots.map(r => {
    let line = `- folder: ${r.path}`;
    if (r.description.trim().length > 0) line += `\n  description: ${r.description.trim()}`;
    if (withTitles) {
      // Wiki pages only: a source page, or a note of the user's in another
      // wiki folder, is not an example of what the folder files.
      const titles = pages
        .filter(p => p.path.startsWith(`${r.path}/entities/`) || p.path.startsWith(`${r.path}/concepts/`))
        .slice(0, FILING_SAMPLE_TITLES)
        .map(p => p.title);
      if (titles.length > 0) line += `\n  sample titles: ${titles.join(', ')}`;
    }
    return line;
  });
  return renderTemplate(PROMPTS.resolveEntityDedupFolderChoice, { wiki_folders: lines.join('\n') });
}

/** The paths of `rel` (such as `entities/x.md`) that exist in a wiki folder
 *  other than the home folder. */
async function existingInOtherRoots(
  ctx: PathResolutionContext,
  roots: readonly WikiRoot[],
  rel: string,
): Promise<string[]> {
  // The vault's file index answers without a read; a context without one
  // (some tests, a bare caller) reads the file.
  const vault = (ctx.app as { vault?: { getAbstractFileByPath?: (p: string) => unknown } } | null)?.vault;
  const indexed = typeof vault?.getAbstractFileByPath === 'function'
    ? (p: string) => vault.getAbstractFileByPath!(p) != null
    : null;
  const found: string[] = [];
  for (const root of roots) {
    if (root.home) continue;
    const path = `${root.path}/${rel}`;
    const exists = indexed ? indexed(path) : (await ctx.tryReadFile(path)) !== null;
    if (exists) found.push(path);
  }
  return found;
}

/** True when another wiki folder already holds `path`'s `entities|concepts/<slug>`:
 *  a move to `path` would make the same page name in two folders. */
async function heldInAnotherRoot(ctx: PathResolutionContext, roots: readonly WikiRoot[], path: string): Promise<boolean> {
  const own = rootOf(path, roots.map(r => r.path));
  if (own === null) return false;
  const rel = path.slice(own.length + 1);
  for (const root of roots) {
    if (root.path !== own && (await ctx.tryReadFile(`${root.path}/${rel}`)) !== null) return true;
  }
  return false;
}

/** Where a new page goes before the model is asked, and how a fallback to
 *  that place is reported. */
interface FilingPlan {
  /** True when the dedup call also picks the folder. */
  filingByModel: boolean;
  /** The create path: the `wiki-folder:` override's folder, else home. */
  createPath: string;
  /** Return `path`; when it is the create path of a page the model was to
   *  file, tell the log why the home folder was used. */
  fallBack: (path: string, reason: string) => ResolvedPathResult;
}

/** The filing step's steps (1) and (2): a `wiki-folder:` override in the
 *  source note, else the model when there is more than one wiki folder. */
async function planFiling(
  ctx: PathResolutionContext,
  name: string,
  roots: readonly WikiRoot[],
  slugPath: string,
  pathIn: (root: string) => string,
  filingSource: FilingSource | undefined,
): Promise<FilingPlan> {
  const multiRoot = roots.length > 1;
  const overrideRoot = multiRoot ? await readFrontmatterFolder(ctx, filingSource?.sourcePath, roots) : null;
  const filingByModel = multiRoot && overrideRoot === null;
  const createPath = overrideRoot !== null ? pathIn(overrideRoot) : slugPath;
  const fallBack = (path: string, reason: string): ResolvedPathResult => {
    if (filingByModel && path === createPath) ctx.onFilingFallback?.({ name, reason });
    return { path };
  };
  return { filingByModel, createPath, fallBack };
}

/** The filing step's steps (3) to (5) after a no-match reply: take the
 *  model's folder, fall back to home when it names none of the wiki
 *  folders, and in "ask me" mode let the user confirm or change it. */
async function fileByModelPick(
  ctx: PathResolutionContext,
  page: { name: string; pageType: 'entity' | 'concept'; summary: string },
  folder: unknown,
  roots: readonly WikiRoot[],
  pathIn: (root: string) => string,
  plan: FilingPlan,
): Promise<ResolvedPathResult> {
  const wanted = typeof folder === 'string' ? normalizeFolderPath(folder) : null;
  const picked = wanted === null ? undefined : roots.find(r => normalizeFolderPath(r.path) === wanted);
  if (!picked) {
    return plan.fallBack(plan.createPath, `the reply named ${JSON.stringify(folder ?? null)}, which is not a wiki folder`);
  }
  let chosen = picked.path;
  // "Ask me" only for a user-started ingest that is still running: the
  // watcher and auto-maintain run unattended, and a cancelled run keeps the pick.
  const signal = ctx.getAbortSignal?.();
  const aborted = (): boolean => signal?.aborted === true;
  const ask = ctx.settings.wikiFilingAskMe === true && ctx.isInteractiveRun?.() === true && !aborted();
  if (ask && ctx.confirmFiling) {
    const answer = await ctx.confirmFiling({ ...page, pick: chosen, folders: roots.map(r => r.path), signal });
    if (answer !== null && !aborted() && roots.some(r => r.path === answer)) chosen = answer;
  }
  console.debug(`Entity resolution: "${page.name}" filed in ${chosen}`);
  return { path: pathIn(chosen) };
}

/** The last path segment without `.md`, lower-cased. */
function pageKey(path: string): string {
  const last = path.split('/').pop() ?? path;
  return (last.toLowerCase().endsWith('.md') ? last.slice(0, -3) : last).toLowerCase();
}

/**
 * The page a "match" reply names, only when it is a real page: the
 * normalized path is listed, indexed or on disk; else the one listed page
 * with the same file name (a model that put the home prefix on another
 * folder's page); else null, and the reply counts as no match. A merge into
 * a page that does not exist would create it at a made-up path.
 */
async function confirmMatchedPath(
  ctx: PathResolutionContext,
  normalized: string,
  raw: string,
  listed: readonly DedupCandidatePage[],
  allPages: readonly WikiPageRef[],
): Promise<string | null> {
  if (listed.some(p => p.path === normalized) || allPages.some(p => p.path === normalized)) return normalized;
  if ((await ctx.tryReadFile(normalized)) !== null) return normalized;
  const hits = listed.filter(p => pageKey(p.path) === pageKey(raw));
  return hits.length === 1 ? hits[0].path : null;
}

/** Act on a "match" reply: confirm the page, re-decide its classification
 *  when a cross-folder claim routed the call here, and latch the name as an
 *  alias. Null when the named page is not real. */
async function settleMatch(
  ctx: PathResolutionContext,
  name: string,
  result: { path?: string | null; classification?: string },
  roots: readonly WikiRoot[],
  listed: readonly DedupCandidatePage[],
  allPages: readonly WikiPageRef[],
  crossFolder: boolean,
): Promise<ResolvedPathResult | null> {
  const raw = result.path ?? '';
  // A matched page may sit in any wiki folder; its path is kept as is.
  const known = (p: string): boolean => [p, `${p}.md`].some(q => listed.some(x => x.path === q) || allPages.some(x => x.path === q));
  const normalized = normalizeLLMPath(raw, ctx.settings.wikiFolder, roots.map(r => r.path), known);
  const normalizedPath = await confirmMatchedPath(ctx, normalized, raw, listed, allPages);
  if (normalizedPath === null) {
    console.warn(`Entity resolution: "${name}" matched "${raw}", which is not a page — treated as no match`);
    return null;
  }
  console.debug(`Entity resolution: "${name}" matched existing page "${normalizedPath}"`);
  // On a cross-folder-routed match the reply also re-decided the
  // entity/concept classification; act on it (possibly moving the page)
  // before the alias append, which must target the final address.
  let finalPath = normalizedPath;
  if (crossFolder) {
    finalPath = await applyClassificationDecision(ctx, normalizedPath, result.classification, roots);
  }
  // Append the new name as an alias to the existing page to prevent future
  // duplicates — through the same cross-page gate as the deterministic
  // merge (the claims are computed against the pre-move address, the one
  // `allPages` lists).
  await appendAliases(ctx, finalPath, [name], aliasClaimsFromPages(allPages, normalizedPath));
  return { path: finalPath };
}

/** The `existing_pages` block of the dedup prompt. */
function renderDedupPagesList(pages: readonly DedupCandidatePage[]): string {
  return pages
    .map(p => {
      const aliasBlock = p.aliases?.length ? `\n  aliases: ${p.aliases.join(', ')}` : '';
      return `- path: ${p.path}\n  title: ${p.title}${aliasBlock}`;
    })
    .join('\n');
}

/**
 * The pages the lexical dedup window chooses from. Both type folders feed it
 * (#472 both ways): the folder is the extraction's guess, not a property of
 * the referent, so a near-name twin in the opposite folder must be able to
 * reach the model too.
 */
function dedupWindowPages(allPages: readonly WikiPageRef[]): WikiPageRef[] {
  return allPages
    .filter(
      p =>
        p.path.includes(`/${WIKI_SUBFOLDERS.entities}/`) ||
        p.path.includes(`/${WIKI_SUBFOLDERS.concepts}/`),
    )
    .filter(p => {
      // Purge polluted entries from LLM input (L2)
      const bn = p.title || '';
      return !/^(entities|concepts|sources)([^\s\-_a-zA-Z0-9])/.test(bn);
    })
    // Append-only ordering (ctime ascending): pages created during a run
    // join the rendered list at the END, so consecutive dedup calls keep a
    // byte-identical prefix and a local KV prefix cache can reuse it.
    // Alphabetical or vault-iteration order inserts new pages mid-list and
    // re-pays the prefill from the insertion point. Stable sort: pages
    // without ctime keep their relative order.
    .sort((a, b) => (a.ctime ?? 0) - (b.ctime ?? 0));
}

/**
 * Determine the actual file path for a new entity/concept, using slug-based
 * matching first and falling back to LLM semantic resolution.
 *
 * Issue #472 both ways: the opposite folder never decides deterministically.
 * A cross-folder slug/alias claim routes the resolution through the semantic
 * dedup call, which decides identity — and, on a confirmed cross-folder
 * match, re-decides the entity/concept classification against the vault's
 * Classification Rules (see `applyClassificationDecision`).
 */
// #661: the length floor applies to names written in scripts whose letters are
// not words on their own. A two-character Han, Kana or Hangul name is a complete
// word and keeps its model call; a name mixing in anything else is left alone too.
const ALPHABETIC_NAME = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}\p{M}\p{P}\s]+$/u;

export async function resolvePagePath(
  ctx: PathResolutionContext,
  name: string,
  pageType: 'entity' | 'concept',
  summary: string,
  tags?: string[],
  filingSource?: FilingSource,
): Promise<ResolvedPathResult> {
  // One wiki across several folders (`core/wiki-roots.ts`). With one folder
  // `roots` is the home folder alone and nothing below changes. A run
  // computes them once.
  const run = ctx.getFilingRun?.();
  const roots = run?.roots ?? ctx.getWikiRoots?.() ?? getWikiRoots(ctx.app as WikiRootsApp, ctx.settings);
  if (roots.length <= 1) return resolveOnce(ctx, roots, name, pageType, summary, tags, filingSource);
  if (!run) return resolveOnce(ctx, roots, name, pageType, summary, tags, filingSource);

  // Several folders: the page factory resolves pages in parallel, and two
  // names with one slug would each be filed on their own, possibly in two
  // folders. The first one's answer is the answer for the run.
  const key = `${pageType}:${slugify(name, ctx.settings.slugCase === 'preserve').toLowerCase()}`;
  const earlier = run.claims.get(key);
  if (earlier) {
    const path = await earlier;
    if (path !== null) {
      // Another spelling of the same name ("Hi Hat" after "Hi-Hat"): keep it
      // as an alias, as a decided match does. Always queued, and added by
      // `applyQueuedAliases` after the run's writes: the page may not be
      // written yet, or its merge for this run may be in flight, and that
      // write would overwrite an alias added now.
      const first = run.claimNames?.get(key);
      if (first !== undefined && first !== name) {
        run.queuedAliases ??= new Map();
        run.queuedAliases.set(path, [...(run.queuedAliases.get(path) ?? []), name]);
      }
      return { path };
    }
  }
  const result = resolveOnce(ctx, roots, name, pageType, summary, tags, filingSource);
  run.claims.set(key, result.then(r => r.path, () => null));
  run.claimNames?.set(key, name);
  return result;
}

/**
 * Make the folder that holds `path` when the vault does not have it. Used by
 * the classification move; a new page's folder is made by the engine's write
 * (`WikiEngine.rawWrite`), just before the page is created.
 */
async function ensureFolderOf(ctx: PathResolutionContext, path: string): Promise<void> {
  const cut = path.lastIndexOf('/');
  if (cut <= 0) return;
  const folder = path.slice(0, cut);
  const vault = (ctx.app as {
    vault?: { getAbstractFileByPath?: (p: string) => unknown; createFolder?: (p: string) => Promise<unknown> };
  } | null)?.vault;
  if (typeof vault?.createFolder !== 'function') return;
  if (typeof vault.getAbstractFileByPath === 'function' && vault.getAbstractFileByPath(folder) != null) return;
  try {
    await vault.createFolder(folder);
  } catch {
    // Already there: made by a page resolved in parallel, or not yet indexed.
  }
}

async function resolveOnce(
  ctx: PathResolutionContext,
  roots: readonly WikiRoot[],
  name: string,
  pageType: 'entity' | 'concept',
  summary: string,
  tags?: string[],
  filingSource?: FilingSource,
): Promise<ResolvedPathResult> {
  const folder = pageType === 'entity' ? WIKI_SUBFOLDERS.entities : WIKI_SUBFOLDERS.concepts;
  const slug = slugify(name, ctx.settings.slugCase === 'preserve');
  const slugPath = `${ctx.settings.wikiFolder}/${folder}/${slug}.md`;
  const pathIn = (root: string): string => `${root}/${folder}/${slug}.md`;

  // The ambiguous fallback deliberately does NOT latch the designator as an
  // alias on the page it falls back to. The latch is the pre-#446 behaviour of
  // the *decided* merge paths and stays there; on an ambiguous designator it
  // cannot do what it does on a decided match, because ConflictResolver matches
  // over slug keys (`slugMatchKeys`): an alias whose slug the page already
  // carries adds no key, `slugMatches.length > 1` still holds, and the next
  // ingest reaches this same fallback. What it would do is write the designator
  // onto whichever candidate ranked first this time — and onto the next one
  // when the ranking moves — so an unanswered question would spread as a global
  // claim across the candidates. See the ConflictResolver test for the
  // measurement.

  // Fast path: exact slug match (same type folder)
  const existing = await ctx.tryReadFile(slugPath);
  if (existing !== null) {
    // Issue #472: a page in the opposite folder that happens to carry the same
    // letters is a different designator, not a duplicate of this one. It is
    // neither read nor written here — the previous code bridged the two with an
    // alias, which wrote this name into the other type's namespace and made the
    // two pages match each other on every later ingest.
    return { path: slugPath };
  }
  // The same fast path in every other wiki folder: an existing page never moves.
  const [elsewhere] = await existingInOtherRoots(ctx, roots, `${folder}/${slug}.md`);
  if (elsewhere !== undefined) return { path: elsewhere };

  // The filing step: where a NEW page goes. (1) `wiki-folder:` in the source
  // note; (2) with one folder, the home folder and no model involvement;
  // (3) otherwise the model's pick, asked inside the dedup call below;
  // (4) an unknown pick or a failure falls back to the home folder, and the
  // log is told through `onFilingFallback`.
  const plan = await planFiling(ctx, name, roots, slugPath, pathIn, filingSource);
  const { filingByModel, createPath, fallBack } = plan;

  // Issue #446: what this call falls back to when it reaches no decision.
  // `createPath` (create a new page) for the ordinary case; for an ambiguous
  // designator the matching pages demonstrably exist, so a new page is the one
  // answer that is certainly wrong — it is replaced by the top-ranked
  // candidate below, which is also what the pre-#446 code merged into, minus
  // the dependency on vault iteration order.
  let fallbackPath = createPath;

  // Fast path 2 + Slow path: share sameTypePages across slug-match and LLM resolution
  try {
    const allPages = await ctx.getExistingWikiPages();

    // Use ConflictResolver for deterministic slug/alias matching before LLM fallback.
    const resolver = new ConflictResolver(ctx.settings.wikiFolder, allPages);
    const cr = resolver.resolve({ name, slug, pageType, tags });

    // Issue #472 both ways: opposite-folder pages carrying the designator.
    // The resolver reports slug/alias claims from the page index; the direct
    // file probe backstops it for a page created moments ago in this same run
    // that the index may not list yet — the measured twins include pairs born
    // seconds apart from one note.
    const oppositeFolder = pageType === 'entity' ? WIKI_SUBFOLDERS.concepts : WIKI_SUBFOLDERS.entities;
    const oppositeSlugPath = `${ctx.settings.wikiFolder}/${oppositeFolder}/${slug}.md`;
    const crossCandidates: DedupCandidatePage[] = [...(cr.crossFolderCandidates ?? [])];
    if (
      !crossCandidates.some(p => p.path === oppositeSlugPath) &&
      (await ctx.tryReadFile(oppositeSlugPath)) !== null
    ) {
      crossCandidates.push({ path: oppositeSlugPath, title: name });
    }
    // The same probe in every other wiki folder.
    for (const other of await existingInOtherRoots(ctx, roots, `${oppositeFolder}/${slug}.md`)) {
      if (!crossCandidates.some(p => p.path === other)) crossCandidates.push({ path: other, title: name });
    }

    if (cr.action === 'merge') {
      if (crossCandidates.length === 0) {
        // f9a680e's cross-page gate, fed for the first time: `allPages` is
        // already in scope, so the name is only appended when no OTHER page's
        // basename or alias claims it — a duplicated claim would silently merge
        // every future occurrence of the name into whichever page matches first.
        await appendAliases(ctx, cr.targetPath, [name], aliasClaimsFromPages(allPages, cr.targetPath));
        return { path: cr.targetPath };
      }
      // The designator lives in BOTH folders (#472's damaging case): the
      // deterministic same-type match may be about something else entirely, so
      // the question goes to the semantic call with both sides seeded. On
      // no-decision the same-type target stands — that is the pre-existing
      // behaviour, kept so a failure never crosses the folder on its own.
      fallbackPath = cr.targetPath;
      console.debug(
        `Entity resolution: "${name}" matches ${cr.targetPath} but ${crossCandidates[0].path} also carries the designator — routing to semantic dedup`,
      );
    }

    // Issue #446: more than one same-type page carries this designator. The
    // deterministic gate cannot say which one is meant — tags rank the
    // candidates, they never decide identity — so the question goes to the
    // semantic dedup below with the ranked candidates at the head of the
    // list. Before this, `find` returned whichever page the vault happened to
    // yield first and the ambiguity left no trace.
    const ambiguous = cr.action === 'disambiguate' ? cr.candidates ?? [] : [];
    if (ambiguous.length > 0) {
      fallbackPath = cr.targetPath;
      console.debug(`Entity resolution: ${cr.reason}`);
    }

    // Pages that demonstrably carry the designator lead the rendered list:
    // the same-type merge target when a cross-folder claim forced it here,
    // the ranked ambiguous candidates, then the cross-folder claims. For a
    // create-with-cross-claim the fallback stays `slugPath`: only a positive
    // match from the model crosses the folder, a failure to decide creates the
    // page in its own folder where the miss is at least visible as a twin.
    const seeded: DedupCandidatePage[] = [
      ...(cr.action === 'merge' ? allPages.filter(p => p.path === cr.targetPath) : []),
      ...ambiguous,
      ...crossCandidates,
    ].filter((p, i, arr) => arr.findIndex(q => q.path === p.path) === i);

    // #661: no page carries this name and it is too short to infer identity
    // from (see `MIN_DEDUP_NAME_LENGTH`). The deterministic answers are all in
    // `seeded` by now; what would follow is a lexical window and a model call,
    // so the create fallback is taken before either is built.
    if (seeded.length === 0 && ALPHABETIC_NAME.test(name.trim()) && [...name.trim()].length < MIN_DEDUP_NAME_LENGTH) {
      console.debug(
        `Entity resolution: "${name}" is shorter than ${MIN_DEDUP_NAME_LENGTH} code points and no page carries it — creating, not asking the model`,
      );
      return fallBack(fallbackPath, 'name too short for a model call');
    }

    const wikiPages = dedupWindowPages(allPages);

    // Same-type slug/alias match is handled above by ConflictResolver.
    // Remaining path: LLM-based semantic dedup for pages that don't match by slug/alias.

    // With several wiki folders the call also files the page, so an empty
    // candidate list is still worth one call.
    if (wikiPages.length === 0 && seeded.length === 0 && !filingByModel) return { path: fallbackPath };

    const selected = selectDedupCandidates(name, summary, wikiPages);
    // The pages that actually carry the designator lead the list; the lexical
    // pre-filter supplies the rest as context.
    const listed = [...seeded, ...selected.filter(p => !seeded.some(c => c.path === p.path))];
    const pagesList = renderDedupPagesList(listed);

    const client = ctx.getClient();
    if (!client) return fallBack(fallbackPath, 'no LLM client');

    const prompt = renderTemplate(PROMPTS.resolveEntityDedup, {
      wikiFolder: ctx.settings.wikiFolder,
      entity_name: name,
      entity_type: pageType,
      entity_summary: summary.substring(0, 300),
      page_type: pageType,
      existing_pages: pagesList,
      // The filing step adds the folder list and nothing else; with one
      // folder (or a `wiki-folder:` override) this is '' and the prompt is
      // the one-folder prompt byte for byte.
      folder_choice: filingByModel ? renderFolderChoice(roots, allPages, ctx.settings.wikiFilingSampleTitles === true) : '',
    });

    const resolveArgs = {
      task: 'dedup' as const,
      model: resolveModelForTask(ctx.settings, 'ingest'),
      max_tokens: TOKENS_DEDUP_RESOLUTION,
      // Slim selector: the dedup decision is same-type and the matching
      // criteria are fully stated in the user prompt — only the Wiki
      // Structure section is load-bearing here. 'full' (~8.5K chars of
      // templates/naming/maintenance) added pure prefill cost per call.
      system: await ctx.buildSystemPrompt('index'),
      messages: [{ role: 'user' as const, content: prompt }],
      // v1.26.3 PATCH Issue #443 expanded scope: typed-output path.
      // PathResolutionLLMSchema ({match?: boolean, path?: string|null}) on the
      // wire as Tier 0 json_schema — LMStudio accepts, no parse-error fallback
      // to slugPath.
      response_format: {
        type: 'json_object' as const,
        schema: filingByModel ? PathResolutionWithFolderLLMSchema : PathResolutionLLMSchema,
      },
      ...(ctx.settings.disableThinking ? { enableThinking: false } : {}),
    };
    const response = await callLlm(client, resolveArgs);

    const parsed = await parseJsonResult(response);

    if (!parsed.ok) {
      // #407 Stage 1. Until now this path returned `null` and joined the
      // `match === false` branch below, so an unreadable reply was recorded as
      // "no existing page matches" and a new page was written for an entity
      // that may already have one — without leaving a trace, because the
      // `catch` further down only sees thrown errors.
      //
      // The fallback is deliberately unchanged: this function must return a
      // path, and `slugPath` is still it. What changes is that the fallback is
      // now taken as a failure to read the reply, not as an answer to the
      // question. What to do about it beyond reporting — retry on `empty`,
      // surface the uncertainty to the caller — needs a return channel this
      // signature does not have, and is left to the later stages.
      const detail =
        parsed.reason === 'exception'
          ? `exception: ${String(parsed.error)}`
          : `${parsed.reason}, raw length ${parsed.rawLength}`;
      console.error(
        `Entity resolution for "${name}": dedup reply unreadable (${detail}) — using ${fallbackPath}, no match decided`,
      );
      return fallBack(fallbackPath, 'dedup reply unreadable');
    }

    const result = parsed.value as {
      match?: boolean;
      path?: string | null;
      classification?: string;
      folder?: string | null;
    };

    if (result.match && result.path) {
      const matched = await settleMatch(ctx, name, result, roots, listed, allPages, crossCandidates.length > 0);
      if (matched) return matched;
    }

    // No match: a new page. When the model files it, take its folder.
    // Only the plain create path is re-filed; an ambiguous designator's
    // fallback is an existing page and stays where it is.
    if (filingByModel && fallbackPath === createPath) return await fileByModelPick(ctx, { name, pageType, summary }, result.folder, roots, pathIn, plan);
  } catch (error) {
    console.debug(`Entity resolution for "${name}" failed, using ${fallbackPath}:`, error);
    return fallBack(fallbackPath, 'the dedup call failed');
  }

  // Also the `match === false` exit: for an ambiguous designator this is the
  // one place where "neither candidate is it" would create a third page for a
  // name that is already an alias twice, so it resolves to the top-ranked
  // candidate instead. For every other call `fallbackPath` is `slugPath`.
  return { path: fallbackPath };
}

/**
 * #472 both ways, second half: a cross-folder match re-decides the
 * entity/concept classification once. The matched page's folder is the first
 * ingest's draw — made from whatever context that call happened to have, on a
 * page that may have been born from a passing mention — not a fact about the
 * referent. The dedup call answers the classification question against the
 * vault's Classification Rules (delivered via the 'index' schema context)
 * with both summaries in view.
 *
 * Ratchet: the answer is written back as `type_confirmed: true`, so the
 * question is asked at most once per page and the page cannot ping-pong
 * between the folders on later draws. A page already confirmed keeps its
 * address unconditionally.
 *
 * The move goes through `app.fileManager.renameFile`, which rewrites inbound
 * links (Obsidian in production; a CLI host must provide the same contract).
 * Deliberately NOT moved — and marked instead: when the decided folder
 * differs but the target address is occupied (an existing twin: healing that
 * is a merge, not a move) or the host offers no link-safe rename, the page
 * gets `type_conflict: <classification>` in its frontmatter. The conflict is
 * then a greppable artifact for a lint or a later pass, not a log line that
 * scrolled away — and `type_confirmed` stays absent, so the question is
 * re-asked once the obstacle is gone.
 */
async function applyClassificationDecision(
  ctx: PathResolutionContext,
  pagePath: string,
  classification: string | undefined,
  roots: readonly WikiRoot[],
): Promise<string> {
  const content = await ctx.tryReadFile(pagePath);
  if (!content) return pagePath;
  // parseFrontmatter coerces only `reviewed` to a boolean; every other value
  // stays a string, so the ratchet must accept both spellings.
  const fm = parseFrontmatter(content);
  if (fm && (fm.type_confirmed === true || fm.type_confirmed === 'true')) return pagePath;
  if (classification !== 'entity' && classification !== 'concept') return pagePath;

  const decidedFolder =
    classification === 'entity' ? WIKI_SUBFOLDERS.entities : WIKI_SUBFOLDERS.concepts;
  const currentFolder = pagePath.includes(`/${WIKI_SUBFOLDERS.entities}/`)
    ? WIKI_SUBFOLDERS.entities
    : WIKI_SUBFOLDERS.concepts;

  if (decidedFolder === currentFolder) {
    await writeTypeDecision(ctx, pagePath, content, { type: classification, confirmed: true });
    return pagePath;
  }

  const newPath = pagePath.replace(`/${currentFolder}/`, `/${decidedFolder}/`);
  if ((await ctx.tryReadFile(newPath)) !== null || await heldInAnotherRoot(ctx, roots, newPath)) {
    console.debug(
      `Entity resolution: "${pagePath}" is classified as ${classification} but ${newPath} already exists — marking the conflict, leaving both for a merge pass`,
    );
    await writeTypeDecision(ctx, pagePath, content, { conflict: classification });
    return pagePath;
  }

  const app = ctx.app as {
    vault?: { getAbstractFileByPath?: (p: string) => unknown };
    fileManager?: { renameFile?: (file: unknown, newPath: string) => Promise<void> };
  };
  const file = app.vault?.getAbstractFileByPath?.(pagePath);
  const rename = app.fileManager?.renameFile;
  if (!file || !rename) {
    console.debug(
      `Entity resolution: "${pagePath}" is classified as ${classification} but the host offers no link-safe rename — marking the conflict, leaving the page in place`,
    );
    await writeTypeDecision(ctx, pagePath, content, { conflict: classification });
    return pagePath;
  }

  // Another wiki folder may have no concepts/ (or entities/) yet.
  await ensureFolderOf(ctx, newPath);
  await rename.call(app.fileManager, file, newPath);
  // The rename already happened, so the move is a durable change to the vault:
  // report it before any read or write below can fail and swallow it (#677).
  ctx.onPageMoved?.({ from: pagePath, to: newPath, classification });
  const moved = await ctx.tryReadFile(newPath);
  if (moved === null) {
    console.error(
      `Entity resolution: rename of "${pagePath}" to "${newPath}" reported success but the target is unreadable — marking the conflict on the moved page`,
    );
    // `content` was read before the rename and is byte-identical to what the
    // move copied to the new address; reuse it so the marker lands on the moved
    // page instead of silently vanishing with this branch.
    await writeTypeDecision(ctx, newPath, content, { conflict: classification });
    return newPath;
  }
  await writeTypeDecision(ctx, newPath, moved, { type: classification, confirmed: true });
  console.debug(
    `Entity resolution: moved "${pagePath}" → "${newPath}" per classification decision`,
  );
  return newPath;
}

/**
 * Line-based frontmatter update in the appendAliases style: only the named
 * lines change, everything else in the file is untouched. No-op on a page
 * without frontmatter delimiters (corrupt file).
 */
async function writeTypeDecision(
  ctx: PathResolutionContext,
  pagePath: string,
  content: string,
  decision: { type?: 'entity' | 'concept'; confirmed?: boolean; conflict?: 'entity' | 'concept' },
): Promise<void> {
  const lines = content.split('\n');
  if (lines[0]?.trim() !== '---') return;
  const end = lines.indexOf('---', 1);
  if (end === -1) return;

  const upserts: Array<[RegExp, string]> = [];
  if (decision.type) upserts.push([/^type:/, `type: ${decision.type}`]);
  if (decision.confirmed) upserts.push([/^type_confirmed:/, 'type_confirmed: true']);
  if (decision.conflict) upserts.push([/^type_conflict:/, `type_conflict: ${decision.conflict}`]);

  const toInsert: string[] = [];
  for (const [pattern, line] of upserts) {
    let found = false;
    for (let i = 1; i < end; i++) {
      if (pattern.test(lines[i])) {
        lines[i] = line;
        found = true;
        break;
      }
    }
    if (!found) toInsert.push(line);
  }
  lines.splice(end, 0, ...toInsert);
  await ctx.createOrUpdateFile(pagePath, lines.join('\n'));
}
