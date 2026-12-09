import { DnsCache } from '../src/cache.js';

class RealClock {
  now() {
    return performance.now();
  }
}

const clock = new RealClock();
const cache = new DnsCache({ maxBytes: 256 * 1024, clock });
const count = 20_000;

for (let index = 0; index < count; index += 1) {
  cache.putPositive(
    `name${index}.bench.example.test`,
    'A',
    [{ type: 'A', value: `198.51.100.${(index % 250) + 1}` }],
    60_000,
    1,
  );
}

for (let index = 0; index < 1000; index += 1) {
  cache.get(`name${index}.bench.example.test`, 'A');
}

const samples = [];
for (let index = 0; index < count; index += 1) {
  const start = performance.now();
  cache.get(`name${index}.bench.example.test`, 'A');
  samples.push(performance.now() - start);
}

const sorted = samples.sort((a, b) => a - b);
const p50 = sorted[Math.floor(sorted.length * 0.5)];
const p95 = sorted[Math.floor(sorted.length * 0.95)];
const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))];
const max = sorted[sorted.length - 1];
const summary = cache.snapshot();

const result = {
  operations: samples.length,
  p50Ms: Number(p50.toFixed(4)),
  p95Ms: Number(p95.toFixed(4)),
  p99Ms: Number(p99.toFixed(4)),
  maxMs: Number(max.toFixed(4)),
  cacheEntries: summary.entries,
  usedBytes: summary.usedBytes,
  maxBytes: summary.maxBytes,
  pass: p99 <= 3,
};

console.log(JSON.stringify(result, null, 2));
if (!result.pass) {
  process.exitCode = 1;
}
