// debug_probe.mjs — 对比两后端的扩张/国策/战和遥测（诊断用）
import { readFileSync } from 'node:fs';
import { runGame } from './headless.mjs';
import { Neural } from '../js/ai_neural.js';

const mj = JSON.parse(readFileSync(new URL('../models/fourrealms_policy_v3.json', import.meta.url), 'utf8'));
const binBuf = readFileSync(new URL('../models/fourrealms_policy_v3.bin', import.meta.url));

async function probe(backend, loadModel) {
  if (loadModel && Neural.status !== 'ready') {
    Neural.loadFromBuffer(mj, binBuf.buffer.slice(binBuf.byteOffset, binBuf.byteOffset + binBuf.byteLength));
  }
  const c = { expandFired: 0, expandTried: 0, macro: [0, 0, 0, 0, 0], warRecs: 0 };
  const res = runGame({
    seed: 42, width: 1600, height: 1000, civs: 10, richness: 1.1, turns: 1200, backend,
    telemetry: (r) => {
      if (r.kind === 'expand') { c.expandTried++; if (r.action === 1) c.expandFired++; }
      if (r.kind === 'macro') c.macro[r.action]++;
      if (r.kind === 'war') c.warRecs++;
    },
  });
  const rate = (c.expandFired / Math.max(1, c.expandTried)).toFixed(3);
  console.log(
    backend.padEnd(7), '扩张成功率:', rate,
    '(' + c.expandFired + '/' + c.expandTried + ')',
    '国策分布:', c.macro.join(','),
    '战和评估数:', c.warRecs, '战争:', res.wars, '存活:', res.aliveCivs,
  );
}

await probe('qtable', false);
await probe('neural', true);
await probe('hybrid', false);
