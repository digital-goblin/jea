// npm run sim -- --seed 7 --bidders 300 --lots 40
// Runs one simulated auction event in memory and prints what happened.

import { MemoryStore } from '../src/store.ts';
import { runSimulation } from './simulate.ts';

const arg = (name: string, fallback: number): number => {
  const i = process.argv.indexOf(`--${name}`);
  const n = i >= 0 ? Number(process.argv[i + 1]) : fallback;
  return Number.isFinite(n) ? n : fallback;
};

const result = await runSimulation({
  seed: arg('seed', 1),
  bidders: arg('bidders', 200),
  lots: arg('lots', 30),
  makeStore: (clock) => new MemoryStore(clock),
});

console.log(JSON.stringify(result, null, 2));
if (result.violations.length > 0) {
  console.error(`\n${result.violations.length} violations. Replay with --seed ${result.seed}.`);
  process.exit(1);
}
