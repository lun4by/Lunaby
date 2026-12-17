/**
 * In-process cache gọn nhẹ với thời gian hết hạn riêng cho từng entry.
 * Mỗi shard chạy trên một process độc lập, nên TTL ngắn giúp thay đổi từ shard khác sớm được đồng bộ.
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
      // Map giữ thứ tự chèn nên xóa entry cũ nhất.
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

  /** Trả về giá trị từ cache, hoặc load, lưu cache rồi trả về. */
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
