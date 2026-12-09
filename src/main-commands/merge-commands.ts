// "Merge this page into…" (fork feature): fold the active wiki page into a
// picked one, with a preview before any write and no LLM call.
//
// The work itself is `wiki/manual-merge.ts`. This module picks the target,
// shows the preview, applies the plan, and then updates the index and the log.
// The UI is passed in as callbacks so the flow can be tested without Obsidian.

import { Notice, TFile } from 'obsidian';
import type { Plugin } from 'obsidian';
import { getText } from '../core/i18n';
import { localDateStamp } from '../core/format';
import { getSectionLabels } from '../wiki/system-prompts';
import { planManualMerge, applyManualMerge, type ManualMergeDeps, type ManualMergePlan } from '../wiki/manual-merge';
import { WikiPageSuggestModal, MergePreviewModal } from '../ui/modals/merge-modals';
import type { LLMWikiSettings, WikiPageRef } from '../types';

/** The engine members the merge uses. None of them is an LLM call. */
export interface MergeEngine {
  isIngesting(): boolean;
  isLintRunning(): boolean;
  getExistingWikiPages(): Promise<WikiPageRef[]>;
  tryReadFile(path: string): Promise<string | null>;
  createOrUpdateFile(path: string, content: string): Promise<void>;
  deleteFile(path: string): Promise<void>;
  generateIndexFromEngine(): Promise<void>;
  logLintFix(operation: string, details: string): Promise<void>;
}

export interface MergeHost {
  settings: LLMWikiSettings;
  wikiEngine: MergeEngine;
  app: Pick<ManualMergeDeps, 'vault' | 'metadataCache'>;
}

export interface MergeUi {
  pickTarget(pages: WikiPageRef[]): Promise<WikiPageRef | null>;
  confirm(plan: ManualMergePlan): Promise<boolean>;
  notice(message: string): void;
}

const fill = (template: string, values: Record<string, string | number>): string =>
  template.replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? String(values[k]) : m));

const shortName = (path: string): string => path.replace(/\.md$/, '');

/**
 * Merge the page at `sourcePath` into a page the user picks. Resolves when the
 * flow ends: merged, cancelled, refused or failed. Every outcome is told to the
 * user through `ui.notice`, except a cancel.
 */
export async function mergePageInto(host: MergeHost, sourcePath: string, ui: MergeUi): Promise<void> {
  const lang = host.settings.language;
  const engine = host.wikiEngine;
  if (engine.isIngesting() || engine.isLintRunning()) {
    ui.notice(getText(lang, 'mergeBusy'));
    return;
  }

  const pages = await engine.getExistingWikiPages();
  if (!pages.some(p => p.path === sourcePath)) {
    ui.notice(getText(lang, 'mergeNotWikiPage'));
    return;
  }
  const candidates = pages.filter(p => p.path !== sourcePath);
  if (candidates.length === 0) {
    ui.notice(getText(lang, 'mergeNoTargets'));
    return;
  }

  const target = await ui.pickTarget(candidates);
  if (!target) return;

  const deps: ManualMergeDeps = {
    vault: host.app.vault,
    metadataCache: host.app.metadataCache,
    tryReadFile: p => engine.tryReadFile(p),
    createOrUpdateFile: (p, c) => engine.createOrUpdateFile(p, c),
    deleteFile: p => engine.deleteFile(p),
  };
  const labels = getSectionLabels(host.settings);

  try {
    const plan = await planManualMerge(deps, {
      sourcePath,
      targetPath: target.path,
      labels: {
        relatedEntities: labels.related_entities,
        relatedConcepts: labels.related_concepts,
        mentionsInSource: labels.mentions_in_source,
      },
      today: localDateStamp(),
    });
    if (!(await ui.confirm(plan))) return;
    if (engine.isIngesting() || engine.isLintRunning()) {
      ui.notice(getText(lang, 'mergeBusy'));
      return;
    }

    const result = await applyManualMerge(deps, plan);
    const values = {
      source: shortName(sourcePath),
      target: shortName(target.path),
      links: result.linksRewritten,
      stale: result.stale,
      error: result.error ?? '',
    };
    const message =
      result.status === 'merged' ? fill(getText(lang, 'mergeDone'), values)
        : result.status === 'source-kept'
          ? fill(getText(lang, result.error ? 'mergePartialFailure' : 'mergeSourceKept'), values)
          : fill(getText(lang, 'mergeSourceNotDeleted'), values);

    // The target is written by now; a failed index or log write must not report the merge as failed.
    try {
      await engine.logLintFix('Manual merge', `- ${values.source} → ${values.target}: ${result.status}, ` +
        `${result.linksRewritten} link(s) rewritten in ${result.filesChanged} file(s)` +
        (result.stale > 0 ? `, ${result.stale} stale` : '') +
        (result.error ? `, error: ${result.error}` : ''));
      await engine.generateIndexFromEngine();
    } catch (err) {
      console.error('Manual merge: index or log update failed', err);
    }
    ui.notice(message);
  } catch (err) {
    ui.notice(fill(getText(lang, 'mergeFailed'), { error: err instanceof Error ? err.message : String(err) }));
  }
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
      // The log entry and the index regeneration that follow the merge change two more files.
      const wikiFolder = plugin.settings.wikiFolder || 'wiki';
      const plan = {
        ...mergePlan,
        filesToChange: [...mergePlan.filesToChange, `${wikiFolder}/log.md`, `${wikiFolder}/index.md`],
      };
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
      }, resolve).open();
    }),
    notice: message => { new Notice(message); },
  };
}
