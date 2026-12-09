// Review of PR #2, round 2, finding 4: a change to the other wiki folders
// (`wikiFolderRows`) changes which pages the query graph holds, so saving it
// must drop the query graphs, as a home-folder change does.

import { describe, expect, it, vi } from 'vitest';
import { LLMWikiPlugin } from '../../main';

function pluginWithEngine(rootsChanged: boolean, homeChanged = false) {
  const app = {
    secretStorage: { getSecret: () => null, setSecret: () => undefined },
    workspace: { getLeavesOfType: () => [] },
    vault: { getAbstractFileByPath: () => null },
  };
  const plugin = new LLMWikiPlugin(app as never, {} as never);
  vi.spyOn(plugin, 'saveData').mockResolvedValue();
  vi.spyOn(plugin, 'initializeLLMClient').mockImplementation(() => undefined);
  const invalidate = vi.spyOn(plugin, 'invalidateAllQueryGraphs').mockImplementation(() => undefined);
  const staleCheck = vi.spyOn(plugin, 'checkQueryHistoryForStaleFolders').mockImplementation(() => undefined);
  (plugin as unknown as { settings: unknown }).settings = { wikiFolder: 'wiki', wikiFolderRows: [] };
  (plugin as unknown as { wikiEngine: unknown }).wikiEngine = {
    updateSettings: () => homeChanged,
    get rootsChanged() { return rootsChanged; },
  };
  return { plugin, invalidate, staleCheck };
}

describe('saveSettings — wiki folder rows drop the query graphs', () => {
  it('a rows change invalidates every query graph, without the home-folder history check', async () => {
    const { plugin, invalidate, staleCheck } = pluginWithEngine(true);
    await plugin.saveSettings();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(staleCheck).not.toHaveBeenCalled();
  });

  it('no change keeps the graphs', async () => {
    const { plugin, invalidate } = pluginWithEngine(false);
    await plugin.saveSettings();
    expect(invalidate).not.toHaveBeenCalled();
  });
});
