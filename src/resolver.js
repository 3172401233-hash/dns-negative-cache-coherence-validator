import { DnsCache, cacheKey } from './cache.js';
import { DEFAULTS, clampNegativeTtl } from './config.js';
import { UpstreamError } from './upstream.js';

export class RecursiveResolver {
  constructor({
    id,
    clock,
    upstream,
    maxBytes,
    retryCount = DEFAULTS.upstreamRetryCount,
    refreshRatio = DEFAULTS.refreshRatio,
    maxCnameHops = DEFAULTS.maxCnameHops,
  }) {
    this.id = id;
    this.clock = clock;
    this.upstream = upstream;
    this.retryCount = retryCount;
    this.refreshRatio = refreshRatio;
    this.maxCnameHops = maxCnameHops;
    this.cache = new DnsCache({ maxBytes, clock });
    this.inflight = new Map();
    this.metrics = {
      total: 0,
      cacheHits: 0,
      upstreamQueries: 0,
      errors: 0,
      timeouts: 0,
      refreshes: 0,
      singleFlightMerged: 0,
    };
  }

  async lookup(name, type, options = {}) {
    const startedAt = this.clock.now();
    this.metrics.total += 1;
    try {
      const result = await this.resolve(name, type, options);
      result.resolverId = this.id;
      result.elapsedMs = this.clock.now() - startedAt;
      result.lookupCostMs = result.cached ? 0 : result.elapsedMs;
      return result;
    } catch (error) {
      this.metrics.errors += 1;
      if (error.code === 'TIMEOUT') {
        this.metrics.timeouts += 1;
      }
      return {
        ok: false,
        name,
        type,
        rcode: 'SERVFAIL',
        error: error.code ?? error.name,
        resolverId: this.id,
        elapsedMs: this.clock.now() - startedAt,
        cached: false,
      };
    }
  }

  async resolve(name, type, options = {}) {
    const allowStale = options.allowStale === true;
    let currentName = name;
    const chain = [];
    const visited = new Set();
    const cnameRecords = [];
    for (let hop = 0; hop <= this.maxCnameHops; hop += 1) {
      if (visited.has(currentName)) {
        return this.failure(name, type, 'CNAME_LOOP');
      }
      visited.add(currentName);

      const entry = this.cache.get(currentName, type);
      if (entry) {
        this.metrics.cacheHits += 1;
        if (this.needsRefresh(entry) && !allowStale) {
          this.backgroundRefresh(currentName, type, entry.generation);
        }
        const answer = this.entryToAnswer(entry);
        if (answer.kind === 'negative') {
          return this.finalAnswer({ ...answer, name, chain, cnameRecords });
        }
        const cname = answer.records.find((record) => record.type === 'CNAME');
        if (!cname) {
          return this.finalAnswer({ ...answer, name, chain, cnameRecords });
        }
        cnameRecords.push(cname);
        chain.push({ name: currentName, target: cname.value, ttlMs: answer.ttlMs });
        if (type === 'CNAME') {
          return this.finalAnswer({ ...answer, name, chain, cnameRecords });
        }
        currentName = cname.value;
        continue;
      }

      const answer = await this.fetchThrough(currentName, type);
      if (!answer.ok) {
        return answer;
      }
      if (answer.kind === 'negative') {
        if (chain.length > 0) {
          this.cache.putNegative(name, type, answer.rcode, answer.ttlMs, this.cache.generation);
        }
        return this.finalAnswer({ ...answer, name, chain, cnameRecords });
      }
      const cname = answer.records.find((record) => record.type === 'CNAME');
      if (!cname) {
        return this.finalAnswer({ ...answer, name, chain, cnameRecords });
      }
      cnameRecords.push(cname);
      chain.push({ name: currentName, target: cname.value, ttlMs: answer.ttlMs });
      if (type === 'CNAME') {
        return this.finalAnswer({ ...answer, name, chain, cnameRecords });
      }
      currentName = cname.value;
    }
    return this.failure(name, type, 'CNAME_TOO_LONG');
  }

