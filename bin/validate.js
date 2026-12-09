import { runSimulation } from '../src/simulator.js';

const seed = Number(process.argv[2] ?? 42);
const result = await runSimulation(seed);

const checks = [
  {
    name: 'wrong-negative-or-address-responses',
    pass: result.wrongAnswers === 0,
    actual: result.wrongAnswers,
    required: 0,
  },
  {
    name: 'convergence-within-5s',
    pass: result.convergence.converged && result.convergence.convergenceMs <= 5000,
    actual: result.convergence.convergenceMs,
    required: '<=5000 ms',
  },
  {
    name: 'fleet-answer-consistency',
    pass: result.allConsistent,
    actual: result.consistency,
    required: 'one fingerprint per checkpoint',
  },
  {
    name: 'cache-hit-p99-virtual',
    pass: result.cacheHitP99Ms <= 3,
    actual: result.cacheHitP99Ms,
    required: '<=3 ms',
  },
  {
    name: 'negative-cache-hit-rate',
    pass: result.negativeHitRate >= 0.6,
    actual: Number(result.negativeHitRate.toFixed(4)),
    required: '>=0.60',
  },
  {
    name: 'upstream-query-volume',
    pass: result.upstreamQueryRatio <= 1.2,
    actual: Number(result.upstreamQueryRatio.toFixed(4)),
    required: '<=1.20 of baseline',
  },
  {
    name: 'fixed-memory-limit',
    pass: result.cacheWithinLimit && result.maxCacheBytes <= result.cacheLimitBytes,
    actual: result.maxCacheBytes,
    required: `<=${result.cacheLimitBytes} bytes per resolver`,
  },
];

for (const check of checks) {
  console.log(`${check.pass ? 'PASS' : 'FAIL'} ${check.name}: ${JSON.stringify(check.actual)} (required ${check.required})`);
}

console.log('');
console.log(`requests=${result.totalRequests} correct=${result.correctAnswers} errors=${result.errorAnswers}`);
console.log(`upstream=${result.upstreamQueries} baseline=${result.baselineUpstreamQueries}`);

if (checks.some((check) => !check.pass)) {
  process.exitCode = 1;
}
