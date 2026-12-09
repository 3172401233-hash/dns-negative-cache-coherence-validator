const ENTRY_OVERHEAD_BYTES = 96;
const RECORD_OVERHEAD_BYTES = 40;

function textBytes(value) {
  return Buffer.byteLength(String(value), 'utf8');
}

function entrySize(entry) {
  let size = ENTRY_OVERHEAD_BYTES + textBytes(entry.name) + textBytes(entry.type);
  if (entry.records) {
    for (const record of entry.records) {
      size += RECORD_OVERHEAD_BYTES + textBytes(record.type) + textBytes(record.value);
    }
  }
  if (entry.rcode) {
    size += textBytes(entry.rcode);
  }
  return size;
}

export function cacheKey(name, type) {
  return `${name}|${type}`;
}

export class DnsCache {
  constructor({ maxBytes, clock }) {
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new Error('maxBytes must be a positive finite number');
    }
    this.maxBytes = maxBytes;
    this.clock = clock;
    this.entries = new Map();
    this.usedBytes = 0;
    this.generation = 1;
    this.stats = {
      positiveHits: 0,
      negativeHits: 0,
      misses: 0,
      evictions: 0,
      expired: 0,
      rejectedOversize: 0,
    };
  }

  bumpGeneration() {
    this.generation += 1;
    return this.generation;
  }

  get(name, type) {
    const key = cacheKey(name, type);
    const entry = this.entries.get(key);
    if (!entry) {
      this.stats.misses += 1;
      return null;
    }
    if (entry.expiresAt <= this.clock.now()) {
      this.delete(key);
      this.stats.expired += 1;
      this.stats.misses += 1;
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (entry.kind === 'negative') {
      this.stats.negativeHits += 1;
    } else {
      this.stats.positiveHits += 1;
    }
    return { ...entry, records: entry.records ? entry.records.map((record) => ({ ...record })) : undefined };
  }

  putPositive(name, type, records, ttlMs, generation) {
    if (ttlMs <= 0) {
      return false;
    }
    const key = cacheKey(name, type);
    const existing = this.entries.get(key);
    if (existing && existing.kind === 'negative') {
      this.delete(key);
    }
    const entry = {
      kind: 'positive',
      name,
      type,
      records: records.map((record) => ({ ...record })),
      ttlMs,
      storedAt: this.clock.now(),
      expiresAt: this.clock.now() + ttlMs,
      generation,
    };
    return this.store(key, entry);
  }

  putNegative(name, type, rcode, ttlMs, generation) {
    if (ttlMs <= 0) {
      return false;
    }
    const key = cacheKey(name, type);
    const existing = this.entries.get(key);
    if (existing && existing.kind === 'positive') {
      this.delete(key);
    }
    const entry = {
      kind: 'negative',
      name,
      type,
      rcode,
      ttlMs,
      storedAt: this.clock.now(),
      expiresAt: this.clock.now() + ttlMs,
      generation,
    };
    return this.store(key, entry);
  }

  store(key, entry) {
    const size = entrySize(entry);
    if (size > this.maxBytes) {
      this.stats.rejectedOversize += 1;
      return false;
    }
    if (this.entries.has(key)) {
      this.delete(key);
    }
    this.entries.set(key, entry);
    this.usedBytes += size;
    entry.sizeBytes = size;
    while (this.usedBytes > this.maxBytes && this.entries.size > 1) {
      const oldestKey = this.entries.keys().next().value;
      this.delete(oldestKey);
      this.stats.evictions += 1;
    }
    if (this.usedBytes > this.maxBytes) {
      this.delete(key);
      return false;
    }
    return true;
  }

  delete(key) {
    const entry = this.entries.get(key);
    if (!entry) {
      return;
    }
    this.entries.delete(key);
    this.usedBytes -= entry.sizeBytes ?? entrySize(entry);
  }

  purgeName(name) {
    let removed = 0;
    for (const [key, entry] of [...this.entries]) {
      if (entry.name === name) {
        this.delete(key);
        removed += 1;
      }
    }
    this.bumpGeneration();
    return removed;
  }

  sweep() {
    let removed = 0;
    for (const [key, entry] of [...this.entries]) {
      if (entry.expiresAt <= this.clock.now()) {
        this.delete(key);
        this.stats.expired += 1;
        removed += 1;
      }
    }
    return removed;
  }

  clear() {
    this.entries.clear();
    this.usedBytes = 0;
  }

  snapshot() {
    return {
      entries: this.entries.size,
      usedBytes: this.usedBytes,
      maxBytes: this.maxBytes,
      generation: this.generation,
      ...this.stats,
    };
  }
}
