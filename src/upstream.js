import { DEFAULTS } from './config.js';

export class UpstreamError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'UpstreamError';
    this.code = code;
  }
}

export class AuthoritativeUpstream {
  constructor({ clock, rng, baseLatencyMs = 5, jitterMs = 0 }) {
    this.clock = clock;
    this.rng = rng;
    this.baseLatencyMs = baseLatencyMs;
    this.jitterMs = jitterMs;
    this.zones = new Map();
    this.phaseAt = 0;
    this.phaseName = 'initial';
    this.events = [];
    this.queryCount = 0;
    this.timeoutRates = new Map();
    this.blackhole = false;
  }

  setRecord(name, type, records, ttlMs) {
    if (!this.zones.has(name)) {
      this.zones.set(name, new Map());
    }
    this.zones.get(name).set(type, {
      kind: 'positive',
      records: records.map((record) => ({ ...record })),
      ttlMs,
    });
  }

  setCname(name, target, ttlMs) {
    this.setRecord(name, 'CNAME', [{ type: 'CNAME', value: target }], ttlMs);
  }

  setNegative(name, type, rcode, ttlMs, soaNegativeTtlMs = ttlMs) {
    if (!this.zones.has(name)) {
      this.zones.set(name, new Map());
    }
    this.zones.get(name).set(type, {
      kind: 'negative',
      rcode,
      ttlMs,
      soaNegativeTtlMs,
    });
  }

  setState(phaseName, zonesBuilder) {
    this.phaseName = phaseName;
    this.phaseAt = this.clock.now();
    this.zones.clear();
    zonesBuilder(this);
    this.events.push({
      at: this.clock.now(),
      phase: phaseName,
    });
  }

  setTimeoutRate(name, type, rate) {
    this.timeoutRates.set(`${name}|${type}`, rate);
  }

  setBlackhole(enabled) {
    this.blackhole = enabled;
  }

  lookup(name, type) {
    const nameRecords = this.zones.get(name);
    if (!nameRecords) {
      return {
        kind: 'negative',
        rcode: 'NXDOMAIN',
        ttlMs: DEFAULTS.negativeTtlMaxMs,
        soaNegativeTtlMs: DEFAULTS.negativeTtlMaxMs,
      };
    }
    const exactRecord = nameRecords.get(type);
    if (exactRecord?.kind === 'negative') {
      return { ...exactRecord };
    }
    if (exactRecord) {
      return {
        ...exactRecord,
        records: exactRecord.records ? exactRecord.records.map((record) => ({ ...record })) : undefined,
      };
    }
    const cname = nameRecords.get('CNAME');
    if (cname && type !== 'CNAME' && !nameRecords.has(type)) {
      return {
        kind: 'positive',
        records: cname.records,
        ttlMs: cname.ttlMs,
        cnameTarget: cname.records[0].value,
      };
    }
    return {
      kind: 'negative',
      rcode: 'NODATA',
      ttlMs: DEFAULTS.negativeTtlMaxMs,
      soaNegativeTtlMs: DEFAULTS.negativeTtlMaxMs,
    };
  }

  async query(name, type) {
    this.queryCount += 1;
    if (this.blackhole) {
      await this.clock.sleep(DEFAULTS.upstreamTimeoutMs);
      throw new UpstreamError('upstream blackholed', 'BLACKHOLE');
    }
    const timeoutRate = this.timeoutRates.get(`${name}|${type}`) ?? 0;
    if (this.rng() < timeoutRate) {
      await this.clock.sleep(DEFAULTS.upstreamTimeoutMs);
      throw new UpstreamError('upstream timeout', 'TIMEOUT');
    }
    const latency = Math.ceil(this.baseLatencyMs + this.rng() * this.jitterMs);
    await this.clock.sleep(latency);
    const answer = this.lookup(name, type);
    return {
      ...answer,
      name,
      type,
      upstreamAt: this.clock.now(),
    };
  }
}
