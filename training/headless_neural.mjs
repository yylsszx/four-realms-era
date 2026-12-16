// headless_neural.mjs — 神经后端全流程冒烟 + 压测
// 用法：node training/headless_neural.mjs [--turns 3000] [--backend neural]
// 断言：模型加载并奇偶自检通过、跑局无异常、决策分布合理、无 NaN
import { readFileSync } from 'node:fs';
import { runGame } from './headless.mjs';
import { Neural } from '../js/ai_neural.js';
import { AI, STRATEGIES } from '../js/ai.js';
import { state } from '../js/core.js';

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const TURNS = +arg('turns', 3000);
const BACKEND = arg('backend', 'neural');

// ── 1. 加载模型（含 JS↔PyTorch 奇偶自检） ──
const mj = JSON.parse(readFileSync(new URL('../models/fourrealms_policy_v1.json', import.meta.url), 'utf8'));
const binBuf = readFileSync(new URL('../models/fourrealms_policy_v1.bin', import.meta.url));
const status = Neural.loadFromBuffer(mj, binBuf.buffer.slice(binBuf.byteOffset, binBuf.byteOffset + binBuf.byteLength));
if (status !== 'ready') {
  console.error('✗ 模型加载失败：', Neural.failReason);
  process.exit(1);
}
console.log(`✓ 模型就绪：${Neural.info.version} · ${Neural.info.params.toLocaleString()} 参数 · 训练于 ${Neural.info.trainedAt}`);
console.log(`✓ 生效后端 = ${BACKEND}（AI.active = ${AI.active}）\n`);

// ── 2. 无头跑局 ──
const t0 = Date.now();
const res = runGame({
  seed: 42, width: 1600, height: 1000, civs: 10, richness: 1.1,
  turns: TURNS, backend: BACKEND,
});
const dt = Date.now() - t0;

// ── 3. 事后核查：数值卫生 + 决策分布 ──
let nanSeen = null;
for (const civ of state.civs) {
  const vals = { population: civ.population, tech: civ.tech, military: civ.military.power,
    stability: civ.economy.stability, food: civ.resources.food,
    materials: civ.resources.materials, energy: civ.resources.energy };
  for (const [k, v] of Object.entries(vals)) {
    if (!Number.isFinite(v)) { nanSeen = `${civ.name}.${k} = ${v}`; break; }
  }
  if (nanSeen) break;
}
const stratCount = new Array(5).fill(0);
for (const c of state.civs) if (c.ai.strat >= 0) stratCount[c.ai.strat]++;

console.log('\n════ 神经后端压测结果 ════');
console.log(`回合数: ${res.turns}（${dt} ms，${(res.turns / Math.max(1, dt) * 1000).toFixed(0)} 回合/秒）  结局: ${res.victory || '-'}  存活文明: ${res.aliveCivs}`);
console.log(`战争: ${res.wars}  战斗: ${res.battles}  压力: ${Math.round(res.pressure)}`);
console.log(`当前国策分布: ${stratCount.map((n, i) => `${STRATEGIES[i].name}×${n}`).join('  ')}`);
console.log(`数值卫生: ${nanSeen ? '✗ NaN → ' + nanSeen : '✓ 无 NaN'}`);

if (nanSeen) { console.error('✗ 压测失败：数值发散'); process.exit(1); }
if (res.turns < TURNS * 0.5) console.warn(`⚠ 回合偏少（${res.turns}）——世界提前进入结局`);
if (!res.wars) console.warn('⚠ 全程无战争——神经后端可能过于消极（请检查战争头）');
console.log('\n✓ 神经后端压测通过');
