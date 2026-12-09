// Fork, manual merge review round 8 (finding 7): the two modals of the merge
// command each report one answer, whatever order Obsidian calls them in.
// The shared `obsidian` mock (setup.ts) supplies the base classes; their
// `close` does nothing, so a test calls `onClose` itself, in Obsidian's order.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { FuzzySuggestModal, type App } from 'obsidian';
import { installObsidianDomHelpers } from '../__support__/dom-helpers';
import { MergePreviewModal, WikiPageSuggestModal, type MergePreviewTexts } from '../../ui/modals/merge-modals';
import type { ManualMergePlan } from '../../wiki/manual-merge';
import type { WikiPageRef } from '../../types';

// The shared mock has no setPlaceholder; Obsidian's suggest modal does.
Object.assign(FuzzySuggestModal.prototype, { setPlaceholder: () => {} });

const APP = {} as App;
const PAGE: WikiPageRef = { path: 'wiki/entities/Alpha.md', title: 'Alpha', wikiLink: 'entities/Alpha' };

describe('WikiPageSuggestModal', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('reports the pick, not a dismiss, when Obsidian closes the modal before it calls onChooseItem', () => {
    vi.useFakeTimers();
    const onDone = vi.fn();
    const modal = new WikiPageSuggestModal(APP, [PAGE], 'Pick', onDone);
    modal.onClose();
    modal.onChooseItem(PAGE);
    vi.runAllTimers();
    expect(onDone.mock.calls).toEqual([[PAGE]]);
  });

  it('reports null once on a dismiss', () => {
    vi.useFakeTimers();
    const onDone = vi.fn();
    const modal = new WikiPageSuggestModal(APP, [PAGE], 'Pick', onDone);
    modal.onClose();
    vi.runAllTimers();
    modal.onClose();
    vi.runAllTimers();
    expect(onDone.mock.calls).toEqual([[null]]);
  });

  it('lists every page with its aliases as search text', () => {
    const modal = new WikiPageSuggestModal(APP, [{ ...PAGE, aliases: ['A1', 'A2'] }], 'Pick', () => {});
    expect(modal.getItems()).toHaveLength(1);
    expect(modal.getItemText({ ...PAGE, aliases: ['A1', 'A2'] })).toBe('wiki/entities/Alpha (A1, A2)');
  });
});

const TEXTS: MergePreviewTexts = {
  title: 'Merge Beta into Alpha', section: 'Section', collision: 'Collision', dropped: 'Dropped',
  files: 'Files', trash: 'Trash', content: 'Content', confirm: 'Merge', cancel: 'Cancel',
};

const PLAN = {
  sourcePath: 'wiki/entities/Beta.md', targetPath: 'wiki/entities/Alpha.md', sectionName: 'Beta',
  collision: false, droppedFrontmatter: [], filesToChange: ['wiki/entities/Alpha.md'],
  mergedContent: '# Alpha\n', blockedLinks: 0, blockedFiles: [],
} as unknown as ManualMergePlan;

function openPreview(texts: MergePreviewTexts): { modal: MergePreviewModal; onChoice: ReturnType<typeof vi.fn>; buttons: HTMLButtonElement[] } {
  const onChoice = vi.fn();
  const modal = new MergePreviewModal(APP, PLAN, texts, onChoice);
  const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>');
  installObsidianDomHelpers(dom.window, dom.window.document);
  const content = dom.window.document.createElement('div');
  Object.assign(content, { empty: () => { content.replaceChildren(); } });
  const frame = dom.window.document.createElement('div');
  Object.assign(modal, { contentEl: content, modalEl: frame });
  modal.onOpen();
  return { modal, onChoice, buttons: [...content.querySelectorAll('button')] };
}

describe('MergePreviewModal', () => {
  it('reports true once on Confirm, and not again when the modal closes', () => {
    const { modal, onChoice, buttons } = openPreview(TEXTS);
    buttons.find(b => b.textContent === 'Merge')?.click();
    modal.onClose();
    expect(onChoice.mock.calls).toEqual([[true]]);
  });

  it('reports false once on Cancel', () => {
    const { modal, onChoice, buttons } = openPreview(TEXTS);
    buttons.find(b => b.textContent === 'Cancel')?.click();
    modal.onClose();
    expect(onChoice.mock.calls).toEqual([[false]]);
  });

  it('reports false once when closed with Escape or the close button', () => {
    const { modal, onChoice } = openPreview(TEXTS);
    modal.onClose();
    modal.onClose();
    expect(onChoice.mock.calls).toEqual([[false]]);
  });

  it('shows the blocked reason and disables Confirm when the merge is blocked', () => {
    const { modal, onChoice, buttons } = openPreview({ ...TEXTS, blocked: 'Not merged: 1 link' });
    const confirm = buttons.find(b => b.textContent === 'Merge');
    expect(confirm?.disabled).toBe(true);
    confirm?.click();
    expect(onChoice).not.toHaveBeenCalled();
    expect((modal.contentEl as HTMLElement).textContent).toContain('Not merged: 1 link');
    modal.onClose();
    expect(onChoice.mock.calls).toEqual([[false]]);
  });
});
