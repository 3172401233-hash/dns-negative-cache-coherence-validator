import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DnsCache } from '../src/cache.js';

class Clock {
  constructor() {
    this.value = 0;
  }

  now() {
    return this.value;
  }
}

describe('DnsCache', () => {
  it('expires positive and negative entries strictly at TTL', () => {
    const clock = new Clock();
    const cache = new DnsCache({ maxBytes: 4096, clock });
    cache.putPositive('a.test', 'A', [{ type: 'A', value: '198.51.100.1' }], 100, 1);
    cache.putNegative('b.test', 'A', 'NXDOMAIN', 200, 1);
    clock.value = 100;
    assert.equal(cache.get('a.test', 'A'), null);
    assert.ok(cache.get('b.test', 'A'));
    clock.value = 200;
    assert.equal(cache.get('b.test', 'A'), null);
  });

  it('replaces contradictory positive and negative entries', () => {
    const clock = new Clock();
    const cache = new DnsCache({ maxBytes: 4096, clock });
    cache.putNegative('a.test', 'A', 'NODATA', 100, 1);
    cache.putPositive('a.test', 'A', [{ type: 'A', value: '198.51.100.1' }], 100, 1);
    assert.equal(cache.get('a.test', 'A').kind, 'positive');
    cache.putNegative('a.test', 'A', 'NXDOMAIN', 100, 1);
    assert.equal(cache.get('a.test', 'A').kind, 'negative');
  });

  it('purges every type for a name and bumps generation', () => {
    const clock = new Clock();
    const cache = new DnsCache({ maxBytes: 4096, clock });
    cache.putPositive('a.test', 'A', [{ type: 'A', value: '198.51.100.1' }], 100, 1);
    cache.putPositive('a.test', 'AAAA', [{ type: 'AAAA', value: '2001:db8::1' }], 100, 1);
    const removed = cache.purgeName('a.test');
    assert.equal(removed, 2);
    assert.equal(cache.get('a.test', 'A'), null);
    assert.equal(cache.get('a.test', 'AAAA'), null);
    assert.equal(cache.generation, 2);
  });

  it('keeps memory under the fixed byte budget using LRU eviction', () => {
    const clock = new Clock();
    const cache = new DnsCache({ maxBytes: 500, clock });
    for (let index = 0; index < 12; index += 1) {
      cache.putPositive(
        `name-${index}.test`,
        'A',
        [{ type: 'A', value: `198.51.100.${index}` }],
        1000,
        1,
      );
      assert.ok(cache.snapshot().usedBytes <= 500);
    }
    assert.ok(cache.snapshot().evictions > 0);
  });
});
