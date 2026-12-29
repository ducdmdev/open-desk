import { performance } from 'node:perf_hooks';
import { setTimeout as pause } from 'node:timers/promises';
import { FIXED_ERROR, keyOf, reaches, shopTickets, signIn } from '@scripts/example-shop.ts';

const base = process.env.DESK_URL ?? 'http://localhost:5185';
const LONGEST_START_SECONDS = 120;

async function step<T>(what: string, work: () => Promise<T>): Promise<T> {
  const from = performance.now();
  const done = await work();
  console.log(`${what}: yes, after ${Math.round((performance.now() - from) / 1_000)} s`);
  return done;
}

async function patiently<T>(work: () => Promise<T>): Promise<T> {
  for (let second = 0; second < LONGEST_START_SECONDS; second += 1) {
    const found = await work().catch(() => null);
    if (found !== null) return found;
    await pause(1_000);
  }
  return work();
}

async function release(): Promise<void> {
  const response = await fetch(`${base}/demo/release`, { method: 'POST' });
  if (response.status !== 200) throw new Error(`the release was refused: ${response.status} ${await response.text()}`);
}

const alice = await step('The desk answers and lets alice in', () => patiently(() => signIn(base, 'alice')));
const key = await step('An error became a ticket', () =>
  patiently(async () => keyOf(await shopTickets(alice), FIXED_ERROR)),
);
await step(`${key} waits for production, as staging runs its fix`, () => reaches(alice, key, 'ready-on-staging'));
await release();
await step(`${key} is closed, as production runs its fix`, () => reaches(alice, key, 'closed'));
