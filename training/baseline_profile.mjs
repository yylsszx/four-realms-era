// baseline_profile.mjs — v6 基线：各 tick 阶段耗时 + 军团行为统计
// ── DOM stub（与 headless.mjs 相同）──
globalThis.document = globalThis.document || {
  readyState: 'complete',
  getElementById: () => ({ innerHTML: '', style: {}, textContent: '' }),
  createElement: () => ({ getContext: () => null, style: {} }),
  addEventListener: () => { },
  querySelectorAll: () => [],
  body: { appendChild: () => { } },
};
globalThis.window = globalThis.window || { addEventListener: () => { }, devicePixelRatio: 1, innerWidth: 800, innerHeight: 600 };
globalThis.localStorage = globalThis.localStorage || { getItem: () => null, setItem: () => { }, removeItem: () => { } };
globalThis.requestAnimationFrame = globalThis.requestAnimationFrame || (() => 0);
import { state } from '../js/core.js';
import { startNewGame } from '../js/setup.js';
import { civsEconomyTick, purgeDeleted, coloniesTick, figuresTick } from '../js/civs.js';
import { loyaltyTick, fragmentationCheck, cultureTick } from '../js/loyalty.js';
import { aiTick, AI } from '../js/ai.js';
import { militaryTick, occupationTick, checkAnnexations } from '../js/military.js';
import { armiesTick, initArmies, ensureStanding } from '../js/armies.js';
import { diplomacyTick, updateContacts } from '../js/diplomacy.js';
import { pressureTick, techWaveTick, cycleTick, issueTick, memeticsTick, riftsTick, snapshotTick, randomEventsTick, dominanceTick } from '../js/global.js';
import { wondersTick } from '../js/wonders.js';

const phases = [
  ['economy', () => civsEconomyTick()],
  ['loyalty', () => loyaltyTick()],
  ['ai', () => aiTick()],
  ['armies', () => armiesTick()],
  ['military', () => militaryTick()],
  ['occupation', () => occupationTick()],
  ['diplomacy', () => diplomacyTick()],
  ['misc', () => { coloniesTick(); figuresTick(); }],
  ['global', () => { pressureTick(); techWaveTick(); cycleTick(); issueTick(); if (state.gameTime % 2 === 0) memeticsTick(); if (state.gameTime % 5 === 0) riftsTick(); snapshotTick(); randomEventsTick(); if (state.gameTime % 45 === 0) dominanceTick(); }],
];

function profileRun(label, { civs = 10, turns = 3000, armies = true, seed = 2024 } = {}) {
  const cost = new Map();
  const t00 = performance.now();
  startNewGame({ seed, width: 1600, height: 1000, initialCivs: civs, richness: 1.2, eventFrequency: 1, terrain: 0.7, raceMods: null });
  AI.backend = 'qtable';
  initArmies();
  if (armies && !state.armySystem.enabled) { state.armySystem.enabled = true; ensureStanding(); }
  let missions = {}, maxArmies = 0, battles = 0, expansions = 0;
  for (let tick = 0; tick < turns; tick++) {
    if (state.victory) break;
    state.gameTime++;
    const t = state.gameTime;
    for (const [name, fn] of phases) {
      const t0 = performance.now();
      fn();
      cost.set(name, (cost.get(name) || 0) + (performance.now() - t0));
    }
    if (t % 2 === 0) { const t0 = performance.now(); cultureTick(); cost.set('culture', (cost.get('culture') || 0) + (performance.now() - t0)); }
    if (t % 5 === 0) { const t0 = performance.now(); wondersTick(); cost.set('wonders', (cost.get('wonders') || 0) + (performance.now() - t0)); }
    if (t % 10 === 0) updateContacts();
    if (t % 15 === 0) for (const c of state.civs) if ((c.id + t) % 15 === 0) fragmentationCheck(c);
    if (t % 20 === 0) { checkAnnexations(); purgeDeleted(); }
    // 统计
    if (t % 50 === 0) {
      for (const a of state.armies) missions[a.mission] = (missions[a.mission] || 0) + 1;
      maxArmies = Math.max(maxArmies, state.armies.length);
    }
  }
  const total = performance.now() - t00;
  const rows = [...cost.entries()].sort((a, b) => b[1] - a[1]);
  console.log(`\n=== ${label}: ${state.gameTime} 回合 / ${total.toFixed(0)}ms → ${(total / state.gameTime).toFixed(2)} ms/turn ===`);
  for (const [k, v] of rows) console.log(`  ${k.padEnd(12)} ${v.toFixed(0).padStart(6)}ms  ${(v / total * 100).toFixed(1)}%`);
  console.log('  军团峰值:', maxArmies, ' 任务分布:', JSON.stringify(missions));
  console.log('  存活:', state.civs.filter(c => !c.isDeleted).length, ' 格子归属变化: 无主', state.grid.owner.reduce((s, o) => s + (o === 0 ? 1 : 0), 0));
  console.log('  战斗次数:', state.stats.battles, ' 占领:', state.grid.occPhase.reduce((s, p) => s + (p > 0 ? 1 : 0), 0), '格处于军管/过渡');
  return total;
}

profileRun('基线·军队开·10 文明·3000 回合', { civs: 10, turns: 3000, armies: true });
profileRun('对照·军队关·10 文明·3000 回合', { civs: 10, turns: 3000, armies: false });
