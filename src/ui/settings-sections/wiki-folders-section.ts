/**
 * Wiki folders: one wiki across several folders (`core/wiki-roots.ts`).
 *
 * Rendered in the Wiki tab right under the home "Wiki Folder" field, which is
 * the first wiki folder and cannot be deleted. Prior art for the row shape:
 * the Folder Notes and Auto Note Mover plugins — an ordered list of rows,
 * each a type dropdown, an input, an optional description, then up, down and
 * delete buttons.
 *
 *   - Each row is validated as it is typed; an invalid row shows its error and
 *     matches nothing.
 *   - Under each row: the number of folders it adds, and the first few.
 *   - At the bottom: a "test a folder" box that names the row claiming a path.
 *   - Two filing toggles: "ask me" and "send sample titles".
 *
 * Typing updates only the row's own status line, so the input keeps focus;
 * adding, moving and deleting rows redraw the list. Rows are replaced, never
 * mutated in place, so `tempSettings` never shares an array with
 * `plugin.settings` or `DEFAULT_SETTINGS`.
 */

import { AbstractInputSuggest, App, Setting, TFolder } from 'obsidian';
import type { LLMWikiSettingTab } from '../settings';
import type { WikiFolderRow } from '../../types';
import type { TEXTS } from '../../texts';
import { fillText } from '../../core/i18n';
import {
  claimingRow,
  listVaultFolders,
  rowMatchPreview,
  rowTwinPages,
  type RootRefusal,
  type RowClaim,
} from '../../core/wiki-roots';

/** How many matched folders are listed under a row. */
const PREVIEW_SAMPLE = 3;

type GetText = (key: keyof typeof TEXTS.en) => string;

const REASON_KEYS: Record<RootRefusal, keyof typeof TEXTS.en> = {
  config: 'wikiFoldersReasonConfig',
  reserved: 'wikiFoldersReasonReserved',
  home: 'wikiFoldersReasonHome',
  nested: 'wikiFoldersReasonNested',
};

/** The row status line for folders a row matched but could not add: the
 *  first one with its reason, and how many more. Empty when there are none. */
export function refusedStatusText(getText: GetText, refused: ReadonlyArray<{ path: string; reason: RootRefusal }>): string {
  const [first] = refused;
  if (!first) return '';
  const more = refused.length > 1 ? ` (+${refused.length - 1})` : '';
  return fillText(getText('wikiFoldersRefused'), { path: first.path, reason: getText(REASON_KEYS[first.reason]) }) + more;
}

/** The row status warning for page names (`entities|concepts/<slug>`) that
 *  the row's folders share with another wiki folder: the first few and how
 *  many more. Empty when there are none. The row is not refused. */
export function twinStatusText(getText: GetText, twins: readonly string[]): string {
  if (twins.length === 0) return '';
  const more = twins.length > PREVIEW_SAMPLE ? ` (+${twins.length - PREVIEW_SAMPLE})` : '';
  return fillText(getText('wikiFoldersTwins'), { pages: twins.slice(0, PREVIEW_SAMPLE).join(', ') }) + more;
}

/** A row as the user knows it: its value in quotes, and its description
 *  after it when it has one. */
function rowLabel(row: WikiFolderRow | undefined): string {
  if (!row) return '""';
  const description = row.description?.trim();
  return description ? `"${row.value}" (${description})` : `"${row.value}"`;
}

/** What the "test a folder" box says for a claim; a row is named by its
 *  value and description, which are what the user sees in the list. */
export function claimText(getText: GetText, claim: RowClaim, rows: readonly WikiFolderRow[]): string {
  switch (claim.kind) {
    case 'home': return getText('wikiFoldersTestHome');
    case 'row': return fillText(getText('wikiFoldersTestRow'), { row: rowLabel(rows[claim.index]) });
    case 'reserved': return getText('wikiFoldersTestReserved');
    case 'refused':
      return fillText(getText('wikiFoldersTestRefused'), {
        row: rowLabel(rows[claim.index]),
        reason: getText(REASON_KEYS[claim.reason]),
      });
    default: return getText('wikiFoldersTestNone');
  }
}

/**
 * Attach a folder picker to a "folder" row's input. It suggests only while
 * the row's type is "folder".
 */
