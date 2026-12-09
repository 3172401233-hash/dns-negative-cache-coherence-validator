import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ResolverFleet } from '../src/fleet.js';
import { AuthoritativeUpstream } from '../src/upstream.js';
import { VirtualClock } from '../src/virtual-clock.js';
import { mulberry32 } from '../src/rng.js';

function createFleet() {
  const clock = new VirtualClock();
  const rng = mulberry32(11);
  const upstream = new AuthoritativeUpstream({ clock, rng });
  upstream.setRecord('svc.test', 'A', [{ type: 'A', value: '203.0.113.5' }], 1000);
  const fleet = new ResolverFleet({
    size: 4,
    clock,
    upstream,
    maxBytes: 4096,
  });
  return { clock, upstream, fleet };
}

describe('ResolverFleet', () => {
  it('invalidates every resolver for affected names', async () => {
    const { clock, fleet } = createFleet();
    const warmups = fleet.resolvers.map((resolver) => resolver.lookup('svc.test', 'A'));
    await clock.drainPending();
    await Promise.all(warmups);
    assert.ok(fleet.getStats().every((stat) => stat.cache.entries > 0));
    fleet.invalidate(['svc.test'], 'test');
    assert.ok(fleet.getStats().every((stat) => stat.cache.entries === 0));
  });

  it('converges all resolvers to the same authoritative answer', async () => {
    const { clock, upstream, fleet } = createFleet();
    upstream.setRecord('svc.test', 'A', [{ type: 'A', value: '198.51.100.5' }], 1000);
    fleet.invalidate(['svc.test'], 'recovery');
    const ok = await fleet.converged('svc.test', 'A', 'positive:198.51.100.5');
    assert.equal(ok, true);
    assert.equal(clock.now() - 0 <= 5000, true);
  });

  it('reports every resolver cache within its fixed memory budget', async () => {
    const { fleet } = createFleet();
    for (const stat of fleet.getStats()) {
      assert.ok(stat.cache.usedBytes <= stat.cache.maxBytes);
    }
  });
});
