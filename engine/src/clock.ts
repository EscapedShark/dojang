// The chain's time, not this machine's. Mandates are judged by block timestamps, and on a local fork
// the two can be far apart, so everything that compares against a mandate's dates asks this clock.
export class Clock {
  private chain = Math.floor(Date.now() / 1000);
  private wall = Date.now();

  /** Record the timestamp of the latest block. */
  set(blockTimestamp: number): void {
    this.chain = blockTimestamp;
    this.wall = Date.now();
  }

  /** Seconds since the epoch, as the next block will see them (to within a block). */
  now(): number {
    return this.chain + Math.floor((Date.now() - this.wall) / 1000);
  }
}
