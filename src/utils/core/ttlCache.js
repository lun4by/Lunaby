/**
 * Small in-process cache with per-entry expiry.
 * Each shard is its own process, so entries only need to be short-lived
 * for changes made on another shard to show up.
 */
class TtlCache {
  constructor(ttlMs, { maxSize = 10000 } = {}) {
    this.ttlMs = ttlMs;
    this.maxSize = maxSize;
    this.entries = new Map();
  }

  has(key) {
    return this.#live(key) !== undefined;
  }

  get(key) {
    return this.#live(key)?.value;
  }

  set(key, value, ttlMs = this.ttlMs) {
    if (this.entries.size >= this.maxSize && !this.entries.has(key)) {
      // Map keeps insertion order: drop the oldest entry.
      this.entries.delete(this.entries.keys().next().value);
    }
    this.entries.set(key, { value, expiresAt: Date.now() + ttlMs });
    return value;
  }

  delete(key) {
    this.entries.delete(key);
  }

  clear() {
    this.entries.clear();
  }

  /** Return the cached value, or load, cache and return it. */
  async wrap(key, loader) {
    const entry = this.#live(key);
    if (entry) return entry.value;
    return this.set(key, await loader());
  }

  #live(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }
}

module.exports = TtlCache;
