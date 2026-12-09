// FilingConfirmModal — the "ask me" mode of the filing step (one wiki across
// several folders, `core/wiki-roots.ts`).
//
// Shows the wiki folder the model picked for a new page, with the other wiki
// folders, and lets the user confirm or choose another. `onChoice` fires
// exactly once: the chosen folder on confirm, null on dismiss (the caller
// then keeps the model's pick).

import { App, Modal, Setting } from 'obsidian';
import { fillText, getText } from '../../core/i18n';

/** The modal's body: the page's name and its type, both in the user's
 *  language (the type label is the one the ingest report uses). */
export function filingConfirmBody(language: string, pageType: 'entity' | 'concept', name: string): string {
  const type = getText(language, pageType === 'entity' ? 'ingestItemTypeEntity' : 'ingestItemTypeConcept');
  return fillText(getText(language, 'wikiFilingModalDesc'), { type, name });
}

/** The dropdown label of the model's pick; `template` contains `{path}`. */
export function suggestedLabel(template: string, path: string): string {
  return fillText(template, { path });
}

export interface FilingConfirmTexts {
  title: string;
  /** Already filled in with the page's type and name. */
  body: string;
  /** Contains `{path}`. */
  suggested: string;
  confirm: string;
}

export class FilingConfirmModal extends Modal {
  private decided = false;
  private choice: string;

  constructor(
    app: App,
    private opts: {
      pick: string;
      folders: string[];
      texts: FilingConfirmTexts;
      onChoice: (folder: string | null) => void;
      /** The ingest run's abort signal: a cancel closes the modal and the
       *  model's pick stands. */
      signal?: AbortSignal;
    },
  ) {
    super(app);
    this.choice = opts.pick;
  }

  open(): void {
    const { signal } = this.opts;
    if (signal?.aborted) {
      this.decided = true;
      this.opts.onChoice(null);
      return;
    }
    signal?.addEventListener('abort', this.onAbort, { once: true });
    super.open();
  }

  /** Closes on the run's abort; taken off the signal on close, so a run that
   *  asks many times does not pile listeners on one signal. */
  private readonly onAbort = (): void => { this.close(); };

  onOpen(): void {
    const { texts, folders, pick } = this.opts;
    new Setting(this.contentEl).setName(texts.title).setHeading();
    this.contentEl.createEl('p', { text: texts.body });
    new Setting(this.contentEl)
      .addDropdown(dropdown => {
        for (const folder of folders) {
          dropdown.addOption(folder, folder === pick ? suggestedLabel(texts.suggested, folder) : folder);
        }
        dropdown.setValue(pick).onChange(value => { this.choice = value; });
      })
      .addButton(button => button
        .setButtonText(texts.confirm)
        .setCta()
        .onClick(() => { this.decide(this.choice); }));
  }

  private decide(folder: string | null): void {
    if (this.decided) return;
    this.decided = true;
    this.opts.onChoice(folder);
    this.close();
  }

  onClose(): void {
    this.opts.signal?.removeEventListener('abort', this.onAbort);
    this.contentEl.empty();
    // Escape / X / click-outside: keep the model's pick, exactly once.
    if (!this.decided) {
      this.decided = true;
      this.opts.onChoice(null);
    }
  }
}
