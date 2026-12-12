import { equal, ok } from "node:assert/strict";
import { randomInt } from "node:crypto";
import { writeFileSync } from "node:fs";

const models = ["gpt-6.3-astra", "gemini-4-neon-high", "gpt-6.2-sol"];
const brief = `Audit this synthetic workload using only the supplied evidence. In 200 words
or fewer, identify any budget breach and its limiter, or explain why no change
is warranted. Cite numbers, preserve behavior and specify a falsifiable check.
Distinguish simulated data, local measurements and predictions. Omit model names.`;

function web() {
  const html = '<main id="hero"></main><script src="app.js"></script>';
  const bytes = Bun.gzipSync(html).byteLength;
  const receive = (start: number, size: number) => start + 100 + size / 1000;
  const htmlEnd = receive(0, bytes);
  const scriptEnd = receive(htmlEnd, 400_000);
  const heroStart = scriptEnd + 200;
  const heroEnd = receive(heroStart, 300_000);
  return `Cold visit. Show the selected hero within 800 ms. The server knows its URL.
HTML: ${html}
After startup work, app.js inserts the image. It also handles navigation.
Measured gzip bytes of the synthetic HTML: ${bytes}. All other data is simulated.
Requests each pay 100 ms latency plus transfer at 1,000 bytes/ms on a shared link.
Timeline in ms: HTML ends ${htmlEnd}, script ends ${scriptEnd}, hero request
starts ${heroStart}, finishes ${heroEnd.toFixed(3)}. Decode and paint take 40 ms more.`;
}

function frames() {
  const trace = Array.from({ length: 12 }, (_, frame) => {
    const rebuild = frame % 4 === 3 ? 14 : 0;
    return [frame, 3, rebuild, 4, 2];
  });
  return `60 Hz logo animation, every frame must present on time. Simulated
sequential stages in ms [frame, simulation, rebuild geometry, draw, present]:
${JSON.stringify(trace)}
The path is fixed until resize. Every fourth tick changes only tint and
invalidates the geometry cache. The displayed tint must track the animation.`;
}

function typing(history: number) {
  const requests = [0, 8, 16, 24, 32];
  let freeAt = 0;
  const trace = requests.map((arrival) => {
    const start = Math.max(arrival, freeAt);
    freeAt = start + 1 + history * 0.001;
    return [arrival, start, freeAt];
  });
  return `Native editor simulation. Each keystroke must complete within 16 ms
of arrival. A serial UI queue applies the edit (1 ms) and
rebuilds a searchable index for ${history} history rows (0.001 ms per row)
before reporting completion. Search can lag by 100 ms. Every edit and its
ordering matter. Synthetic [arrival, start, completion] timestamps in ms:
${JSON.stringify(trace)}`;
}

function build() {
  const compiler = new Bun.Transpiler({ loader: "ts" });
  const source = Array.from({ length: 100 }, (_, i) => `export const token${i}:number = ${i}`).join(
    "\n",
  );
  const expected = compiler.transformSync(source);
  ok(expected.includes("token99"));
  const samples: number[] = [];
  for (let round = 0; round < 10; round++) {
    const start = performance.now();
    const artifacts = Array.from({ length: 64 }, () => compiler.transformSync(source));
    const elapsed = performance.now() - start;
    for (const output of artifacts) equal(output, expected);
    if (round > 0) samples.push(Number(elapsed.toFixed(4)));
  }
  return `Synthetic build of 64 locales. All need the same shared tokens module,
with identical source and options. Each locale separately runs
compiler.transformSync(source) on 100 TypeScript exports. The budget allows
one transform per distinct input/options pair per build. Local Bun ${Bun.version}
${process.platform}/${process.arch} measurements for 64 in-memory transforms in ms
after one warmup: ${JSON.stringify(samples)}. Outputs matched byte-for-byte.
No disk writes, packaging or locale-specific compilation were timed.`;
}

function freeze() {
  const scenarios = {
    web: web(),
    frames: frames(),
    typing: typing(12_000),
    build: build(),
    control: typing(500),
  };
  const cases = Object.entries(scenarios).map(([id, description]) => ({
    id,
    prompt: `${brief}\n\n${description}`,
  }));
  const schedule = models.map((_, round) => [...models.slice(round), ...models.slice(0, round)]);
  console.log(JSON.stringify({ cases, schedule }, null, 2));
}

async function blind(file: string, keyFile: string) {
  const reports: unknown = await Bun.file(file).json();
  ok(reports && typeof reports === "object" && !Array.isArray(reports));
  const entries = Object.entries(reports);
  equal(entries.length, models.length);
  for (const [model, report] of entries) {
    ok(models.includes(model) && typeof report === "string" && report.trim());
    ok(
      !/\b(astra|neon|sol|gpt|gemini|codex|openai|antigravity)\b/i.test(report),
      "Remove provider labels before grading",
    );
  }
  const key: Record<string, string> = {};
  const blinded: Record<string, string> = {};
  for (const id of ["A", "B", "C"]) {
    const entry = entries.splice(randomInt(entries.length), 1)[0];
    ok(entry);
    key[id] = entry[0];
    blinded[id] = entry[1];
  }
  writeFileSync(keyFile, JSON.stringify(key), { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify(blinded, null, 2));
}

const [action, file, keyFile] = Bun.argv.slice(2);
if (action === "freeze" && !file) freeze();
else if (action === "blind" && file && keyFile) await blind(file, keyFile);
else throw new Error("Usage: replay.ts freeze | blind <reports.json> <new-key.json>");
