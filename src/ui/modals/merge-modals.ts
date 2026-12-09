// The two modals of the manual merge command (fork feature): a fuzzy picker for
// the target page, and a preview that shows the result before anything is
// written. No LLM call happens behind either.

import { App, FuzzySuggestModal, Modal } from 'obsidian';
import type { WikiPageRef } from '../../types';
import type { ManualMergePlan } from '../../wiki/manual-merge';

/**
 * Fuzzy picker over wiki pages. The caller passes the list with the source left
 * out. `onDone` fires exactly once, with the picked page or null on dismiss.
 *
 * Obsidian closes a suggest modal before it calls `onChooseItem`, so a close is
 * only treated as a dismiss one tick later, after a pick had its chance.
 */
export class WikiPageSuggestModal extends FuzzySuggestModal<WikiPageRef> {
  private done = false;

  constructor(
    app: App,
    private pages: WikiPageRef[],
    placeholder: string,
    private onDone: (page: WikiPageRef | null) => void
  ) {
    super(app);
    this.setPlaceholder(placeholder);
  }

  private finish(page: WikiPageRef | null): void {
    if (this.done) return;
    this.done = true;
    this.onDone(page);
  }

  onClose(): void {
    super.onClose();
    window.setTimeout(() => { this.finish(null); }, 0);
  }

  getItems(): WikiPageRef[] {
    return this.pages;
  }

  getItemText(page: WikiPageRef): string {
    // Path and aliases both searchable: a page is often known by an alias.
    const aliases = page.aliases?.length ? ` (${page.aliases.join(', ')})` : '';
    return `${page.path.replace(/\.md$/, '')}${aliases}`;
  }

  onChooseItem(page: WikiPageRef): void {
    this.finish(page);
  }
}

export interface MergePreviewTexts {
  title: string;
  section: string;
  collision: string;
  dropped: string;
  files: string;
  trash: string;
  content: string;
  confirm: string;
  cancel: string;
  /** Set when the merge cannot run: shown at the top, and Confirm is disabled. */
  blocked?: string;
}

/**
 * Shows what the merge will do. `onChoice` fires exactly once: true on
 * confirm, false on cancel, Escape or close.
 */
export class MergePreviewModal extends Modal {
  private decided = false;

  constructor(
    app: App,
    private plan: ManualMergePlan,
    private texts: MergePreviewTexts,
    private onChoice: (confirmed: boolean) => void
  ) {
    super(app);
  }

  onOpen(): void {
    const { contentEl, plan, texts } = this;
    this.modalEl.addClass('llm-wiki-merge-preview-modal');
    contentEl.createEl('h2', { text: texts.title });
    if (texts.blocked) {
      contentEl.createEl('p', { text: texts.blocked, cls: 'llm-wiki-merge-warning' });
    }
    contentEl.createEl('p', { text: texts.section });
    if (plan.collision) {
      contentEl.createEl('p', { text: texts.collision, cls: 'llm-wiki-merge-warning' });
    }

    if (plan.droppedFrontmatter.length > 0) {
      contentEl.createEl('p', { text: texts.dropped });
      const list = contentEl.createEl('ul');
      for (const d of plan.droppedFrontmatter) list.createEl('li', { text: `${d.key}: ${d.sourceValue}` });
    }

    contentEl.createEl('p', { text: texts.files });
    const files = contentEl.createEl('ul');
    for (const path of plan.filesToChange) files.createEl('li', { text: path });
    contentEl.createEl('p', { text: texts.trash });

    contentEl.createEl('p', { text: texts.content });
    contentEl.createEl('pre', { cls: 'llm-wiki-merge-preview-content', text: plan.mergedContent });

    const buttons = contentEl.createDiv({ cls: 'llm-wiki-merge-buttons' });
    buttons.createEl('button', { text: texts.cancel }).addEventListener('click', () => { this.decide(false); });
    const confirm = buttons.createEl('button', { text: texts.confirm, cls: 'mod-cta' });
    if (texts.blocked) confirm.disabled = true;
    else confirm.addEventListener('click', () => { this.decide(true); });
  }

  private decide(confirmed: boolean): void {
    this.decided = true;
    this.onChoice(confirmed);
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.decided) {
      this.decided = true;
      this.onChoice(false);
    }
  }
}
