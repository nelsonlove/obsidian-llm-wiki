// Review of PR #2, round 2, finding 9: AGENTS.md's settings-panel rule puts
// every toggle that is not LLM sampling in the bottom "Advanced settings"
// panel. The two filing toggles live there; the folder list stays in the
// Wiki tab.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const ADVANCED = readFileSync('src/ui/settings-sections/advanced-settings-section.ts', 'utf8');
const FOLDERS = readFileSync('src/ui/settings-sections/wiki-folders-section.ts', 'utf8');

describe('filing toggles placement', () => {
  it('the two filing toggles render in the bottom Advanced settings panel', () => {
    expect(ADVANCED).toContain("'wikiFilingAskMeName'");
    expect(ADVANCED).toContain("'wikiFilingSampleTitlesName'");
  });

  it('the wiki folders section keeps the list but not the toggles', () => {
    expect(FOLDERS).not.toContain('wikiFilingAskMe');
    expect(FOLDERS).not.toContain('wikiFilingSampleTitles');
    expect(FOLDERS).toContain("'wikiFoldersAdd'");
  });

  it('closing the panel resets both toggles, as every gated field', () => {
    expect(ADVANCED).toContain('tempSettings.wikiFilingAskMe = false;');
    expect(ADVANCED).toContain('tempSettings.wikiFilingSampleTitles = false;');
  });
});
