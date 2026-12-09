import { runSimulation } from '../src/simulator.js';

const seed = Number(process.argv[2] ?? 42);
const result = await runSimulation(seed);
console.log(JSON.stringify(result, null, 2));