function attachFolderSuggest(
  app: App,
  inputEl: HTMLInputElement,
  isActive: () => boolean,
  onPick: (path: string) => void,
): void {
  class WikiFolderInputSuggest extends AbstractInputSuggest<string> {
    protected getSuggestions(query: string): string[] {
      if (!isActive()) return [];
      const q = query.toLowerCase();
      return app.vault.getAllLoadedFiles()
        .filter((f): f is TFolder => f instanceof TFolder && !f.isRoot())
        .map(f => f.path)
        .filter(p => p.toLowerCase().includes(q))
        .slice(0, 50);
    }

    renderSuggestion(value: string, el: HTMLElement): void {
      el.setText(value);
    }

    selectSuggestion(value: string): void {
      inputEl.value = value;
      onPick(value);
      this.close();
    }
  }
  new WikiFolderInputSuggest(app, inputEl);
}

let rowSeq = 0;
function newRowId(): string {
  rowSeq += 1;
  return `row-${Date.now().toString(36)}-${rowSeq}`;
}

/**
 * Render the wiki folders block into a container of its own, and return the
 * function that draws it again. The block names the home folder and checks
 * every row against it, so the home Wiki Folder field calls that function on
 * each change.
 */
export function renderWikiFoldersSection(tab: LLMWikiSettingTab, containerEl: HTMLElement): () => void {
  const blockEl = containerEl.createDiv({ cls: 'llm-wiki-folders-block' });
  const draw = (): void => {
    blockEl.empty();
    drawWikiFoldersBlock(tab, blockEl);
  };
  draw();
  return draw;
}

function drawWikiFoldersBlock(tab: LLMWikiSettingTab, containerEl: HTMLElement): void {
  const { tempSettings } = tab;
  // The tab's constructor already copied the rows through copyWikiFolderRows;
  // a list check here keeps a later bad assignment from breaking the panel.
  const rows = (): WikiFolderRow[] => (Array.isArray(tempSettings.wikiFolderRows) ? tempSettings.wikiFolderRows : []);
  // Every row edit, move and delete comes through here, so the test box
  // answers again for the path typed in it.
  let refreshTest = (): void => {};
  const setRows = (next: WikiFolderRow[]): void => { tempSettings.wikiFolderRows = next; refreshTest(); };
  const allFolders = listVaultFolders(tab.app);
  const pagePaths = tab.app.vault.getMarkdownFiles().map(f => f.path);

  new Setting(containerEl)
    .setName(tab.getText('wikiFoldersHeading'))
    .setDesc(tab.getText('wikiFoldersDesc'))
    .setHeading();

  // The home folder is row one. Its path is edited in the field above; here
  // it only takes a description.
  new Setting(containerEl)
    .setName(fillText(tab.getText('wikiFoldersHomeRow'), { path: tempSettings.wikiFolder }))
    .addText(text => text
      .setPlaceholder(tab.getText('wikiFoldersDescPlaceholder'))
      .setValue(tempSettings.wikiHomeDescription ?? '')
      .onChange(value => { tempSettings.wikiHomeDescription = value; }));

  const listEl = containerEl.createDiv({ cls: 'llm-wiki-folder-rows' });
  const statusUpdaters: Array<() => void> = [];
  const refreshStatuses = (): void => { for (const update of statusUpdaters) update(); };

  const updateRow = (index: number, patch: Partial<WikiFolderRow>): void => {
    setRows(rows().map((r, i) => (i === index ? { ...r, ...patch } : r)));
    refreshStatuses();
  };

  const drawRows = (): void => {
    listEl.empty();
    statusUpdaters.length = 0;
    const current = rows();
    current.forEach((row, index) => {
      const setting = new Setting(listEl).setClass('llm-wiki-folder-row');
      const statusEl = setting.descEl;
      const updateStatus = (): void => {
        const preview = rowMatchPreview(tempSettings.wikiFolder, rows(), index, allFolders, PREVIEW_SAMPLE, tab.app.vault.configDir);
        statusEl.empty();
        statusEl.removeClass('llm-wiki-folder-row-error');
        if (!preview.ok) {
          statusEl.addClass('llm-wiki-folder-row-error');
          statusEl.setText(fillText(tab.getText('wikiFoldersInvalid'), { error: preview.error }));
        } else {
          const more = preview.count > preview.sample.length ? ', …' : '';
          const matched = preview.count === 0
            ? tab.getText('wikiFoldersMatchNone')
            : fillText(tab.getText('wikiFoldersMatchCount'), {
              count: String(preview.count),
              sample: preview.sample.join(', ') + more,
            });
          // Why a matched folder is not a wiki folder, when one is not.
          const refused = refusedStatusText(key => tab.getText(key), preview.refused);
          // The same page name here and in another wiki folder: a warning only.
          const twins = twinStatusText(key => tab.getText(key), rowTwinPages(
            tempSettings.wikiFolder, rows(), index, allFolders, pagePaths, tab.app.vault.configDir));
          statusEl.setText([matched, refused, twins].filter(s => s.length > 0).join('. '));
        }
      };
      statusUpdaters.push(updateStatus);

      setting.addDropdown(dropdown => dropdown
        .addOption('folder', tab.getText('wikiFoldersTypeFolder'))
        .addOption('glob', tab.getText('wikiFoldersTypeGlob'))
        .addOption('regex', tab.getText('wikiFoldersTypeRegex'))
        .setValue(row.type)
        .onChange(value => { updateRow(index, { type: value as WikiFolderRow['type'] }); }));

      setting.addText(text => {
        text
          .setPlaceholder(tab.getText('wikiFoldersValuePlaceholder'))
          .setValue(row.value)
          .onChange(value => { updateRow(index, { value }); });
        attachFolderSuggest(
          tab.app,
          text.inputEl,
          () => rows()[index]?.type === 'folder',
          path => { updateRow(index, { value: path }); },
        );
      });

      setting.addText(text => text
        .setPlaceholder(tab.getText('wikiFoldersDescPlaceholder'))
        .setValue(row.description ?? '')
        .onChange(value => { updateRow(index, { description: value }); }));

      setting.addExtraButton(button => button
        .setIcon('arrow-up')
        .setTooltip(tab.getText('wikiFoldersMoveUp'))
        .setDisabled(index === 0)
        .onClick(() => { move(index, -1); }));
      setting.addExtraButton(button => button
        .setIcon('arrow-down')
        .setTooltip(tab.getText('wikiFoldersMoveDown'))
        .setDisabled(index === current.length - 1)
        .onClick(() => { move(index, 1); }));
      setting.addExtraButton(button => button
        .setIcon('trash')
        .setTooltip(tab.getText('wikiFoldersDelete'))
        .onClick(() => {
          setRows(rows().filter((_, i) => i !== index));
          drawRows();
        }));

      updateStatus();
    });
  };

  const move = (index: number, delta: number): void => {
    const next = [...rows()];
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    setRows(next);
    drawRows();
  };

  drawRows();

  new Setting(containerEl)
    .addButton(button => button
      .setButtonText(tab.getText('wikiFoldersAdd'))
      .onClick(() => {
        setRows([...rows(), { id: newRowId(), type: 'folder', value: '' }]);
        drawRows();
      }));

  refreshTest = renderTestFolder(tab, containerEl, rows);
}

