import { constants } from 'node:os';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CallPriority } from './priority';

const { PRIORITY_ABOVE_NORMAL: ABOVE, PRIORITY_NORMAL: NORMAL } = constants.priority;

afterEach(() => {
  vi.useRealTimers();
});

describe('CallPriority', () => {
  it('raises every process during a call, again for new ones, and restores them after', () => {
    vi.useFakeTimers();
    let pids = [1, 2];
    const set = vi.fn();
    const priority = new CallPriority(() => pids, set);

    priority.setInCall(true);
    expect(set.mock.calls).toEqual([
      [1, ABOVE],
      [2, ABOVE],
    ]);
    priority.setInCall(true);
    expect(set).toHaveBeenCalledTimes(2);

    pids = [1, 2, 3];
    set.mockClear();
    vi.advanceTimersByTime(5000);
    expect(set).toHaveBeenCalledWith(3, ABOVE);

    set.mockClear();
    priority.setInCall(false);
    expect(set.mock.calls).toEqual([
      [1, NORMAL],
      [2, NORMAL],
      [3, NORMAL],
    ]);
    set.mockClear();
    vi.advanceTimersByTime(20_000);
    expect(set).not.toHaveBeenCalled();
  });

  it('goes on past a process it may not change', () => {
    const set = vi.fn((pid: number) => {
      if (pid === 1) throw new Error('access denied');
    });
    const priority = new CallPriority(() => [1, 2], set);
    priority.setInCall(true);
    expect(set).toHaveBeenCalledWith(2, ABOVE);
    priority.setInCall(false);
  });
});
