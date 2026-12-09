import { constants, setPriority } from 'node:os';

const REAPPLY_MS = 5000;

/**
 * Keeps this app's processes at above-normal CPU priority during a call. A
 * game in front with its threads busy left the app a fraction of a core, and
 * its screen share fell to 13 fps; above normal kept 51 fps while the app
 * used under one core (docs/adr/0005-hardware-encoding-for-games.md).
 * Chromium starts processes (a window's renderer, the capture) at normal
 * priority, so the level is applied again while the call lasts. Raising it
 * needs no rights on Windows; elsewhere it fails quietly.
 */
export class CallPriority {
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly pids: () => readonly number[],
    private readonly set: (pid: number, priority: number) => void = setPriority,
  ) {}

  setInCall(inCall: boolean): void {
    if (inCall === (this.timer !== undefined)) return;
    clearInterval(this.timer);
    this.timer = undefined;
    if (!inCall) {
      this.apply(constants.priority.PRIORITY_NORMAL);
      return;
    }
    const above = constants.priority.PRIORITY_ABOVE_NORMAL;
    this.apply(above);
    this.timer = setInterval(() => {
      this.apply(above);
    }, REAPPLY_MS);
  }

  private apply(priority: number): void {
    for (const pid of this.pids()) {
      try {
        this.set(pid, priority);
      } catch {
        // The process ended, or the system refused.
      }
    }
  }
}
