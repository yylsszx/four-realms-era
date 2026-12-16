// ═══════════════════════════════════════════════════════════
// ai_features.js — 神经决策系统 · 共享观测特征层（单一事实来源）
//
// 供三方共用，保证「训练数据 ↔ 浏览器推理」观测空间完全一致：
//   1. training/collect.mjs   无头对局数据采集（教师 = Q表AI）
//   2. js/ai_neural.js        浏览器神经网络推理（PyTorch 训练导出）
//   3. training/model.py      网络结构按此维度定义（经 manifest 校验）
//
// 架构（MicroStar 式 AlphaStar-lite，适配文明引擎）：
//   观测 = [自身实体向量 37d] + [邻邦实体 7×14d] + [全局向量 8d]
//   动作 = 宏观国策(5) → 战和(3×邻邦) / 政策(4) / 扩张门(1)  自回归
//
// 规范：所有特征有界（约 [-2, 2]），NaN/Infinity 一律归零。
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U } from './core.js';
import { civStrength, centroid } from './civs.js';
import { relOf, hasTreaty, treatiesOf, warsOf } from './diplomacy.js';

export const SPEC_VERSION = 'v1';
export const SELF_DIM = 37;
export const PAIR_DIM = 14;
export const GLOBAL_DIM = 8;
export const MAX_OTHERS = 7;
export const N_STRATEGIES = 5;

const fin = (v) => (Number.isFinite(v) ? v : 0);
const log10 = (x) => Math.log10(Math.max(1e-9, x));
const RACE_IDX = { human: 0, calamity: 1, nether: 2, end: 3 };
const POLICY_IDX = { coexist: 0, isolate: 1, assimilate: 2, exterminate: 3 };
const CYCLE_IDX = { prosperity: 0, recession: 1, depression: 2, recovery: 3 };
const PHASE_IDX = { stable: 0, warning: 1, crisis: 2, critical: 3 };

// 维度规范（训练与推理必须一致，勿改动数值含义）
export const FEATURE_SPEC = {
  self: [
    'logRelPower', 'warCount', 'fatigue', 'stability', 'happiness',
    'overExtension', 'foodPerCapita', 'threatLog', 'globalPressure', 'pressurePhase',
    'popDensity', 'popRatio', 'tech', 'stage', 'militaryPower',
    'materials', 'energy', 'foodStock', 'techRes', 'cohesion',
    'culture', 'leaderQuality', 'reforms', 'colonies', 'treatyCount',
    'warLead', 'contactedCount', 'eraTime',
    'raceH', 'raceC', 'raceN', 'raceE',                      // one-hot ×4
    'stratExpand', 'stratDevelop', 'stratWar', 'stratConsolidate', 'stratColonize', // one-hot ×5
  ],
  pair: [
    'relPowerLog', 'relScore', 'atWar', 'warLead', 'alliance',
    'nonAggression', 'isMyVassal', 'isMyOverlord', 'milRatioLog', 'distance',
    'rpCoexist', 'rpIsolate', 'rpAssimilate', 'rpExterminate', // one-hot ×4
  ],
  global: [
    'pressure', 'phase', 'waveIndex', 'waveActive',
    'cycleProsperity', 'cycleRecession', 'cycleDepression', 'cycleRecovery', // one-hot ×4
  ],
};

function adminCapacity(civ) {
  return 18 + civ.tech * 0.35 + civ.reforms * 9 + civ.stage * 8;
}

// 我方在某段交战关系中的战分领先
function myLeadIn(civ, r) {
  return r.a === civ.id ? (r.warScoreA - r.warScoreB) : (r.warScoreB - r.warScoreA);
}

// ─────────────────────────── 自身特征（37 维） ───────────────────────────
export function extractSelf(civ, out = new Float32Array(SELF_DIM)) {
  out.fill(0);
  const wars = warsOf(civ.id);
  const myS = civStrength(civ);

  // 接触邻邦
  const contacted = [];
  for (const o of state.civs) {
    if (o.id === civ.id || o.isDeleted) continue;
    if (relOf(civ.id, o.id).contact) contacted.push(o);
  }
  // 相对国力（对接触邻邦均值）
  let relPow = 1;
  if (contacted.length) {
    let sum = 0;
    for (const o of contacted) sum += civStrength(o);
    relPow = myS / (sum / contacted.length);
  }
  out[0] = fin(log10(Math.max(0.05, relPow)) / 1.3);
  out[1] = fin(Math.min(wars.length, 2) / 2);
  out[2] = fin(civ.military.fatigue / 100);
  out[3] = fin(civ.economy.stability);
  out[4] = fin(civ.economy.happiness);

  const terr = civ.territory.length;
  out[5] = fin(U.clamp(terr / Math.max(1, adminCapacity(civ)) - 1, -1, 2));
  const foodPer = civ.resources.food / Math.max(1, civ.population * 0.5);
  out[6] = fin(U.clamp(foodPer, 0, 3) / 1.5 - 1);

  // 最大威胁（接触邻邦军力比 + 交战加权）
  let threat = 0;
  for (const o of contacted) {
    const ratio = o.military.power / Math.max(1, civ.military.power);
    threat = Math.max(threat, ratio * (relOf(civ.id, o.id).war ? 1.5 : 1));
  }
  out[7] = fin(U.clamp(Math.log2(Math.max(0.03, threat)), -3, 3) / 3);

  out[8] = fin(state.globalPressure / CONFIG.globalPressure.maxPressure);
  out[9] = fin((PHASE_IDX[state.pressurePhase] ?? 0) / 3);
  out[10] = fin(U.clamp(civ.population / Math.max(1, terr) / 2, 0, 1));
  out[11] = fin(U.clamp(civ.population / Math.max(1, civ.popCap), 0, 1.5));
  out[12] = fin(log10(1 + civ.tech) / 3);
  out[13] = fin(civ.stage / 5);
  out[14] = fin(log10(1 + civ.military.power) / 3);
  out[15] = fin(log10(1 + civ.resources.materials) / 3);
  out[16] = fin(log10(1 + civ.resources.energy) / 3);
  out[17] = fin(log10(1 + civ.resources.food) / 3);
  out[18] = fin(log10(1 + civ.resources.techRes) / 2.7);
  out[19] = fin(civ.cohesion);
  out[20] = fin(civ.culture / 1.6);
  out[21] = fin(civ.leader?.quality ?? 0.5);
  out[22] = fin(Math.min(civ.reforms, 10) / 8);
  out[23] = fin((civ.colonies?.length || 0) / 3);
  out[24] = fin(Math.min(treatiesOf(civ.id).length, 6) / 6);

  let lead = 0;
  for (const w of wars) lead += myLeadIn(civ, w.rel);
  out[25] = fin(U.clamp(lead / 10, -1, 1));
  out[26] = fin(Math.min(contacted.length, 7) / 7);
  out[27] = fin(Math.min(state.gameTime / 1000, 3));

  const ri = RACE_IDX[civ.race] ?? 0;
  out[28 + ri] = 1;
  const strat = civ.ai?.strat;
  if (strat >= 0 && strat < N_STRATEGIES) out[32 + strat] = 1;
  return out;
}

