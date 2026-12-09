export class VirtualClock {
  constructor(now = 0) {
    this.nowMs = now;
    this.timers = new Map();
    this.nextId = 1;
  }

  now() {
    return this.nowMs;
  }

  sleep(ms) {
    const delay = Math.ceil(ms);
    if (delay <= 0) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.timers.set(id, {
        at: this.nowMs + delay,
        resolve,
        reject,
      });
    });
  }

  cancelAll(error) {
    const pending = [...this.timers.values()];
    this.timers.clear();
    for (const timer of pending) {
      timer.reject(error ?? new Error('virtual clock cancelled'));
    }
  }

  async advance(ms, stepMs = Number.POSITIVE_INFINITY) {
    const end = this.nowMs + Math.ceil(ms);
    while (this.nowMs < end) {
      const next = Math.min(end, this.nowMs + Math.ceil(stepMs));
      this.nowMs = next;
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= this.nowMs)
        .sort((a, b) => a[1].at - b[1].at);
      for (const [id, timer] of due) {
        this.timers.delete(id);
        timer.resolve();
      }
      if (due.length > 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }

  async drainPending(maxMs = Number.POSITIVE_INFINITY) {
    const deadline = this.nowMs + maxMs;
    while (this.timers.size > 0) {
      const next = Math.min(...[...this.timers.values()].map((timer) => timer.at));
      if (Number.isFinite(maxMs) && next > deadline) {
        return;
      }
      const delay = Math.max(1, next - this.nowMs);
      await this.advance(delay);
    }
  }

  async advanceAndSettle(ms) {
    const end = this.nowMs + Math.ceil(ms);
    while (this.timers.size > 0) {
      const next = Math.min(...[...this.timers.values()].map((timer) => timer.at));
      if (next > end) {
        break;
      }
      await this.advance(next - this.nowMs);
    }
    if (this.nowMs < end) {
      await this.advance(end - this.nowMs);
    }
  }
}
