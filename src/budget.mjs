// Token bucket per provider. CoinGecko bills every call (429 and 4xx included), so the bucket is the only gate:
// callers that find it empty skip the call and report "budget" instead of retrying.
export class Bucket {
  constructor({ perMin, burst = Math.max(2, Math.ceil(perMin / 2)), now = Date.now }) {
    this.rate = perMin / 60_000; this.cap = burst; this.tokens = burst; this.now = now; this.at = now();
    this.used = 0; this.denied = 0; this.scale = 1;
  }
  refill() { const t = this.now(); this.tokens = Math.min(this.cap, this.tokens + (t - this.at) * this.rate * this.scale); this.at = t; }
  take() {
    this.refill();
    if (this.tokens < 1) { this.denied++; return false; }
    this.tokens -= 1; this.used++; return true;
  }
  /** Halve throughput when the monthly credit reserve runs low (scale 0.5), restore otherwise. */
  setScale(s) { this.refill(); this.scale = s; }
  snapshot() { this.refill(); return { used: this.used, denied: this.denied, tokens: Math.floor(this.tokens), perMin: Math.round(this.rate * 60_000 * this.scale * 100) / 100 }; }
}