// ─────────────────────────── 双边特征（14 维） ───────────────────────────
export function extractPair(civ, other, out = new Float32Array(PAIR_DIM)) {
  out.fill(0);
  const myS = civStrength(civ), oS = civStrength(other);
  const r = relOf(civ.id, other.id);
  out[0] = fin(log10(Math.max(0.05, myS / Math.max(1, oS))) / 1.3);
  out[1] = fin((r?.score ?? 0) / 100);
  out[2] = r?.war ? 1 : 0;
  out[3] = fin(U.clamp((r ? myLeadIn(civ, r) : 0) / 10, -1, 1));
  out[4] = hasTreaty(civ.id, other.id, 'alliance') ? 1 : 0;
  out[5] = hasTreaty(civ.id, other.id, 'non_aggression') ? 1 : 0;
  out[6] = other.overlord === civ.id ? 1 : 0;
  out[7] = civ.overlord === other.id ? 1 : 0;
  out[8] = fin(U.clamp(Math.log2(Math.max(0.03, other.military.power / Math.max(1, civ.military.power))), -3, 3) / 3);

  const g = state.grid;
  const a = centroid(civ), b = centroid(other);
  if (g && a && b) {
    const diag = Math.hypot(g.w, g.h) || 1;
    out[9] = fin(U.clamp(Math.hypot(a.x - b.x, a.y - b.y) / diag, 0, 1));
  }
  const rp = POLICY_IDX[civ.racePolicy?.[other.race] ?? 'coexist'] ?? 0;
  out[10 + rp] = 1;
  return out;
}

// ─────────────────────────── 全局特征（8 维） ───────────────────────────
export function extractGlobal(out = new Float32Array(GLOBAL_DIM)) {
  out.fill(0);
  out[0] = fin(state.globalPressure / CONFIG.globalPressure.maxPressure);
  out[1] = fin((PHASE_IDX[state.pressurePhase] ?? 0) / 3);
  out[2] = fin((state.wave.index + 1) / 10);
  out[3] = state.wave.active ? 1 : 0;
  out[4 + (CYCLE_IDX[state.cycle.phase] ?? 0)] = 1;
  return out;
}

// ─────────────────────────── 组装完整观测 ───────────────────────────
// opts.include: 需强制纳入实体槽的文明 id（战和评估的目标邦交，排在最前）
// 返回 { self, others[7×14], mask[7], global } —— 与 PyTorch 输入一一对应
export function buildObs(civ, opts = {}) {
  const include = opts.include || [];
  const g = state.grid;

  // 候选：接触的邻邦；排序 = include 优先 → 军力威胁降序 → 邦交分升序
  const candidates = [];
  for (const o of state.civs) {
    if (o.id === civ.id || o.isDeleted) continue;
    const r = relOf(civ.id, o.id);
    if (!r.contact) continue;
    const threat = o.military.power / Math.max(1, civ.military.power) * (r.war ? 2 : 1);
    candidates.push({ o, r, threat });
  }
  candidates.sort((A, B) => {
    const ia = include.indexOf(A.o.id), ib = include.indexOf(B.o.id);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    if (B.threat !== A.threat) return B.threat - A.threat;
    return A.r.score - B.r.score;
  });
  const chosen = candidates.slice(0, MAX_OTHERS);
  const includeSet = new Set(chosen.map(c => c.o.id));

  const self = extractSelf(civ);
  const others = new Float32Array(MAX_OTHERS * PAIR_DIM);
  const mask = new Float32Array(MAX_OTHERS);
  for (let i = 0; i < chosen.length; i++) {
    extractPair(civ, chosen[i].o, others.subarray(i * PAIR_DIM, (i + 1) * PAIR_DIM));
    mask[i] = 1;
  }
  const global_ = extractGlobal();
  return { self, others, mask, global: global_, ids: [...includeSet], grid: g };
}
