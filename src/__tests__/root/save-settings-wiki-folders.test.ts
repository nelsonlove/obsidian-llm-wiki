// Review of PR #2, round 2, finding 4: a change to the other wiki folders
// (`wikiFolderRows`) changes which pages the query graph holds, so saving it
// must drop the query graphs, as a home-folder change does.

import { describe, expect, it, vi } from 'vitest';
import { TFile, TFolder } from 'obsidian';
import { LLMWikiPlugin } from '../../main';

function pluginWithEngine(homeChanged = false) {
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
  };
  return { plugin, invalidate, staleCheck };
}

describe('saveSettings — wiki folder rows drop the query graphs', () => {
  // Review of PR #2, round 5, finding 3: the engine tells every roots
  // change itself (`onRootsChanged`, wired in registerWikiRootEvents), so
  // saveSettings no longer drops the graphs on its own: once, not twice.
  it('a rows change leaves the graphs to the engine\'s callback, without the home-folder history check', async () => {
    const { plugin, invalidate, staleCheck } = pluginWithEngine();
    await plugin.saveSettings();
    expect(invalidate).not.toHaveBeenCalled();
    expect(staleCheck).not.toHaveBeenCalled();
  });

  it('a home-folder change still checks the query history', async () => {
    const { plugin, staleCheck } = pluginWithEngine(true);
    await plugin.saveSettings();
    expect(staleCheck).toHaveBeenCalledTimes(1);
  });
});

// Review of PR #2, round 2, finding 7: the engine caches the wiki folders
// between runs; a folder made, removed or renamed drops that cache.
describe('registerWikiRootEvents', () => {
  it('a folder event drops the cached wiki folders, a file event does not', () => {
    const handlers = new Map<string, (f: unknown) => void>();
    const ready: Array<() => void> = [];
    const app = {
      secretStorage: { getSecret: () => null, setSecret: () => undefined },
      workspace: { getLeavesOfType: () => [], onLayoutReady: (cb: () => void) => { ready.push(cb); } },
      vault: {
        getAbstractFileByPath: () => null,
        on: (name: string, fn: (f: unknown) => void) => { handlers.set(name, fn); return { name }; },
      },
    };
    const plugin = new LLMWikiPlugin(app as never, {} as never);
    // The `obsidian` test mock's Plugin has no registerEvent.
    (plugin as unknown as { registerEvent: (r: unknown) => void }).registerEvent = () => undefined;
    const invalidateWikiRoots = vi.fn();
    (plugin as unknown as { wikiEngine: unknown }).wikiEngine = { invalidateWikiRoots };

    plugin.registerWikiRootEvents();
    // Review of PR #2, round 6: at startup the vault fires `create` for every
    // file and folder it loads. The handlers are registered only when the
    // layout is ready, so that load computes the wiki folders zero times.
    expect([...handlers.keys()]).toEqual([]);
    expect(ready).toHaveLength(1);
    expect(invalidateWikiRoots).not.toHaveBeenCalled();
    ready[0]();
    expect([...handlers.keys()].sort()).toEqual(['create', 'delete', 'rename']);
    // Once when the layout is ready: a cache built while the vault loaded
    // may have missed folders.
    expect(invalidateWikiRoots).toHaveBeenCalledTimes(1);

    handlers.get('create')!(new TFolder());
    handlers.get('rename')!(new TFolder());
    expect(invalidateWikiRoots).toHaveBeenCalledTimes(3);
    handlers.get('delete')!(new TFile());
    expect(invalidateWikiRoots).toHaveBeenCalledTimes(3);
  });

  // Review of PR #2, round 5, findings 3 and 4: any roots change the engine
  // tells (a settings change from any caller, a folder event that changes
  // the folders) drops the query graphs.
  it('wires the engine\'s roots-changed callback to the query graphs', () => {
    const app = {
      secretStorage: { getSecret: () => null, setSecret: () => undefined },
      workspace: { getLeavesOfType: () => [], onLayoutReady: (cb: () => void) => { cb(); } },
      vault: { getAbstractFileByPath: () => null, on: () => ({}) },
    };
    const plugin = new LLMWikiPlugin(app as never, {} as never);
    (plugin as unknown as { registerEvent: (r: unknown) => void }).registerEvent = () => undefined;
    const invalidate = vi.spyOn(plugin, 'invalidateAllQueryGraphs').mockImplementation(() => undefined);
    const engine: { invalidateWikiRoots: () => void; onRootsChanged?: () => void } = { invalidateWikiRoots: () => undefined };
    (plugin as unknown as { wikiEngine: unknown }).wikiEngine = engine;
    plugin.registerWikiRootEvents();
    engine.onRootsChanged?.();
    expect(invalidate).toHaveBeenCalledTimes(1);
  });
});
