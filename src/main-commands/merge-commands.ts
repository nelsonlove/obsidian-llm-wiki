// "Merge this page into…" (fork feature): fold the active wiki page into a
// picked one, with a preview before any write and no LLM call.
//
// The work itself is `wiki/manual-merge.ts`. This module picks the target,
// shows the preview, applies the plan, and then updates the index and the log.
// The UI is passed in as callbacks so the flow can be tested without Obsidian.

import { Notice, TFile, stripHeading } from 'obsidian';
import type { Plugin } from 'obsidian';
import { getText } from '../core/i18n';
import { localDateStamp } from '../core/format';
import { getSectionLabels } from '../wiki/system-prompts';
import { applyPageGuard } from '../wiki/page-write-guard';
import {
  planManualMerge,
  applyManualMerge,
  type ManualMergeDeps,
  type ManualMergePlan,
  type ManualMergeResult,
} from '../wiki/manual-merge';
import { MergeError, type MergeFailureCode } from '../wiki/merge-errors';
import { WikiPageSuggestModal, MergePreviewModal } from '../ui/modals/merge-modals';
import type { LLMWikiSettings, WikiPageRef } from '../types';

/** The engine members the merge uses. None of them is an LLM call. */
export interface MergeEngine {
  isIngesting(): boolean;
  isLintRunning(): boolean;
  /** True while "Save to wiki" runs: it reads pages, calls the LLM, then writes them. */
  isSavingConversation(): boolean;
  isMerging(): boolean;
  /** The wiki folder the write gate uses. */
  getWikiFolder(): string;
  /** The write gate's own test for a wiki content page. */
  isWikiContentPage(path: string): boolean;
  /** Run the merge's writes holding the engine's merge lock, which ingest and lint wait for. */
  runMerge<T>(job: () => Promise<T>): Promise<T>;
  /** Register a write made outside the write gate, so the file watcher skips it. */
  notifyExternalWrite(path: string): void;
  getExistingWikiPages(): Promise<WikiPageRef[]>;
  tryReadFile(path: string): Promise<string | null>;
  /** The full write gate, but not stopped by an ingest's cancel. */
  writeMergedPage(path: string, content: string, expected: string): Promise<void>;
  deleteFile(path: string): Promise<void>;
  /** Regenerate the index, keeping the stage a waiting ingest reports. */
  generateIndexForMerge(): Promise<void>;
  logLintFix(operation: string, details: string): Promise<void>;
}

export interface MergeHost {
  settings: LLMWikiSettings;
  wikiEngine: MergeEngine;
  app: Pick<ManualMergeDeps, 'vault' | 'metadataCache'> & {
    /** Open editors; their unsaved text is saved before the merge reads a page. */
    workspace?: { getLeavesOfType(type: string): Array<{ view: unknown }> };
  };
}

export interface MergeUi {
  pickTarget(pages: WikiPageRef[]): Promise<WikiPageRef | null>;
  confirm(plan: ManualMergePlan): Promise<boolean>;
  notice(message: string): void;
}

const fill = (template: string, values: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? String(values[k]) : m));

const shortName = (path: string): string => path.replace(/\.md$/, '');

const isBusy = (engine: MergeEngine): boolean =>
  engine.isIngesting() || engine.isLintRunning() || engine.isSavingConversation() || engine.isMerging();

/** The text that says why a merge cannot run: the links that block it and where they are. */
export function blockedText(lang: string, source: string, count: number, files: readonly string[]): string {
  return fill(getText(lang, 'mergeBlocked'), {
    source: shortName(source),
    count,
    files: files.length > 0 ? files.map(shortName).join(', ') : '—',
  });
}

/** Why this plan cannot run: a block id both pages have, or else the links that block it. */
function planBlockedText(lang: string, plan: ManualMergePlan, count: number, files: readonly string[]): string {
  if (plan.duplicateBlockIds.length > 0) {
    return fill(getText(lang, 'mergeBlockIdClash'), {
      source: shortName(plan.sourcePath),
      target: shortName(plan.targetPath),
      ids: plan.duplicateBlockIds.join(', '),
    });
  }
  return blockedText(lang, plan.sourcePath, count, files);
}

