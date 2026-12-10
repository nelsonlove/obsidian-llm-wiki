/**
 * One wiki across several folders: the settings tab edits a copy of the
 * folder rows. A row is an object, so the shallow `...plugin.settings` copy
 * would share each row with `plugin.settings` (and, on a fresh install, with
 * `DEFAULT_SETTINGS`): an edit in the tab would reach the live settings
 * before the user saved, and a commit would share rows the other way.
 */

import { describe, expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { DEFAULT_SETTINGS } from '../../types';
import { LLMWikiSettingTab } from '../../ui/settings';

function createTab(rows: Array<{ id: string; type: 'folder' | 'glob' | 'regex'; value: string }>) {
  const dom = new JSDOM('<!DOCTYPE html><div></div>');
  // The `obsidian` mock's PluginSettingTab builds its container from
  // `activeDocument`, which is undefined under the node environment.
  (globalThis as Record<string, unknown>).activeDocument = dom.window.document;
  const settings = { ...DEFAULT_SETTINGS, wikiFolderRows: rows };
  const plugin = { settings, manifest: { name: 'Karpathy LLM Wiki' }, ribbonEntries: [] };
  const tab = new LLMWikiSettingTab(
    {} as ConstructorParameters<typeof LLMWikiSettingTab>[0],
    plugin as unknown as ConstructorParameters<typeof LLMWikiSettingTab>[1],
  );
  return { tab, plugin };
}

describe('wiki folder rows in the settings tab', () => {
  it('copies each row, so an edit in the tab does not reach plugin.settings', () => {
    const row = { id: 'r1', type: 'folder' as const, value: 'topics/music' };
    const { tab, plugin } = createTab([row]);

    expect(tab.tempSettings.wikiFolderRows).toEqual([row]);
    expect(tab.tempSettings.wikiFolderRows).not.toBe(plugin.settings.wikiFolderRows);
    expect(tab.tempSettings.wikiFolderRows?.[0]).not.toBe(row);
  });

  // Review of PR #2, round 2, finding 5: data.json is not trusted.
  it('drops malformed rows instead of throwing', () => {
    const { tab } = createTab([null, 'x', { id: 'r1', type: 'folder', value: 'topics/music' }] as never);
    expect(tab.tempSettings.wikiFolderRows).toEqual([{ id: 'r1', type: 'folder', value: 'topics/music' }]);
    tab.flushApiKey = () => true;
    tab.tempSettings.wikiFolderRows = 'nonsense' as never;
    expect(tab.commitTempSettings()).toBe(true);
  });

  it('a non-array value reads as no rows', () => {
    const { tab } = createTab({ broken: true } as never);
    expect(tab.tempSettings.wikiFolderRows).toEqual([]);
  });

  it('commits a copy of the rows, not the tab\'s own objects', () => {
    const { tab, plugin } = createTab([{ id: 'r1', type: 'glob', value: 'topics/*' }]);
    // No API key typed: the flush has nothing to write.
    tab.flushApiKey = () => true;

    expect(tab.commitTempSettings()).toBe(true);
    expect(plugin.settings.wikiFolderRows).toEqual(tab.tempSettings.wikiFolderRows);
    expect(plugin.settings.wikiFolderRows?.[0]).not.toBe(tab.tempSettings.wikiFolderRows?.[0]);
  });
});
