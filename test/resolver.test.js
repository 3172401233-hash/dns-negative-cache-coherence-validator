import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { RecursiveResolver } from '../src/resolver.js';
import { AuthoritativeUpstream, UpstreamError } from '../src/upstream.js';
import { VirtualClock } from '../src/virtual-clock.js';
import { mulberry32 } from '../src/rng.js';

function createHarness() {
  const clock = new VirtualClock();
  const rng = mulberry32(7);
  const upstream = new AuthoritativeUpstream({ clock, rng });
  const resolver = new RecursiveResolver({
    id: 'test',
    clock,
    upstream,
    maxBytes: 8192,
    retryCount: 1,
  });
  return { clock, rng, upstream, resolver };
}

describe('RecursiveResolver', () => {
  it('resolves and caches a CNAME chain with final records', async () => {
    const { clock, upstream, resolver } = createHarness();
    upstream.setCname('alias.test', 'target.test', 1000);
    upstream.setRecord('target.test', 'A', [{ type: 'A', value: '198.51.100.10' }], 1000);
    const lookup = resolver.lookup('alias.test', 'A');
    await clock.drainPending();
    const answer = await lookup;
    assert.equal(answer.rcode, 'NOERROR');
    assert.deepEqual(answer.records.map((record) => record.value), ['target.test', '198.51.100.10']);
    const cached = await resolver.lookup('alias.test', 'A');
    assert.equal(cached.cached, true);
    assert.deepEqual(cached.records.map((record) => record.value), ['target.test', '198.51.100.10']);
  });

  it('caches NXDOMAIN and NODATA with clamped negative TTL', async () => {
    const { clock, upstream, resolver } = createHarness();
    upstream.setNegative('missing.test', 'A', 'NXDOMAIN', 30_000, 30_000);
    const first = resolver.lookup('missing.test', 'A');
    await clock.drainPending();
    assert.equal((await first).ttlMs, 5000);
    const second = await resolver.lookup('missing.test', 'A');
    assert.equal(second.rcode, 'NXDOMAIN');
    assert.equal(second.cached, true);
  });

  it('does not cache upstream timeouts', async () => {
    const { clock, upstream, resolver } = createHarness();
    upstream.setRecord('a.test', 'A', [{ type: 'A', value: '198.51.100.1' }], 1000);
    upstream.setTimeoutRate('a.test', 'A', 1);
    const failed = resolver.lookup('a.test', 'A');
    await clock.drainPending();
    const answer = await failed;
    assert.equal(answer.ok, false);
    assert.equal(answer.error, 'TIMEOUT');
    assert.equal(resolver.cache.snapshot().entries, 0);
    upstream.setTimeoutRate('a.test', 'A', 0);
    const recovered = resolver.lookup('a.test', 'A');
    await clock.drainPending();
    assert.equal((await recovered).ok, true);
  });

  it('coalesces concurrent identical requests with single flight', async () => {
    const { clock, upstream, resolver } = createHarness();
    upstream.setRecord('hot.test', 'A', [{ type: 'A', value: '198.51.100.2' }], 1000);
    const requests = [
      resolver.lookup('hot.test', 'A'),
      resolver.lookup('hot.test', 'A'),
      resolver.lookup('hot.test', 'A'),
    ];
    await clock.drainPending();
    const answers = await Promise.all(requests);
    assert.equal(answers.length, 3);
    assert.equal(upstream.queryCount, 1);
    assert.equal(resolver.metrics.singleFlightMerged, 2);
  });

  it('drops stale refresh results after an invalidation generation bump', async () => {
    const { clock, upstream, resolver } = createHarness();
    upstream.setRecord('a.test', 'A', [{ type: 'A', value: '203.0.113.1' }], 1000);
    const first = resolver.lookup('a.test', 'A');
    await clock.drainPending();
    await first;
    clock.advance(750);
    resolver.backgroundRefresh('a.test', 'A', resolver.cache.generation);
    resolver.cache.purgeName('a.test');
    await clock.drainPending();
    assert.equal(resolver.cache.get('a.test', 'A'), null);
  });
});