/**
 * The reason a merge step failed, in the user's language. The raw error goes
 * to the developer console only: it can be long, and it is in English.
 */
function reasonText(lang: string, code: MergeFailureCode | undefined, raw: unknown): string {
  console.error('Manual merge:', raw);
  const keys = {
    'changed': 'mergeReasonChanged',
    'still-there': 'mergeReasonStillThere',
    'same-page': 'mergeReasonSamePage',
    'not-found': 'mergeReasonNotFound',
  } as const satisfies Record<MergeFailureCode, string>;
  return getText(lang, code ? keys[code] : 'mergeReasonOther');
}

/** How long to wait for Obsidian to read a saved file again before planning anyway. */
const REINDEX_WAIT_MS = 3000;

type ChangedEvents = {
  on?(name: 'changed', callback: (file: { path: string }) => unknown): unknown;
  offref?(ref: unknown): void;
};

/**
 * Save every open editor that shows one of `paths` and holds text the file
 * does not, so the merge reads what the user sees, then wait for the
 * metadata cache to read the saved file. A clean editor is not saved: a
 * save would only make the cache stale. A view without `save` or
 * `getViewData`, or a save that throws, is skipped, and a wait that runs out
 * lets the merge go on: its own staleness and unchanged-since-preview checks
 * still hold.
 */
async function saveOpenEditors(
  app: MergeHost['app'],
  read: (path: string) => Promise<string | null>,
  paths: readonly string[]
): Promise<void> {
  for (const leaf of app.workspace?.getLeavesOfType('markdown') ?? []) {
    const view = leaf.view as { file?: { path?: string } | null; save?: () => Promise<void>; getViewData?: () => string };
    const path = view.file?.path;
    if (!path || !paths.includes(path) || typeof view.save !== 'function' || typeof view.getViewData !== 'function') continue;
    try {
      if (view.getViewData() === (await read(path))) continue;
      // Listen before the save, so a fast reparse is not missed.
      const reindexed = waitForReindex(app.metadataCache as ChangedEvents, path);
      await view.save();
      await reindexed;
    } catch (err) {
      console.error('Manual merge: could not save an open editor', err);
    }
  }
}

/** Resolves when the cache fires `changed` for `path`, or after REINDEX_WAIT_MS; at once with no events. */
function waitForReindex(cache: ChangedEvents, path: string): Promise<void> {
  if (typeof cache.on !== 'function') return Promise.resolve();
  return new Promise(resolve => {
    let ref: unknown;
    const done = (): void => {
      window.clearTimeout(timer);
      cache.offref?.(ref);
      resolve();
    };
    const timer = window.setTimeout(done, REINDEX_WAIT_MS);
    ref = cache.on?.('changed', file => {
      if (file.path === path) done();
    });
  });
}

/**
 * Write the log line, then regenerate the index. The target is written by
 * now, so each step's failure is logged to the console and does not report
 * the merge as failed, and one failing does not stop the other.
 */
async function recordMerge(engine: MergeEngine, source: string, target: string, result: ManualMergeResult): Promise<void> {
  try {
    await engine.logLintFix('Manual merge', `- ${source} → ${target}: ${result.status}, ` +
      `${result.linksRewritten} link(s) rewritten in ${result.filesChanged} file(s)` +
      (result.stale > 0 ? `, ${result.stale} stale` : '') +
      (result.error ? `, error: ${result.error}` : ''));
  } catch (err) {
    console.error('Manual merge: log update failed', err);
  }
  try {
    await engine.generateIndexForMerge();
  } catch (err) {
    console.error('Manual merge: index update failed', err);
  }
}

/**
 * True when Obsidian's metadata cache has read the file as it is now: its
 * record's mtime equals the file's. The record table is not public API; when
 * it or the file's mtime is missing, the cache is trusted as before.
 */
