import { ResolverFleet } from './fleet.js';
import { AuthoritativeUpstream } from './upstream.js';
import { VirtualClock } from './virtual-clock.js';
import { mulberry32 } from './rng.js';

const NAME_COUNT = 36;
const FLEET_SIZE = 8;
const CACHE_BYTES = 16_384;
const TICK_MS = 250;
const MAX_REQUEST_WINDOW_MS = 210;
const SIMULATION_MS = 80_000;
const RECOVERY_AT = 60_000;

const PHASES = [
  { at: 0, name: 'initial' },
  { at: 15_000, name: 'nxdomain' },
  { at: 30_000, name: 'nodata' },
  { at: 45_000, name: 'stale-address' },
  { at: RECOVERY_AT, name: 'recovered' },
];

function nameFor(index) {
  if (index < 12) {
    return `svc${index}.example.test`;
  }
  if (index < 24) {
    return `alias${index - 12}.example.test`;
  }
  return `edge${index - 24}.example.test`;
}

function nameIndex(name) {
  if (name.startsWith('svc')) {
    return Number(name.slice(3, name.indexOf('.')));
  }
  if (name.startsWith('alias')) {
    return Number(name.slice(5, name.indexOf('.'))) + 12;
  }
  return Number(name.slice(4, name.indexOf('.'))) + 24;
}

function cnameTarget(index, phase) {
  return `target-${phase}-${index}.pool.example.test`;
}

function buildScenario(seed) {
  const clock = new VirtualClock(0);
  const rng = mulberry32(seed);
  const upstream = new AuthoritativeUpstream({ clock, rng });
  const schedule = PHASES.map((phase) => ({ ...phase }));

  applyPhase(upstream, schedule[0].name);
  let appliedPhases = 1;
  upstream.setTimeoutRate('edge0.example.test', 'A', 0.35);
  upstream.setTimeoutRate('edge3.example.test', 'A', 0.25);

  return { clock, rng, upstream, schedule, appliedPhases };
}

function applyPhase(upstream, phase) {
  upstream.setState(phase, (zone) => {
    for (let index = 0; index < NAME_COUNT; index += 1) {
      const name = nameFor(index);
      if (phase === 'nxdomain') {
        zone.setNegative(name, 'A', 'NXDOMAIN', 5000, 2500);
        zone.setNegative(name, 'CNAME', 'NXDOMAIN', 5000, 2500);
        continue;
      }
      if (phase === 'nodata') {
        zone.setNegative(name, 'A', 'NODATA', 5000, 1800);
        zone.setNegative(name, 'CNAME', 'NODATA', 5000, 1800);
        continue;
      }
      const prefix = phase === 'stale-address' ? '203.0.113' : '198.51.100';
      const address = `${prefix}.${(index % 50) + 1}`;
      const ttlMs = phase === 'initial' ? 10_000 : phase === 'stale-address' ? 7000 : 6000;
      if (index >= 12 && index < 24) {
        const target = cnameTarget(index, phase);
        zone.setCname(name, target, ttlMs);
        zone.setRecord(target, 'A', [{ type: 'A', value: address }], ttlMs);
      } else {
        zone.setRecord(name, 'A', [{ type: 'A', value: address }], ttlMs);
      }
    }
  });
}

function truthFor(name, type, phase) {
  const baseIndex = nameIndex(name);
  if (phase === 'nxdomain') {
    return { kind: 'negative', rcode: 'NXDOMAIN' };
  }
  if (phase === 'nodata') {
    return { kind: 'negative', rcode: 'NODATA' };
  }
  const prefix = phase === 'stale-address' ? '203.0.113' : '198.51.100';
  const value = `${prefix}.${(baseIndex % 50) + 1}`;
  if (type === 'CNAME') {
    if (baseIndex < 12 || baseIndex >= 24) {
      return { kind: 'negative', rcode: 'NODATA' };
    }
    return {
      kind: 'positive',
      records: [{ type: 'CNAME', value: cnameTarget(baseIndex, phase) }],
    };
  }
  return {
    kind: 'positive',
    records: [{ type, value }],
  };
}

function fingerprint(truth) {
  if (truth.kind === 'negative') {
    return `negative:${truth.rcode}`;
  }
  const values = truth.records.map((record) => record.value).sort();
  return `positive:${values.join(',')}`;
}

function answerFingerprint(answer) {
  if (!answer.ok) {
    return `error:${answer.error ?? answer.rcode}`;
  }
  if (answer.kind === 'negative') {
    return `negative:${answer.rcode}`;
  }
  const values = fingerprintRecords(answer)
    .map((record) => record.value)
    .sort();
  return `positive:${values.join(',')}`;
}

function fingerprintRecords(answer) {
  if (answer.type === 'CNAME') {
    return answer.records.filter((record) => record.type === 'CNAME');
  }
  return answer.records.filter((record) => record.type !== 'CNAME');
}

