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
import {
  claimingRow,
  listVaultFolders,
  rowMatchPreview,
} from '../../core/wiki-roots';

/** How many matched folders are listed under a row. */
const PREVIEW_SAMPLE = 3;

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
  const setRows = (next: WikiFolderRow[]): void => { tempSettings.wikiFolderRows = next; };
  const allFolders = listVaultFolders(tab.app);

  new Setting(containerEl)
    .setName(tab.getText('wikiFoldersHeading'))
    .setDesc(tab.getText('wikiFoldersDesc'))
    .setHeading();

  // The home folder is row one. Its path is edited in the field above; here
  // it only takes a description.
  new Setting(containerEl)
    .setName(tab.getText('wikiFoldersHomeRow').replace('{path}', tempSettings.wikiFolder))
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
          statusEl.setText(tab.getText('wikiFoldersInvalid').replace('{error}', preview.error));
        } else if (preview.count === 0) {
          statusEl.setText(tab.getText('wikiFoldersMatchNone'));
        } else {
          const more = preview.count > preview.sample.length ? ', …' : '';
          statusEl.setText(
            tab.getText('wikiFoldersMatchCount')
              .replace('{count}', String(preview.count))
              .replace('{sample}', preview.sample.join(', ') + more),
          );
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

  renderTestFolder(tab, containerEl, rows);
}

/** The "test a folder" box, under the rows. The two filing toggles live in
 *  the bottom Advanced settings panel (AGENTS.md settings-panel rule). */
function renderTestFolder(
  tab: LLMWikiSettingTab,
  containerEl: HTMLElement,
  rows: () => WikiFolderRow[],
): void {
  const { tempSettings } = tab;
  // "Test a folder": which row claims a path.
  const testSetting = new Setting(containerEl)
    .setName(tab.getText('wikiFoldersTestName'))
    .setDesc(tab.getText('wikiFoldersTestDesc'));
  const testResultEl = testSetting.descEl.createDiv({ cls: 'llm-wiki-folder-test-result' });
  testSetting.addText(text => text
    .setPlaceholder(tab.getText('wikiFoldersTestPlaceholder'))
    .onChange(value => {
      if (value.trim().length === 0) { testResultEl.setText(''); return; }
      const claim = claimingRow(tempSettings.wikiFolder, rows(), value, listVaultFolders(tab.app), tab.app.vault.configDir);
      if (claim.kind === 'home') testResultEl.setText(tab.getText('wikiFoldersTestHome'));
      else if (claim.kind === 'row') testResultEl.setText(tab.getText('wikiFoldersTestRow').replace('{n}', String(claim.index + 2)));
      else if (claim.kind === 'reserved') testResultEl.setText(tab.getText('wikiFoldersTestReserved'));
      else testResultEl.setText(tab.getText('wikiFoldersTestNone'));
    }));
}
