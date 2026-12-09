// Keeps N threads busy until killed, like a game's worker threads.
import { availableParallelism } from 'node:os';
import { isMainThread, Worker } from 'node:worker_threads';

if (isMainThread) {
  const threads = Number(process.argv[2] ?? availableParallelism());
  for (let i = 0; i < threads; i++) new Worker(new URL(import.meta.url));
} else {
  let x = 1;
  for (;;) x = Math.sqrt(x * 1.0000001 + 1);
}
