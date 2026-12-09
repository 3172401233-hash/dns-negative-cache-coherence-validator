import { RecursiveResolver } from './resolver.js';

export class ResolverFleet {
  constructor({ size, clock, upstream, maxBytes, resolverOptions = {} }) {
    this.clock = clock;
    this.upstream = upstream;
    this.resolvers = Array.from({ length: size }, (_, index) => new RecursiveResolver({
      id: `r${index}`,
      clock,
      upstream,
      maxBytes,
      ...resolverOptions,
    }));
    this.invalidationLog = [];
  }

  get size() {
    return this.resolvers.length;
  }

  resolver(index) {
    return this.resolvers[index];
  }

  async lookup(index, name, type, options) {
    return this.resolvers[index].lookup(name, type, options);
  }

  invalidate(names, reason = 'manual') {
    const affected = [...new Set(names)];
    const at = this.clock.now();
    let removed = 0;
    for (const resolver of this.resolvers) {
      removed += resolver.invalidate(affected);
    }
    this.invalidationLog.push({ at, names: affected, reason, removed });
    return removed;
  }

  sweep() {
    let removed = 0;
    for (const resolver of this.resolvers) {
      removed += resolver.cache.sweep();
    }
    return removed;
  }

  answerFingerprint(answer) {
    if (!answer.ok) {
      return `error:${answer.error ?? answer.rcode}`;
    }
    if (answer.kind === 'negative') {
      return `negative:${answer.rcode}`;
    }
    const records = answer.type === 'CNAME'
      ? answer.records.filter((record) => record.type === 'CNAME')
      : answer.records.filter((record) => record.type !== 'CNAME');
    const values = records.map((record) => record.value)
      .sort();
    return `positive:${values.join(',')}`;
  }

  async probeAll(name, type) {
    const probes = this.resolvers.map((resolver) => resolver.lookup(name, type));
    if (this.clock.drainPending) {
      await this.clock.drainPending(250);
    }
    await Promise.all(probes);
    const cachedProbes = this.resolvers.map((resolver) => resolver.lookup(name, type));
    if (this.clock.drainPending) {
      await this.clock.drainPending(250);
    }
    return Promise.all(cachedProbes);
  }

  async converged(name, type, expectedFingerprint) {
    const answers = await this.probeAll(name, type);
    return answers.every((answer) => answer.ok && this.answerFingerprint(answer) === expectedFingerprint);
  }

  expectedFingerprint(truth) {
    if (truth.kind === 'negative') {
      return `negative:${truth.rcode}`;
    }
    const values = truth.records
      .map((record) => record.value)
      .sort();
    return `positive:${values.join(',')}`;
  }

  getStats() {
    return this.resolvers.map((resolver) => resolver.getStats());
  }

  aggregateStats() {
    const stats = this.getStats();
    return stats.reduce((total, item) => {
      for (const [key, value] of Object.entries(item)) {
        if (key === 'id') {
          continue;
        }
        if (typeof value === 'number') {
          total[key] = (total[key] ?? 0) + value;
        }
      }
      total.cache = total.cache ?? {
        entries: 0,
        usedBytes: 0,
        maxBytes: item.cache.maxBytes,
        positiveHits: 0,
        negativeHits: 0,
        misses: 0,
        evictions: 0,
        expired: 0,
      };
      total.cache.entries += item.cache.entries;
      total.cache.usedBytes = Math.max(total.cache.usedBytes, item.cache.usedBytes);
      total.cache.positiveHits += item.cache.positiveHits;
      total.cache.negativeHits += item.cache.negativeHits;
      total.cache.misses += item.cache.misses;
      total.cache.evictions += item.cache.evictions;
      total.cache.expired += item.cache.expired;
      return total;
    }, {});
  }
}