function percentile(values, p) {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
}

function phaseAt(schedule, at) {
  let current = schedule[0].name;
  for (const phase of schedule) {
    if (at >= phase.at) {
      current = phase.name;
    }
  }
  return current;
}

async function runWorkload({ scenario, fleet, seed, recordAnswer, baseline = false, endMs = SIMULATION_MS }) {
  const { clock, rng, schedule, upstream } = scenario;
  let pending = [];

  const applyDuePhases = () => {
    while (
      scenario.appliedPhases < schedule.length
      && clock.now() >= schedule[scenario.appliedPhases].at
    ) {
      const phase = schedule[scenario.appliedPhases];
      applyPhase(upstream, phase.name);
      if (!baseline) {
        const names = Array.from({ length: NAME_COUNT }, (_, index) => nameFor(index));
        fleet.invalidate(names, `phase:${phase.name}`);
      }
      scenario.appliedPhases += 1;
    }
  };

  const pump = async () => {
    const current = [...pending];
    await Promise.all(current);
    pending = pending.filter((promise) => !current.includes(promise));
  };

  while (clock.now() + 1e-9 < endMs) {
    applyDuePhases();
    await pump();
    const tickRemainingMs = TICK_MS - (clock.now() % TICK_MS);
    if (tickRemainingMs < MAX_REQUEST_WINDOW_MS) {
      await clock.advanceAndSettle(tickRemainingMs);
      continue;
    }
    const requestCount = 2 + Math.floor(rng() * 2);
    for (let request = 0; request < requestCount; request += 1) {
      const hot = rng() < 0.92;
      const nameIndex = rng() < 0.92
        ? Math.floor(rng() * 3)
        : Math.floor(rng() * NAME_COUNT);
      const resolverIndex = hot ? nameIndex % FLEET_SIZE : Math.floor(rng() * FLEET_SIZE);
      const name = nameFor(nameIndex);
      const isAlias = nameIndex >= 12 && nameIndex < 24;
      const type = isAlias && rng() < 0.12 ? 'CNAME' : 'A';
      const issuedAt = clock.now();
      const promise = fleet.lookup(resolverIndex, name, type).then((answer) => {
        const completionPhase = phaseAt(schedule, clock.now());
        if (completionPhase !== phaseAt(schedule, issuedAt)) {
          return;
        }
        const expected = fingerprint(truthFor(name, type, completionPhase));
        recordAnswer({
          at: issuedAt,
          completedAt: clock.now(),
          resolver: resolverIndex,
          name,
          type,
          phase: completionPhase,
          expected,
          actual: answerFingerprint(answer),
          ok: answer.ok,
          cached: answer.cached === true,
          elapsedMs: answer.elapsedMs,
          error: answer.error ?? null,
        });
      });
      pending.push(promise);
    }
    const step = Math.ceil(Math.min(TICK_MS, endMs - clock.now()));
    if (step <= 0) {
      break;
    }
    await clock.advanceAndSettle(step);
    while (pending.length > 0) {
      await pump();
    }
  }
  await pump();
}

async function measureConvergence(fleet, scenario) {
  const { clock } = scenario;
  const deadline = RECOVERY_AT + 5000;
  let probeAt = RECOVERY_AT + 250;
  while (probeAt <= deadline) {
    await clock.advance(250);
    const probeName = nameFor(0);
    const expected = fingerprint(truthFor(probeName, 'A', 'recovered'));
    const probes = fleet.resolvers.map((resolver) => resolver.lookup(probeName, 'A'));
    await clock.drainPending(250);
    const answers = await Promise.all(probes);
    const fingerprints = new Set(answers.map(answerFingerprint));
    if (fingerprints.size === 1 && fingerprints.has(expected)) {
      return {
        converged: true,
        convergenceMs: clock.now() - RECOVERY_AT,
      };
    }
    probeAt += 250;
  }
  return {
    converged: false,
    convergenceMs: clock.now() - RECOVERY_AT,
  };
}

async function measureCheckpoint(fleet, scenario, at, name) {
  const answers = await fleet.probeAll(name, 'A');
  const truthPhase = phaseAt(scenario.schedule, scenario.clock.now());
  const expectedFingerprint = fingerprint(truthFor(name, 'A', truthPhase));
  const fingerprints = new Set(answers.map(answerFingerprint));
  return {
    at,
    name,
    actualAt: scenario.clock.now(),
    consistent: fingerprints.size === 1 && fingerprints.has(expectedFingerprint),
    expected: expectedFingerprint,
    fingerprints: [...fingerprints],
  };
}

