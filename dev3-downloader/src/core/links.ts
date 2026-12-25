import { randomUUID } from 'node:crypto';
import type { RelayFile } from './relay.js';

export interface LinkedFile extends RelayFile {
  filename: string;
}

/** The files that this API serves itself. Their ID cannot be guessed, so having it is enough. */
export class Links {
  private readonly files = new Map<string, { file: LinkedFile; expires: number }>();

  constructor(
    private readonly lifespanMs: number,
    private readonly maxLinks = 10_000
  ) {}

  add(file: LinkedFile): string {
    // All last the same, so the oldest ones, which come first, are the first to expire.
    for (const [id, { expires }] of this.files) {
      if (expires > Date.now() && this.files.size < this.maxLinks) break;
      this.files.delete(id);
    }
    const id = randomUUID();
    this.files.set(id, { file, expires: Date.now() + this.lifespanMs });
    return id;
  }

  get(id: string): LinkedFile | undefined {
    const link = this.files.get(id);
    return link && link.expires > Date.now() ? link.file : undefined;
  }
}