/** The test box's state: the path typed last, answered again on `refresh`
 *  when the rows change. An empty path shows nothing. */
export function createTestBox(
  answer: (path: string) => string,
  show: (text: string) => void,
): { query(path: string): void; refresh(): void } {
  let path = '';
  const render = (): void => { show(path.trim().length === 0 ? '' : answer(path)); };
  return {
    query: (value: string): void => { path = value; render(); },
    refresh: render,
  };
}

/** The "test a folder" box, under the rows. The two filing toggles live in
 *  the bottom Advanced settings panel (AGENTS.md settings-panel rule).
 *  Returns the refresh the rows call when they change. */
function renderTestFolder(
  tab: LLMWikiSettingTab,
  containerEl: HTMLElement,
  rows: () => WikiFolderRow[],
): () => void {
  const { tempSettings } = tab;
  // "Test a folder": which row claims a path.
  const testSetting = new Setting(containerEl)
    .setName(tab.getText('wikiFoldersTestName'))
    .setDesc(tab.getText('wikiFoldersTestDesc'));
  const testResultEl = testSetting.descEl.createDiv({ cls: 'llm-wiki-folder-test-result' });
  const box = createTestBox(value => {
    const current = rows();
    const claim = claimingRow(tempSettings.wikiFolder, current, value, listVaultFolders(tab.app), tab.app.vault.configDir);
    return claimText(key => tab.getText(key), claim, current);
  }, text => { testResultEl.setText(text); });
  testSetting.addText(text => text
    .setPlaceholder(tab.getText('wikiFoldersTestPlaceholder'))
    .onChange(value => { box.query(value); }));
  return () => { box.refresh(); };
}
