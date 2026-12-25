// ═══════════════════════════════════════════════════════════
// headless.mjs — Node 无头对局运行器（真实引擎，零 DOM 依赖）
//
// 用途：
//   · collect.mjs          —— Q表教师局 → 行为克隆训练集
//   · headless_neural.mjs  —— 神经后端冒烟/压测（3000 回合稳定性）
//
// 游戏模块在顶层不触碰 DOM（已核验）；resetState 内的一处 DOM
// 访问由本文件的 document 兜底 stub 满足。
// 回合编排与 js/main.js doTick 完全一致（仅去掉渲染与自动存档）。
// ═══════════════════════════════════════════════════════════

// ── DOM stub（必须在调用任何游戏函数之前；模块导入期无人碰 DOM） ──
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

// ── 游戏模块导入（与 main.js 同序） ──
import { state } from '../js/core.js';
import { startNewGame } from '../js/setup.js';
import { civsEconomyTick, purgeDeleted, coloniesTick, figuresTick } from '../js/civs.js';
import { loyaltyTick, fragmentationCheck, cultureTick } from '../js/loyalty.js';
import { aiTick, AI, setTelemetry } from '../js/ai.js';
import { militaryTick, occupationTick, checkAnnexations } from '../js/military.js';
import { armiesTick, initArmies, ensureStanding } from '../js/armies.js';
import { diplomacyTick, updateContacts } from '../js/diplomacy.js';
import { pressureTick, techWaveTick, cycleTick, issueTick, memeticsTick, riftsTick, snapshotTick, randomEventsTick, dominanceTick } from '../js/global.js';
import { wondersTick } from '../js/wonders.js';

function doTick() {
  state.gameTime++;
  const t = state.gameTime;
  civsEconomyTick();
  loyaltyTick();
  aiTick();
  armiesTick();   // v5 可视集团军
  militaryTick();
  occupationTick();
  diplomacyTick();
  coloniesTick();
  figuresTick();
  if (t % 2 === 0) cultureTick();
  if (t % 5 === 0) wondersTick();
  if (t % 10 === 0) updateContacts();
  if (t % 15 === 0) {
    for (const civ of state.civs) {
      if ((civ.id + t) % 15 === 0) fragmentationCheck(civ);
    }
  }
  if (t % 20 === 0) { checkAnnexations(); purgeDeleted(); }
  pressureTick();
  techWaveTick();
  cycleTick();
  issueTick();
  if (t % 2 === 0) memeticsTick();
  if (t % 5 === 0) riftsTick();
  snapshotTick();
  randomEventsTick();
  if (t % 45 === 0) dominanceTick();
}

/**
 * 无头跑一局。
 * @param {object} opts
 *   seed, width, height, civs, richness, freq, terrain —— 开局参数
 *   turns            最大回合数
 *   backend          'qtable' | 'neural' | 'hybrid'（须先自行注入模型）
 *   telemetry        fn(record) —— ai.js 决策遥测
 *   everyTurn        fn(state, tick) —— 每回合回调（可中断：返回 false 停止）
 * @returns {{turns, aliveCivs, stats}}
 */
export function runGame(opts = {}) {
  const {
    seed = (Math.random() * 999999) | 0,
    width = 1200, height = 800, civs = 5,
    richness = 1.0, freq = 1.0, terrain = 0.6,
    turns = 2800, backend = 'qtable',
    armies = false,
    telemetry = null, everyTurn = null,
  } = opts;

  startNewGame({ seed, width, height, initialCivs: civs, richness, eventFrequency: freq, terrain, raceMods: null });
  AI.backend = backend;
  initArmies();   // v5 Bus 挂接（宣战动员等）
  if (armies && !state.armySystem.enabled) { state.armySystem.enabled = true; ensureStanding(); }   // v6: 直接置位（setArmySystem 的动员逻辑对 headless 冗余）+ 常备军建制

  // 挂遥测（collect.mjs 用）
  if (telemetry) setTelemetry(telemetry);

  let tick = 0;
  for (; tick < turns; tick++) {
    if (state.victory) break;
    doTick();
    if (everyTurn && everyTurn(state, tick) === false) break;
  }

  return {
    turns: tick,
    victory: state.victory?.type || null,
    aliveCivs: state.civs.filter(c => !c.isDeleted).length,
    born: state.stats.born, dead: state.stats.dead,
    wars: state.stats.wars, treaties: state.stats.treaties,
    battles: state.stats.battles,
    pressure: state.globalPressure,
  };
}

