import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import {instantiateGrader} from '../edge/runtime.js';

const bytes = await readFile(new URL('../edge/avenquellis-grader-runtime.wasm', import.meta.url));
const grade = await instantiateGrader(await WebAssembly.compile(bytes));
const {question, answer} = JSON.parse(await readFile(new URL('../examples/checked-gcd.json', import.meta.url)));
const times = [];
const start = performance.now();
for (let i = 0; i < 25_000; i++) {
  const before = performance.now();
  const result = grade.assess(question, answer);
  times.push(performance.now() - before);
  assert.equal(result.status, 'verified_certificate');
  assert.equal(result.score, 10);
}
const elapsedMs = Math.round(performance.now() - start);
times.sort((a, b) => a - b);
console.log(JSON.stringify({
  scope: 'Sequential WASM grading of one fixed certificate. No network, provider calls or browser concurrency.',
  count: times.length, elapsedMs, p95Ms: +times[23749].toFixed(3)
}));
