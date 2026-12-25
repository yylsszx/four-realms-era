// ═══════════════════════════════════════════════════════════
// collect.mjs — 训练数据采集：Q表教师局 → (观测, 动作, 回报) JSONL
//
// 用法：node training/collect.mjs [--games 4] [--turns 2800] [--out training/data/episodes.jsonl]
//
// 产出记录（与 training/train.py 对应）：
//   {kind:'macro',  self[37], others[7×14], mask[7], global[8], action 0-4, return?}
//   {kind:'war',    …, action 0-2, target, atWar}      目标强制槽0
//   {kind:'policy', …, action 0-3}
//   {kind:'expand', …, action 0|1}                     50% 子采样
//   {kind:'reward', civId, turn, reward}                奖励流 → 折扣回报
//
// 回报计算：宏观决策 m_j 的折扣回报 R_j = Σ_{i≥j} γ^{i-j} r_i（γ=0.92），
// 由采集器在局末回填（advantage-weighted BC 的权重来源）。
// ═══════════════════════════════════════════════════════════
import { mkdirSync, writeFileSync, appendFileSync, statSync, existsSync } from 'node:fs';
import { runGame } from './headless.mjs';

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? +args[i + 1] : def;
};
const GAMES = arg('games', 4);
const TURNS = arg('turns', 2800);
const OUT = (args.find(a => a.startsWith('--out=')) || '--out=training/data/episodes.jsonl').slice(6);
const GAMMA = 0.92;

// 世界配置轮换（多样性：不同地图/文明数/压力档）
const WORLD_CONFIGS = [
  { width: 1200, height: 800, civs: 5, richness: 1.0, terrain: 0.6 },
  { width: 1600, height: 1000, civs: 10, richness: 1.2, terrain: 0.8 },
  { width: 1400, height: 900, civs: 8, richness: 0.7, terrain: 0.95 },   // 黑暗森林式
  { width: 1200, height: 800, civs: 6, richness: 1.6, terrain: 0.4 },    // 黄金纪元式
];

mkdirSync(OUT.split('/').slice(0, -1).join('/'), { recursive: true });
if (existsSync(OUT)) writeFileSync(OUT, '');

let counts = { macro: 0, war: 0, policy: 0, expand: 0, reward: 0 };
let lineBuf = [];
const flush = (force = false) => {
  if (!lineBuf.length) return;                     // 空缓冲不写（避免空行）
  if (lineBuf.length >= 2000 || force) {
    appendFileSync(OUT, lineBuf.join('\n') + '\n');
    lineBuf = [];
  }
};

for (let g = 0; g < GAMES; g++) {
  const cfg = WORLD_CONFIGS[g % WORLD_CONFIGS.length];
  // 每局独立累积，局末计算回报并落盘
  const civMacro = new Map();   // civId → [{rec}, ...]（按序）
  const civReward = new Map();  // civId → [r0, r1, ...]（r_i = m_i 之后的奖励）

  const sink = (rec) => {
    if (rec.kind === 'reward') {
      if (!civReward.has(rec.civId)) civReward.set(rec.civId, []);
      civReward.get(rec.civId).push(rec.reward);
      counts.reward++;
      return;
    }
    if (rec.kind === 'expand' && Math.random() > 0.5) return;  // 扩张门 50% 子采样
    if (rec.kind === 'macro') {
      if (!civMacro.has(rec.civId)) civMacro.set(rec.civId, []);
      civMacro.get(rec.civId).push(rec);
      counts.macro++;
      return;   // 宏观记录局末带回报统一落盘
    }
    lineBuf.push(JSON.stringify(rec));
    counts[rec.kind] = (counts[rec.kind] || 0) + 1;
    flush();
  };

  console.log(`[collect] 第 ${g + 1}/${GAMES} 局：seed=?, ${cfg.width}×${cfg.height}, ${cfg.civs} 文明, ${TURNS} 回合（教师=Q表 后端）`);
  const res = runGame({ ...cfg, turns: TURNS, backend: 'qtable', armies: true, telemetry: sink });   // v4：军团开启（探针特征需真实军团数据）

  // 局末：宏观记录 + 折扣回报回填
  for (const [civId, recs] of civMacro) {
    const rs = civReward.get(civId) || [];
    // R_j = Σ_{i≥j} γ^{i-j} r_i （r_i = 决策 m_i 之后至下个决策的奖励）
    const R = new Array(rs.length);
    let acc = 0;
    for (let i = rs.length - 1; i >= 0; i--) {
      acc = rs[i] + GAMMA * acc;
      R[i] = acc;
    }
    for (let j = 0; j < recs.length; j++) {
      const rec = recs[j];
      if (j < R.length) rec.return = Math.round(R[j] * 10000) / 10000;
      lineBuf.push(JSON.stringify(rec));
    }
  }
  flush(true);
  console.log(`[collect] → ${res.turns} 回合, 存活 ${res.aliveCivs}, 结局 ${res.victory || '-'}, 战争 ${res.wars}, 战斗 ${res.battles}`);
}

flush(true);
const size = existsSync(OUT) ? statSync(OUT).size / 1e6 : 0;
console.log(`\n[collect] 完成：${JSON.stringify(counts)}\n[collect] 数据集 ${OUT}（${size.toFixed(1)} MB）`);
