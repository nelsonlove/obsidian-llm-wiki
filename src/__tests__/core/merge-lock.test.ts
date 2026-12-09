import { describe, it, expect } from 'vitest';
import { MergeLock } from '../../core/merge-lock';

describe('MergeLock', () => {
  it('is held while the job runs and free after it', async () => {
    const lock = new MergeLock();
    let during = false;
    const out = await lock.run(async () => { during = lock.isHeld(); return 7; });
    expect(out).toBe(7);
    expect(during).toBe(true);
    expect(lock.isHeld()).toBe(false);
  });

  it('is released after the job throws', async () => {
    const lock = new MergeLock();
    await expect(lock.run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(lock.isHeld()).toBe(false);
  });

  it('whenFree waits for a running job, and resolves at once when free', async () => {
    const lock = new MergeLock();
    await lock.whenFree();
    let release: () => void = () => {};
    const job = lock.run(() => new Promise<void>(r => { release = r; }));
    const order: string[] = [];
    const waiter = lock.whenFree().then(() => order.push('waiter'));
    await Promise.resolve();
    order.push('before release');
    release();
    await job;
    await waiter;
    expect(order).toEqual(['before release', 'waiter']);
  });

  it('refuses a second run while held', async () => {
    const lock = new MergeLock();
    let release: () => void = () => {};
    const job = lock.run(() => new Promise<void>(r => { release = r; }));
    await expect(lock.run(async () => 1)).rejects.toThrow(/already running/);
    release();
    await job;
  });
});