  finalAnswer(answer) {
    if (answer.kind !== 'positive' || answer.cnameRecords.length === 0) {
      delete answer.cnameRecords;
      return answer;
    }
    if (answer.type === 'CNAME') {
      answer.records = answer.cnameRecords.slice(-1);
      delete answer.cnameRecords;
      return answer;
    }
    answer.records = [...answer.cnameRecords, ...answer.records];
    delete answer.cnameRecords;
    return answer;
  }

  needsRefresh(entry) {
    if (entry.kind !== 'positive') {
      return false;
    }
    const age = this.clock.now() - entry.storedAt;
    return age >= entry.ttlMs * this.refreshRatio;
  }

  backgroundRefresh(name, type, generation) {
    const key = cacheKey(name, type);
    if (this.inflight.has(key)) {
      return;
    }
    this.metrics.refreshes += 1;
    const promise = this.fetchOne(name, type, { generation })
      .catch((error) => {
        this.metrics.errors += 1;
        if (error.code === 'TIMEOUT') {
          this.metrics.timeouts += 1;
        }
        return null;
      });
    this.inflight.set(key, promise);
    promise.finally(() => {
      if (this.inflight.get(key) === promise) {
        this.inflight.delete(key);
      }
    });
  }

  async fetchThrough(name, type, refreshContext) {
    const key = cacheKey(name, type);
    const existing = this.inflight.get(key);
    if (existing) {
      this.metrics.singleFlightMerged += 1;
      return existing;
    }
    const promise = this.fetchOne(name, type, refreshContext);
    this.inflight.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.inflight.get(key) === promise) {
        this.inflight.delete(key);
      }
    }
  }

  async fetchOne(name, type, refreshContext) {
    let lastError;
    for (let attempt = 0; attempt <= this.retryCount; attempt += 1) {
      try {
        this.metrics.upstreamQueries += 1;
        const answer = await this.upstream.query(name, type);
        const currentGeneration = this.cache.generation;
        const generationChanged = refreshContext
          && currentGeneration !== refreshContext.generation;
        if (generationChanged) {
          return this.failure(name, type, 'GENERATION_STALE');
        }
        return this.storeAnswer(name, type, answer, currentGeneration);
      } catch (error) {
        lastError = error instanceof UpstreamError
          ? error
          : new UpstreamError(error.message, 'UPSTREAM');
      }
    }
    throw lastError;
  }

  storeAnswer(name, type, answer, generation = this.cache.generation) {
    if (answer.kind === 'negative') {
      const ttlMs = clampNegativeTtl(answer.soaNegativeTtlMs ?? answer.ttlMs);
      this.cache.putNegative(name, type, answer.rcode, ttlMs, generation);
      return {
        ok: true,
        kind: 'negative',
        name,
        type,
        rcode: answer.rcode,
        ttlMs,
        cached: false,
        lookupCostMs: 0,
      };
    }
    this.cache.putPositive(name, type, answer.records, answer.ttlMs, generation);
    return {
      ok: true,
      kind: 'positive',
      rcode: 'NOERROR',
      name,
      type,
      records: answer.records,
      ttlMs: answer.ttlMs,
      cached: false,
      lookupCostMs: 0,
    };
  }

  entryToAnswer(entry) {
    if (entry.kind === 'negative') {
      return {
        ok: true,
        name: entry.name,
        type: entry.type,
        rcode: entry.rcode,
        kind: 'negative',
        ttlMs: entry.expiresAt - this.clock.now(),
        cached: true,
        lookupCostMs: 0,
      };
    }
    return {
      ok: true,
      name: entry.name,
      type: entry.type,
      rcode: 'NOERROR',
      kind: 'positive',
      records: entry.records,
      ttlMs: entry.expiresAt - this.clock.now(),
      cached: true,
      lookupCostMs: 0,
    };
  }

  failure(name, type, error) {
    return {
      ok: false,
      name,
      type,
      rcode: 'SERVFAIL',
      error,
      cached: false,
    };
  }

  invalidate(names) {
    let removed = 0;
    for (const name of names) {
      removed += this.cache.purgeName(name);
    }
    return removed;
  }

  getStats() {
    return {
      id: this.id,
      ...this.metrics,
      cache: this.cache.snapshot(),
      inflight: this.inflight.size,
    };
  }
}
