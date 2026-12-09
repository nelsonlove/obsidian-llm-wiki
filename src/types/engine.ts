/**
 * The dependency bundle handed to every engine sub-module.
 *
 * Split out of `types.ts` by #929. The functions on it return the latest
 * state at call time rather than a snapshot at construction time, on purpose:
 * the LLM client can change when the user edits settings without a restart.
 */
import type { App } from 'obsidian';
import type { ExtractionGranularity } from '../constants';
import type { ContradictionInfo, IngestReport, PageMove } from './ingest';
import type { LLMClient } from './llm';
import type { LLMWikiSettings } from './settings';
import type { WikiPageRef } from './write';
// EngineContext — shared dependencies injected into sub-modules.
// Functions (getClient, tryReadFile) return the latest state at call time,
// not a snapshot at construction time. This is intentional: the LLM client
// can change when the user updates settings without restarting the plugin.
//
// Core (required by all sub-modules):
//   getClient — runtime accessor for LLM client, reflects settings changes
//   getExistingWikiPages — reads frontmatter from all wiki/*.md files
//   createOrUpdateFile — the write gate: pageGuard + rawWrite + notify
// Integration (consumed by auto-maintain and ingestion pipeline):
//   onFileWrite — notifies file watcher of writes for change detection
//   onProgress / onDone — ingestion progress → UI modal
export interface EngineContext {
  app: App;
  settings: LLMWikiSettings;
  /**
   * The granularity this run resolved to (#168), or undefined before a run
   * starts. Readers that charge a budget by granularity use this rather than
   * `settings.extractionGranularity`, so a folder ingest is priced by the folder
   * setting and a single-file ingest by its own.
   */
  granularity?: ExtractionGranularity;
  getClient: () => LLMClient | null;
  /**
   * The legacy shorthand: the full gate (`FULL_WRITE_INTENT`). Its meaning is
   * frozen so the call sites that predate `WriteIntent` keep behaving exactly as
   * they did. A caller that wants a subset declares it through
   * `WikiEngine.writeFileWithIntent` instead (Issue #603 slice 3).
   */
  createOrUpdateFile: (path: string, content: string) => Promise<void>;
  tryReadFile: (path: string) => Promise<string | null>;
  deleteFile: (path: string) => Promise<void>;
  buildSystemPrompt: (task: string) => Promise<string | undefined>;
  getSectionLabels: () => Record<string, string>;
  getExistingWikiPages: () => Promise<WikiPageRef[]>;
  getSchemaContext: (task: string) => Promise<string | undefined>;
  getAbortSignal?: () => AbortSignal | undefined;
  /**
   * SubtleCrypto from Obsidian's popout-window-aware `activeWindow.crypto`.
   * Used by the PDF cache to derive a content-addressed key without
   * accessing the bare `window` global (CLAUDE.md `obsidianmd/no-global-this`).
   * Undefined only in tests that don't stub SubtleCrypto.
   */
  subtle?: SubtleCrypto;
  onFileWrite?: (path: string) => void;
  /**
   * Fired for every contradiction the merge triage records against an
   * existing page (item-level `kind: 'contradictory'` and the page-level
   * `strategy: 'contradictory'`). Without this callback the records are
   * invisible to the ingest log and the report count.
   */
  onContradiction?: (contradiction: ContradictionInfo) => void;
  /**
   * Fired when a classification decision moves an existing page between the
   * entity and concept folders (#677). The move rewrites inbound links in other
   * files, so a run that does it must be able to name it in its log entry —
   * otherwise a note changes and nothing says why.
   */
  onPageMoved?: (move: PageMove) => void;
  /**
   * Fired when the filing step (one wiki across several folders) could not
   * place a new page and used the home folder. The run's log entry names it.
   */
  onFilingFallback?: (fallback: { name: string; reason: string }) => void;
  /**
   * Fired once per source in a run when its `wiki-folder:` value names no
   * wiki folder. The run's log entry lists it under its own label.
   */
  onIgnoredWikiFolder?: (notice: { source: string; value: string }) => void;
  /**
   * "Ask me" filing: show the model's pick with the other wiki folders and
   * return the folder to use, or null to keep the pick.
   */
  confirmFiling?: (request: {
    name: string;
    pageType: 'entity' | 'concept';
    summary: string;
    pick: string;
    folders: string[];
    /** The run's abort signal: when it fires the modal closes, pick stands. */
    signal?: AbortSignal;
  }) => Promise<string | null>;
  /** True for a user-started ingest; "ask me" filing is asked only then. */
  isInteractiveRun?: () => boolean;
  /**
   * The filing step's state for the current ingest run
   * (`page-factory/path-resolution.ts` `FilingRunState`): the wiki folders
   * computed once, same-slug claims, and each source's `wiki-folder:`.
   */
  getFilingRun?: () => {
    roots?: Array<{ path: string; home: boolean; description: string; rowId?: string; rowIndex?: number }>;
    claims: Map<string, Promise<string | null>>;
    sourceFolders: Map<string, Promise<string | null>>;
  } | undefined;
  /** The wiki folders as the engine caches them between runs. */
  getWikiRoots?: () => Array<{ path: string; home: boolean; description: string; rowId?: string; rowIndex?: number }>;
  onProgress?: (message: string) => void;
  onDone?: (report: IngestReport) => void;
}
