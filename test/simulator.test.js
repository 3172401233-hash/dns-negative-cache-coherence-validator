import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { runSimulation } from '../src/simulator.js';

describe('recovery simulation SLOs', () => {
  it('meets correctness, convergence, hit-rate, upstream and memory objectives', async () => {
    const result = await runSimulation(42);
    assert.equal(result.wrongAnswers, 0);
    assert.equal(result.errorAnswers, 0);
    assert.equal(result.allConsistent, true);
    assert.ok(result.convergence.converged);
    assert.ok(result.convergence.convergenceMs <= 5000);
    assert.ok(result.cacheHitP99Ms <= 3);
    assert.ok(result.negativeHitRate >= 0.6);
    assert.ok(result.upstreamQueryRatio <= 1.2);
    assert.ok(result.cacheWithinLimit);
    assert.ok(result.maxCacheBytes <= result.cacheLimitBytes);
  });
});