async function runMainSimulation(seed) {
  const scenario = buildScenario(seed);
  const fleet = new ResolverFleet({
    size: FLEET_SIZE,
    clock: scenario.clock,
    upstream: scenario.upstream,
    maxBytes: CACHE_BYTES,
  });
  const answers = [];
  const consistency = [];
  const segments = [
    { endAt: 12_000, probeName: nameFor(10) },
    { endAt: 27_000, probeName: nameFor(0) },
    { endAt: 42_000, probeName: nameFor(0) },
    { endAt: 57_000, probeName: nameFor(10) },
    { endAt: RECOVERY_AT, probeName: null },
  ];
  let segmentSeed = seed;
  for (const segment of segments) {
    await runWorkload({
      scenario,
      fleet,
      seed: segmentSeed,
      recordAnswer: (answer) => answers.push(answer),
      endMs: segment.endAt,
    });
    segmentSeed += 17;
    if (segment.probeName) {
      consistency.push(await measureCheckpoint(fleet, scenario, segment.endAt, segment.probeName));
    }
  }
  while (
    scenario.appliedPhases < scenario.schedule.length
    && scenario.clock.now() >= scenario.schedule[scenario.appliedPhases].at
  ) {
    const phase = scenario.schedule[scenario.appliedPhases];
    applyPhase(scenario.upstream, phase.name);
    fleet.invalidate(
      Array.from({ length: NAME_COUNT }, (_, index) => nameFor(index)),
      `phase:${phase.name}`,
    );
    scenario.appliedPhases += 1;
  }
  const convergence = await measureConvergence(fleet, scenario);
  await runWorkload({
    scenario,
    fleet,
    seed: seed + 101,
    recordAnswer: (answer) => answers.push(answer),
    endMs: 75_000,
  });
  consistency.push(await measureCheckpoint(fleet, scenario, 75_000, nameFor(10)));
  await runWorkload({
    scenario,
    fleet,
    seed: seed + 202,
    recordAnswer: (answer) => answers.push(answer),
    endMs: SIMULATION_MS,
  });
  return { scenario, fleet, answers, consistency, convergence };
}

function summarize(answers, fleet, baselineAnswers, convergence, consistency, scenario) {
  const correct = answers.filter((answer) => answer.ok && answer.actual === answer.expected);
  const wrong = answers.filter((answer) => answer.ok && answer.actual !== answer.expected);
  const errors = answers.filter((answer) => !answer.ok);
  const cacheHits = answers.filter((answer) => answer.cached);
  const negativeAnswers = answers.filter((answer) => answer.actual.startsWith('negative:'));
  const stats = fleet.aggregateStats();
  const negativeHitRate = negativeAnswers.length === 0
    ? 0
    : stats.cache.negativeHits / negativeAnswers.length;
  const maxMemory = Math.max(...fleet.getStats().map((item) => item.cache.usedBytes));

  return {
    totalRequests: answers.length,
    correctAnswers: correct.length,
    wrongAnswers: wrong.length,
    wrongSamples: wrong.slice(0, 20),
    errorAnswers: errors.length,
    wrongAnswerRate: wrong.length / answers.length,
    cacheHitP99Ms: percentile(cacheHits.map((answer) => answer.lookupCostMs ?? 0), 99),
    negativeAnswerCount: negativeAnswers.length,
    negativeCacheHits: stats.cache.negativeHits,
    negativeHitRate,
    upstreamQueries: stats.upstreamQueries,
    baselineUpstreamQueries: baselineAnswers.length,
    upstreamQueryRatio: stats.upstreamQueries / baselineAnswers.length,
    maxCacheBytes: maxMemory,
    cacheLimitBytes: stats.cache.maxBytes,
    cacheWithinLimit: fleet.getStats().every((item) => item.cache.usedBytes <= item.cache.maxBytes),
    evictions: stats.cache.evictions,
    convergence,
    consistency,
    allConsistent: consistency.every((item) => item.consistent),
    invalidations: fleet.invalidationLog,
    upstreamEvents: scenario.upstream.events,
    resolverStats: fleet.getStats(),
  };
}

export async function runSimulation(seed = 42) {
  const main = await runMainSimulation(seed);
  const { scenario: mainScenario, fleet, answers, consistency, convergence } = main;

  const baselineScenario = buildScenario(seed + 997);
  const baselineFleet = new ResolverFleet({
    size: FLEET_SIZE,
    clock: baselineScenario.clock,
    upstream: baselineScenario.upstream,
    maxBytes: 1,
  });
  const baselineAnswers = [];
  await runWorkload({
    scenario: baselineScenario,
    fleet: baselineFleet,
    seed: seed + 997,
    recordAnswer: (answer) => baselineAnswers.push(answer),
    baseline: true,
  });

  return summarize(
    answers,
    fleet,
    baselineAnswers,
    convergence,
    consistency,
    mainScenario,
  );
}

export const simulatorConstants = {
  NAME_COUNT,
  FLEET_SIZE,
  CACHE_BYTES,
  SIMULATION_MS,
  RECOVERY_AT,
  TICK_MS,
};
