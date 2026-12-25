import { DownloaderError, ErrorCode } from './errors.js';

/** Runs at most `maxActive` tasks at once; up to `maxQueued` more wait in order. */
export class Limiter {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(
    private readonly maxActive: number,
    private readonly maxQueued: number
  ) {}

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.acquire(signal);
    try {
      return await task();
    } finally {
      // Handing the slot over keeps `active` constant; only an empty queue frees it.
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }

  private async acquire(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.active < this.maxActive) {
      this.active++;
      return;
    }
    if (this.queue.length >= this.maxQueued) {
      throw new DownloaderError(ErrorCode.OVERLOADED, 'The queue is full');
    }
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        signal?.removeEventListener('abort', leave);
        resolve();
      };
      const leave = () => {
        this.queue.splice(this.queue.indexOf(start), 1);
        reject(signal?.reason as Error);
      };
      this.queue.push(start);
      signal?.addEventListener('abort', leave, { once: true });
    });
  }
}
