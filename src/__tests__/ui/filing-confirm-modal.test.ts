// Review of PR #2, round 3, finding 9: the "ask me" modal listens for the
// run's abort, and takes the listener off when it closes, so a long run that
// asks many times does not pile listeners on one signal.

import { describe, it, expect, vi } from 'vitest';
import { FilingConfirmModal, filingConfirmBody, suggestedLabel } from '../../ui/modals/FilingConfirmModal-class';

function makeModal(signal: AbortSignal) {
  const onChoice = vi.fn();
  const modal = new FilingConfirmModal({} as never, {
    pick: 'wiki',
    folders: ['wiki', 'topics/music'],
    texts: { title: 't', body: 'b', suggested: '{path}', confirm: 'ok' },
    onChoice,
    signal,
  });
  (modal as unknown as { contentEl: { empty: () => void } }).contentEl = { empty: () => undefined };
  return { modal, onChoice };
}

describe('FilingConfirmModal abort listener', () => {
  it('removes its abort listener on close', () => {
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, 'addEventListener');
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const { modal, onChoice } = makeModal(controller.signal);
    modal.open();
    expect(add).toHaveBeenCalledTimes(1);
    modal.onClose();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove.mock.calls[0][1]).toBe(add.mock.calls[0][1]);
    expect(onChoice).toHaveBeenCalledWith(null);
  });

  it('an abort while open closes it', () => {
    const controller = new AbortController();
    const { modal } = makeModal(controller.signal);
    const close = vi.spyOn(modal, 'close');
    modal.open();
    controller.abort();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

// Review of PR #2, round 4, finding 5: the page type is translated.
describe('filingConfirmBody', () => {
  it('names the page type in the user\'s language', () => {
    expect(filingConfirmBody('de', 'entity', 'Saxophon'))
      .toBe('Das Modell schlägt einen Wiki-Ordner für die neue Seite „Saxophon“ (Entität) vor.');
    expect(filingConfirmBody('fr', 'concept', 'Swing'))
      .toBe('Le modèle propose un dossier wiki pour la nouvelle page « Swing » (Concept).');
  });

  // Review of PR #2, round 5, finding 8: a name is put in as it is, not as a
  // replacement pattern.
  it('puts a name with $ patterns or a placeholder in as it is', () => {
    expect(filingConfirmBody('en', 'entity', 'A $& B {type}'))
      .toBe('The model suggests a wiki folder for the new Entity page "A $& B {type}".');
  });
});

describe('FilingConfirmModal suggested label', () => {
  it('puts a folder path with $ patterns in as it is', () => {
    expect(suggestedLabel('{path} (suggested)', "topics/$'x")).toBe("topics/$'x (suggested)");
  });
});
