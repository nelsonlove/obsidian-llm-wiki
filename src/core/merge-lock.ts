// A lock held while a manual merge writes (fork feature).
//
// A merge writes the target, rewrites links in other notes and trashes the
// source. An ingest or a lint run that wrote the same notes in between could
// see half of it. The merge command refuses to start while either runs; this
// lock covers the other direction: an ingest or a lint that starts while a
// merge writes waits for it with `whenFree`. A merge takes well under a
// second, so waiting costs less than a refusal that the auto-ingest batch
// would count as a failed file.

export class MergeLock {
  private running: Promise<void> | null = null;

  isHeld(): boolean {
    return this.running !== null;
  }

  /** Resolves when no merge runs. */
  async whenFree(): Promise<void> {
    while (this.running) await this.running;
  }

  /** Run `job` holding the lock. Throws at once if a merge already holds it. */
  async run<T>(job: () => Promise<T>): Promise<T> {
    if (this.running) throw new Error('A merge is already running');
    let release: () => void = () => {};
    this.running = new Promise<void>(resolve => { release = resolve; });
    try {
      return await job();
    } finally {
      this.running = null;
      release();
    }
  }
}
