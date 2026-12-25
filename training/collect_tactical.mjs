// ═══════════════════════════════════════════════════════════
// collect_tactical.mjs — 战术网训练数据采集
//   教师 = armies.js 规则决策器（护栏后动作）；观测 = armyObs 36 维
//   产出 training/data/tactical.jsonl：{obs:[36], a:int 0-7}
// 用法：node training/collect_tactical.mjs [--games 6] [--turns 3000]
// ═══════════════════════════════════════════════════════════
import { mkdirSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';
import { runGame } from './headless.mjs';
import { setTacticalTelemetry, ARMY_ACTIONS } from '../js/armies.js';

const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 && args[i + 1] ? +args[i + 1] : def; };
const GAMES = arg('games', 6);
const TURNS = arg('turns', 3000);
const OUT = (args.find(a => a.startsWith('--out=')) || '--out=training/data/tactical.jsonl').slice(6);

const WORLD_CONFIGS = [
  { width: 1200, height: 800, civs: 5, richness: 1.0, terrain: 0.6 },
  { width: 1600, height: 1000, civs: 10, richness: 1.2, terrain: 0.8 },
  { width: 1400, height: 900, civs: 8, richness: 0.7, terrain: 0.95 },
  { width: 1200, height: 800, civs: 6, richness: 1.6, terrain: 0.4 },
];

mkdirSync(OUT.split('/').slice(0, -1).join('/'), { recursive: true });
if (existsSync(OUT)) writeFileSync(OUT, '');

let lineBuf = [];
let counts = new Array(ARMY_ACTIONS.length).fill(0);
const flush = (force = false) => {
  if (!lineBuf.length) return;
  if (lineBuf.length >= 3000 || force) { appendFileSync(OUT, lineBuf.join('\n') + '\n'); lineBuf = []; }
};

const actionIdx = (duty) => { const i = ARMY_ACTIONS.indexOf(duty); return i < 0 ? ARMY_ACTIONS.indexOf('rest') : i; };

setTacticalTelemetry((army, obs, duty) => {
  const a = actionIdx(duty);
  counts[a]++;
  lineBuf.push(JSON.stringify({ obs: Array.from(obs, x => Math.round(x * 1e4) / 1e4), a }));
  flush();
});

for (let g = 0; g < GAMES; g++) {
  const cfg = WORLD_CONFIGS[g % WORLD_CONFIGS.length];
  console.log(`[tactical] 第 ${g + 1}/${GAMES} 局：${cfg.width}×${cfg.height}, ${cfg.civs} 文明, ${TURNS} 回合`);
  const r = runGame({ ...cfg, turns: TURNS, armies: true, seed: 310000 + g * 13 });
  console.log(`[tactical] 局终：回合=${r.turns} 结局=${r.victory || '未触发'} 战=${r.wars} 斗=${r.battles}`);
}

flush(true);
const total = counts.reduce((s, c) => s + c, 0);
console.log(`[tactical] 完成：${total} 样本 · 分布 ${ARMY_ACTIONS.map((n, i) => `${n}:${counts[i]}`).join(' ')}`);
