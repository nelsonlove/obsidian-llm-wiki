// The reasons a manual merge (fork feature) stops, as codes. The message is
// for the developer console; the user sees the reason in their own language,
// which `merge-commands.ts` picks by the code.

export type MergeFailureCode = 'changed' | 'still-there' | 'same-page' | 'not-found';

export class MergeError extends Error {
  constructor(readonly code: MergeFailureCode, message: string) {
    super(message);
    this.name = 'MergeError';
  }
}
