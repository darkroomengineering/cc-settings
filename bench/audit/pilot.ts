import { deepStrictEqual } from "node:assert";
import { render } from "./workload.ts";

function screen(size: number) {
  const directory = Array.from({ length: size }, (_, id) => ({ id, label: `row-${id}` }));
  directory.push({ id: 0, label: "duplicate" });
  const events = Array.from({ length: 4096 }, (_, i) => (i * 31) % (size + 1));
  const expected = events.map((id) => (id === size ? "Unknown" : `row-${id}`));
  function measure() {
    const start = performance.now();
    const labels = render(events, directory);
    const elapsed = performance.now() - start;
    deepStrictEqual(labels, expected);
    return elapsed;
  }
  return { directoryEntries: directory.length, measure, samples: [] as number[] };
}

const screens = [screen(4), screen(2048)];
for (const item of screens) {
  for (let warmup = 0; warmup < 5; warmup++) item.measure();
}
for (let round = 0; round < 9; round++) {
  for (const item of screens) item.samples.push(item.measure());
}
console.log(JSON.stringify({ bun: Bun.version, os: process.platform, arch: process.arch }));
for (const { directoryEntries, samples } of screens) {
  const sorted = samples.toSorted((a, b) => a - b);
  console.log(
    JSON.stringify({
      directoryEntries,
      events: 4096,
      samplesMs: samples,
      medianMs: sorted[4],
      rangeMs: [sorted[0], sorted.at(-1)],
    }),
  );
}