function cacheIsCurrent(metadataCache: unknown, file: { path: string }): boolean {
  const records = (metadataCache as { fileCache?: Record<string, { mtime?: number } | undefined> }).fileCache;
  const mtime = (file as { stat?: { mtime?: number } }).stat?.mtime;
  if (!records || typeof records !== 'object' || mtime === undefined) return true;
  return records[file.path]?.mtime === mtime;
}


/**
 * Merge the page at `sourcePath` into a page the user picks. Resolves when the
 * flow ends: merged, cancelled, refused or failed. Every outcome is told to the
 * user through `ui.notice`, except a cancel.
 */
export async function mergePageInto(host: MergeHost, sourcePath: string, ui: MergeUi): Promise<void> {
  const lang = host.settings.language;
  const engine = host.wikiEngine;
  if (isBusy(engine)) {
    ui.notice(getText(lang, 'mergeBusy'));
    return;
  }

  const pages = await engine.getExistingWikiPages();
  if (!pages.some(p => p.path === sourcePath)) {
    ui.notice(getText(lang, 'mergeNotWikiPage'));
    return;
  }
  // A source page records where knowledge came from, and other pages name it
  // in `sources:`; it is not merged, either way. The engine's own folder, so
  // this test and the preview's guard agree with the write gate.
  const wikiFolder = engine.getWikiFolder();
  const isSourcePage = (path: string): boolean => path.startsWith(`${wikiFolder}/sources/`);
  if (isSourcePage(sourcePath)) {
    ui.notice(fill(getText(lang, 'mergeSourcesPage'), { page: shortName(sourcePath) }));
    return;
  }
  const candidates = pages.filter(p => p.path !== sourcePath && !isSourcePage(p.path));
  if (candidates.length === 0) {
    ui.notice(getText(lang, 'mergeNoTargets'));
    return;
  }

  const target = await ui.pickTarget(candidates);
  if (!target) return;
  if (isSourcePage(target.path)) {
    ui.notice(fill(getText(lang, 'mergeSourcesPage'), { page: shortName(target.path) }));
    return;
  }

  const deps: ManualMergeDeps = {
    vault: host.app.vault,
    metadataCache: host.app.metadataCache,
    tryReadFile: p => engine.tryReadFile(p),
    createOrUpdateFile: (p, c, expected) => engine.writeMergedPage(p, c, expected),
    deleteFile: p => engine.deleteFile(p),
    beforeWrite: p => { engine.notifyExternalWrite(p); },
    isIndexed: f => cacheIsCurrent(host.app.metadataCache, f),
    // Obsidian's own key for a `#heading` link, so a heading it would take
    // for the new section counts as a collision.
    headingKey: h => stripHeading(h).toLowerCase(),
  };
  const labels = getSectionLabels(host.settings);

  const pair = [sourcePath, target.path];
  const read = (p: string): Promise<string | null> => engine.tryReadFile(p);
  try {
    await saveOpenEditors(host.app, read, pair);
    const plan = await planManualMerge(deps, {
      sourcePath,
      targetPath: target.path,
      labels: {
        relatedEntities: labels.related_entities,
        relatedConcepts: labels.related_concepts,
        mentionsInSource: labels.mentions_in_source,
      },
      today: localDateStamp(),
      wikiFolder,
      // The engine runs this gate on the target when it writes it; running it
      // here too makes the preview show the text that will be written.
      finalize: content => applyPageGuard(content, {
        wikiFolder,
        preserveCase: host.settings.slugCase === 'preserve',
        isWikiContentPage: engine.isWikiContentPage(target.path),
      }).content,
    });
    // A blocked plan is still previewed, with Confirm disabled and the reason.
    if (!(await ui.confirm(plan))) return;
    if (isBusy(engine)) {
      ui.notice(getText(lang, 'mergeBusy'));
      return;
    }

    const source = shortName(sourcePath);
    const targetName = shortName(target.path);
    // The log and the index are written inside the lock, so an ingest that
    // waits for the merge does not race them on log.md, index.md or its stage.
    const result = await engine.runMerge(async () => {
      // Typed while the preview was open: saved now, it fails apply's
      // unchanged-since-preview check instead of being lost.
      await saveOpenEditors(host.app, read, pair);
      const r =await applyManualMerge(deps, plan);
      // Refused before any write: nothing to log or re-index.
      if (r.status !== 'not-merged') await recordMerge(engine, source, targetName, r);
      return r;
    });
    if (result.status === 'not-merged') {
      ui.notice(result.reason === 'changed'
        ? fill(getText(lang, 'mergeLinksChanged'), {
          source, count: result.stale, files: (result.blockedFiles ?? []).map(shortName).join(', ') || '—',
        })
        : planBlockedText(lang, plan, result.stale, result.blockedFiles ?? []));
      return;
    }
    const values = {
      source,
      target: targetName,
      links: result.linksRewritten,
      stale: result.stale,
      error: result.error === undefined ? '' : reasonText(lang, result.errorCode, result.error),
    };
    ui.notice(
      result.status === 'merged' ? fill(getText(lang, 'mergeDone'), values)
        : result.status === 'source-kept'
          ? fill(getText(lang, result.error ? 'mergePartialFailure' : 'mergeSourceKept'), values)
          // The target holds the merged section already: a second merge would add it twice.
          : result.errorCode === 'changed' ? fill(getText(lang, 'mergeSourceChangedKept'), values)
            : fill(getText(lang, 'mergeSourceNotDeleted'), values)
    );
  } catch (err) {
    ui.notice(fill(getText(lang, 'mergeFailed'), { error: reasonText(lang, err instanceof MergeError ? err.code : undefined, err) }));
  }
}

