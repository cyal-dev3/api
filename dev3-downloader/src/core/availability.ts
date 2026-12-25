/** Remembers the result of a health probe and shares the one in progress. */
export class Availability {
  private current?: Promise<boolean>;
  private expires = 0;

  constructor(
    private readonly probe: () => Promise<boolean>,
    private readonly upMs: number,
    private readonly downMs: number
  ) {}

  get(): Promise<boolean> {
    if (this.current && Date.now() < this.expires) return this.current;

    const probing = this.probe().then((up) => {
      if (this.current === probing) this.expires = Date.now() + (up ? this.upMs : this.downMs);
      return up;
    });
    this.current = probing;
    this.expires = Infinity;
    return probing;
  }

  /** Makes the next `get` probe again. */
  invalidate(): void {
    this.current = undefined;
  }
}
