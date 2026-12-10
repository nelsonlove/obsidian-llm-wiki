import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '../../types';
import type { LLMWikiSettingTab } from '../../ui/settings';

const controls = vi.hoisted(() => new Map<string, { inputEl: { type: string }; change?: (value: string) => void }>());

vi.mock('obsidian', () => {
  let currentName = '';
  class ControlMock {
    // The real `TextComponent.inputEl` is a `<textarea>`, so it carries the
    // DOM listener surface. The prompt-focus rows attach a `blur` listener to
    // flush a debounced Schema write, so the double needs one too.
    inputEl = {
      type: '', min: '', max: '', value: '',
      classList: { add: vi.fn() },
      addEventListener: vi.fn(),
    };
    addOption(): this { return this; }
    setValue(): this { return this; }
    setPlaceholder(): this { return this; }
    setButtonText(): this { return this; }
    setIcon(): this { return this; }
    setTooltip(): this { return this; }
    onClick(): this { return this; }
    onChange(callback: (value: string) => void): this {
      controls.set(currentName, { inputEl: this.inputEl, change: callback });
      return this;
    }
  }
  class SettingMock {
    // The real `Setting.settingEl` is an `HTMLDivElement`. The prompt-focus rows
    // stack the row so the textarea can use the panel width, which needs the
    // element's class surface.
    settingEl = { style: { display: '' }, classList: { add: vi.fn(), remove: vi.fn(), contains: () => false } };
    constructor(_container: HTMLElement) {}
    setName(value: string): this { currentName = value; return this; }
    setDesc(): this { return this; }
    setHeading(): this { return this; }
    addDropdown(callback: (control: ControlMock) => void): this { callback(new ControlMock()); return this; }
    addText(callback: (control: ControlMock) => void): this { callback(new ControlMock()); return this; }
    addTextArea(callback: (control: ControlMock) => void): this { callback(new ControlMock()); return this; }
    addToggle(callback: (control: ControlMock) => void): this { callback(new ControlMock()); return this; }
    addButton(callback: (control: ControlMock) => void): this { callback(new ControlMock()); return this; }
    addComponent(callback: (element: HTMLElement) => unknown): this { callback({} as HTMLElement); return this; }
  }
  return {
    Setting: SettingMock,
    Notice: class {},
    TFile: class {},
    BaseComponent: class {},
  };
});

vi.mock('../../ui/history-modal', () => ({ HistoryModal: class {} }));
vi.mock('../../ui/tag-chip-input', () => ({ TagChipInputComponent: class {} }));
// The wiki folders block renders into a real container; this test hands an
// empty object and checks only the MinerU row.
// It returns its redraw function, which the home-folder field calls.
const redrawFolders = vi.hoisted(() => vi.fn());
vi.mock('../../ui/settings-sections/wiki-folders-section', () => ({ renderWikiFoldersSection: () => redrawFolders }));

import { renderWikiConfigSection } from '../../ui/settings-sections/wiki-config-section';

describe('MinerU settings', () => {
  it('reads and writes the token through a password SecretStorage control', () => {
    controls.clear();
    const getSecret = vi.fn(() => 'stored-token');
    const setSecret = vi.fn();
    const tab = {
      tempSettings: { ...DEFAULT_SETTINGS, markdownConversionBackend: 'mineru' },
      app: { secretStorage: { getSecret, setSecret }, workspace: { openLinkText: () => undefined } },
      getText: (key: string) => key,
      // The prompt-focus rows moved to the Advanced panel, so this section no
      // longer touches the schema manager. Kept as a minimal stub so a future
      // move back does not turn this test into a puzzle.
      plugin: { schemaManager: {} },
    } as unknown as LLMWikiSettingTab;

    renderWikiConfigSection(tab, {} as HTMLElement);

    const token = controls.get('mineruApiTokenName');
    expect(getSecret).toHaveBeenCalledWith('karpathywiki-mineru-api-token');
    expect(token?.inputEl.type).toBe('password');
    token?.change?.(' new-token ');
    expect(setSecret).toHaveBeenCalledWith('karpathywiki-mineru-api-token', 'new-token');
    expect(tab.tempSettings).not.toHaveProperty('mineruApiToken');
  });
});

// Review of PR #2, round 2, finding 8: the wiki folders block names the home
// folder and checks every row against it, so it is redrawn when the home
// Wiki Folder field changes.
describe('home Wiki Folder field', () => {
  it('redraws the wiki folders block on change', () => {
    controls.clear();
    redrawFolders.mockClear();
    const tab = {
      tempSettings: { ...DEFAULT_SETTINGS },
      app: { secretStorage: { getSecret: () => null, setSecret: () => undefined }, workspace: { openLinkText: () => undefined } },
      getText: (key: string) => key,
      plugin: { schemaManager: {} },
    } as unknown as LLMWikiSettingTab;

    renderWikiConfigSection(tab, {} as HTMLElement);
    controls.get('wikiFolderName')?.change?.('notes/wiki');

    expect(tab.tempSettings.wikiFolder).toBe('notes/wiki');
    expect(redrawFolders).toHaveBeenCalledTimes(1);
  });
});