/**
 * The files the preview lists: the plan's, plus the log and the index that the
 * merge also writes, each once (a note that links the source may be one of them).
 */
export function previewFiles(filesToChange: readonly string[], wikiFolder: string): string[] {
  return [...new Set([...filesToChange, `${wikiFolder}/log.md`, `${wikiFolder}/index.md`])];
}

/** The host `registerMergeCommand` needs: a plugin with the merge host's members. */
export type MergeCommandHost = Plugin & {
  settings: LLMWikiSettings;
  wikiEngine: MergeEngine;
};

export function registerMergeCommand(plugin: MergeCommandHost): void {
  const lang = plugin.settings.language;
  plugin.addCommand({
    id: 'merge-page-into',
    name: getText(lang, 'cmdMergePageInto'),
    checkCallback: (checking: boolean) => {
      const file = plugin.app.workspace.getActiveFile();
      if (!(file instanceof TFile) || file.extension !== 'md') return false;
      if (!checking) void mergePageInto(plugin, file.path, obsidianMergeUi(plugin));
      return true;
    },
  });
}

function obsidianMergeUi(plugin: MergeCommandHost): MergeUi {
  const lang = plugin.settings.language;
  return {
    pickTarget: pages => new Promise(resolve => {
      new WikiPageSuggestModal(plugin.app, pages, getText(lang, 'mergePickTarget'), resolve).open();
    }),
    confirm: mergePlan => new Promise(resolve => {
      const plan = { ...mergePlan, filesToChange: previewFiles(mergePlan.filesToChange, plugin.wikiEngine.getWikiFolder()) };
      const values = {
        source: shortName(plan.sourcePath),
        target: shortName(plan.targetPath),
        section: plan.sectionName,
        count: plan.filesToChange.length,
      };
      new MergePreviewModal(plugin.app, plan, {
        title: fill(getText(lang, 'mergePreviewTitle'), values),
        section: fill(getText(lang, 'mergePreviewSection'), values),
        collision: fill(getText(lang, 'mergePreviewCollision'), values),
        dropped: getText(lang, 'mergePreviewDropped'),
        files: fill(getText(lang, 'mergePreviewFiles'), values),
        trash: fill(getText(lang, 'mergePreviewTrash'), values),
        content: fill(getText(lang, 'mergePreviewContent'), values),
        confirm: getText(lang, 'mergeConfirm'),
        cancel: getText(lang, 'cancelButton'),
        blocked: plan.blockedLinks > 0
          ? planBlockedText(lang, plan, plan.blockedLinks, plan.blockedFiles)
          : undefined,
      }, resolve).open();
    }),
    notice: message => { new Notice(message); },
  };
}
