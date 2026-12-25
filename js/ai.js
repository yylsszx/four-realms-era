// ═══════════════════════════════════════════════════════════
// ai.js — 分层文明决策系统（可插拔后端）
//
// 后端（AI.backend，运行时可切）：
//   · qtable  —— 本文件的多层 Q 表（HRL-IM/CBS 式，在线强化学习）
//   · neural  —— PyTorch 训练导出的 MicroStar 式策略网络（js/nn.js 推理）
//   · hybrid  —— 神经网络概率 × Q 表 softmax 集成（网络泛化 + 在线自适应）
//
// 无论何种后端，以下硬约束安全栏始终生效：
//   条约（盟友/互不侵犯不可攻）、两线作战上限、附庸不主动开战、
//   疲劳阈值不启新战、不主动进攻明显强敌、换策 48 回合防抖。
//
// 遥测（setTelemetry）：训练数据采集器挂接后，每个决策点输出
// （观测, 动作, 奖励）——供 PyTorch 行为克隆 / 优势加权训练。
//   详见 training/collect.mjs ↔ training/train.py。
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, rng, addEvent, Bus } from './core.js';
import { TERRAIN, RES, setOwner, cellX, cellY, nearestCivDist } from './world.js';
import { civStrength, borderCells, ensureCache, foundColony, applyReform, collectMods, raceTraits, spawnRandomCiv, isAtWar, centroid } from './civs.js';
import { relOf, declareWar, makePeace, proposeTreaty, hasTreaty, warsOf } from './diplomacy.js';
import { WAR_DOCTRINES, DOCTRINE_IDX, doctrineOf, setDoctrine, warGoalOf, pickWarGoal } from './warfare.js';
import { availableWonders, startWonder, pickWonderFor } from './wonders.js';
import { Neural } from './ai_neural.js';
import { buildObs, updateTrendSnap } from './ai_features.js';
import { dispatchColonizer } from './armies.js';

const THINK = 4;                 // 决策错峰间隔（回合/文明）
// 运行时可调（天机阁·法则注册表接管；缺省回退内置值）
const RT = () => state.aiRuntime || (state.aiRuntime = {});
const A_ = () => RT().alpha ?? 0.12;             // 学习率
const G_ = () => RT().gamma ?? 0.92;             // 折扣因子
const HOLD_ = () => RT().holdTurns ?? 48;         // 换策防抖回合
const EPS_ = () => RT().epsilon ?? 0.12;          // ε-greedy 探索率

// ─────────────────────────── 决策后端（可插拔） ───────────────────────────
export const AI = {
  backend: (() => {
    try {
      const v = (typeof localStorage !== 'undefined') && localStorage.getItem('fre_ai_backend');
      return (v === 'qtable' || v === 'neural' || v === 'hybrid') ? v : 'hybrid';
    } catch (_) { return 'hybrid'; }
  })(),
  // 生效后端：模型未就绪时任何选择都回落 Q 表（永不因模型故障而卡死）
  get active() { return (Neural.ready && this.backend !== 'qtable') ? this.backend : 'qtable'; },
  setBackend(b) {
    if (!['qtable', 'neural', 'hybrid'].includes(b)) return;
    this.backend = b;
    try { localStorage.setItem('fre_ai_backend', b); } catch (_) { }
    Bus.emit('aiBackend');
  },
};

// 后端展示名（UI 用）
export const AI_BACKEND_NAMES = { qtable: 'Q 表 · 分层强化学习', neural: '神经网络 · PyTorch', hybrid: '混合集成（网络×Q表）' };

// 从概率分布采样（用游戏 rng，保持种子确定性）；fallback=分布异常时的兜底动作
function sampleCdf(probs, fallback = 0) {
  let sum = 0;
  for (const p of probs) sum += p;
  if (!(sum > 0) || !Number.isFinite(sum)) return fallback;
  const u = rng.next();
  let c = 0;
  for (let i = 0; i < probs.length; i++) {
    c += probs[i] / sum;
    if (u < c) return i;
  }
  return probs.length - 1;
}
// Q 值行 → softmax 概率（温度 0.35，兼顾锋利与平滑）
function qProbs(Q, s, n, temp = 0.35) {
  let mx = -Infinity;
  for (let a = 0; a < n; a++) { const v = Q[s * n + a]; if (v > mx) mx = v; }
  let sum = 0;
  const out = new Array(n);
  for (let a = 0; a < n; a++) { out[a] = Math.exp((Q[s * n + a] - mx) / temp); sum += out[a]; }
  for (let a = 0; a < n; a++) out[a] /= sum;
  return out;
}
function argmaxArr(arr) { let b = 0, bv = -Infinity; for (let i = 0; i < arr.length; i++) if (arr[i] > bv) { bv = arr[i]; b = i; } return b; }

// ─────────────────────────── 训练遥测（数据采集用） ───────────────────────────
let telemetry = null;
export function setTelemetry(fn) { telemetry = typeof fn === 'function' ? fn : null; }
function emitObs(kind, civ, obs, action, extra = {}) {
  if (!telemetry || !obs) return;
  const r4 = (x) => Math.round(x * 10000) / 10000;
  // macroAct = 该决策时刻实际生效的宏观国策（自回归条件，训练用）
  // 宏观记录本身：action=防抖后生效动作（游戏端防抖在推理端同样保留）
  let macroAct = civ.ai.strat;
  if (kind === 'macro') macroAct = action;
  if (!(macroAct >= 0)) macroAct = 0;
  try {
    telemetry({
      kind, civId: civ.id, race: civ.race, turn: state.gameTime, action, macroAct, ...extra,
      self: Array.from(obs.self, r4), others: Array.from(obs.others, r4),
      mask: Array.from(obs.mask), global: Array.from(obs.global, r4),
    });
  } catch (_) { /* 遥测绝不影响游戏 */ }
}

// ─────────────────────────── 宏观策略定义 ───────────────────────────
export const STRATEGIES = [
  { key: 'EXPAND',     name: '开拓', icon: '◈', color: '#7ec8a9', desc: '积极拓殖，广占沃土' },
  { key: 'DEVELOP',    name: '内政', icon: '❖', color: '#90caf9', desc: '休养生息，兴学重教' },
  { key: 'WAR',        name: '征伐', icon: '⚔', color: '#e05252', desc: '厉兵秣马，剑指四邻' },
  { key: 'CONSOLIDATE',name: '守成', icon: '⛨', color: '#d4a843', desc: '固本培元，消弭内忧' },
  { key: 'COLONIZE',   name: '远殖', icon: '✦', color: '#ff9800', desc: '扬帆远疆，另辟基业' },
];
const SIdx = { EXPAND: 0, DEVELOP: 1, WAR: 2, CONSOLIDATE: 3, COLONIZE: 4 };

// ─────────────────────────── 观测压缩（影响图哈希） ───────────────────────────
// 八维离散 → 混合进制状态码
const OBS_RADIX = [4, 2, 3, 3, 3, 3, 3, 4];  // 7776 状态
const OBS_SIZE = OBS_RADIX.reduce((a, b) => a * b, 1);
// 维度：0相对国力 1交战 2疲劳 3稳定 4疆域 5粮食 6威胁 7全球压力
function obsCode(civ) {
  const wars = warsOf(civ.id);
  const myS = civStrength(civ);

  // 相对国力：对已接触邻邦的均值
  let relPow = 1;
  const contacted = [];
  for (const o of state.civs) {
    if (o.id === civ.id || o.isDeleted) continue;
    const r = relOf(civ.id, o.id);
    if (r.contact) contacted.push(o);
  }
  if (contacted.length) {
    let sum = 0;
    for (const o of contacted) sum += civStrength(o);
    relPow = myS / (sum / contacted.length);
  }
  const d0 = relPow >= 1.6 ? 3 : relPow >= 1.1 ? 2 : relPow >= 0.7 ? 1 : 0;

  const d1 = wars.length > 0 ? 1 : 0;
  const d2 = civ.military.fatigue >= 55 ? 2 : civ.military.fatigue >= 25 ? 1 : 0;
  const d3 = civ.economy.stability >= 0.62 ? 2 : civ.economy.stability >= 0.34 ? 1 : 0;

  const adminCap = 18 + civ.tech * 0.35 + civ.reforms * 9 + civ.stage * 8;
  const terr = civ.territory.length;
  const d4 = terr > adminCap * 1.25 ? 2 : terr < adminCap * 0.6 ? 0 : 1;

  const foodPer = civ.resources.food / Math.max(1, civ.population * 0.5);
  const d5 = foodPer >= 1.2 ? 2 : foodPer >= 0.5 ? 1 : 0;

  // 威胁：最强接触邻军力 / 我军力（交战国额外 +1 档）
  let threatRatio = 0, atWarWith = false;
  for (const o of contacted) {
    const r = relOf(civ.id, o.id);
    const ratio = o.military.power / Math.max(1, civ.military.power);
    if (ratio > threatRatio) { threatRatio = ratio; atWarWith = r.war; }
  }
  let d6 = threatRatio >= 1.2 ? 2 : threatRatio >= 0.7 ? 1 : 0;
  if (atWarWith && d6 < 2) d6++;

  const d7 = { stable: 0, warning: 1, crisis: 2, critical: 3 }[state.pressurePhase] || 0;

  return d0 * (OBS_RADIX[1] * OBS_RADIX[2] * OBS_RADIX[3] * OBS_RADIX[4] * OBS_RADIX[5] * OBS_RADIX[6] * OBS_RADIX[7])
       + d1 * (OBS_RADIX[2] * OBS_RADIX[3] * OBS_RADIX[4] * OBS_RADIX[5] * OBS_RADIX[6] * OBS_RADIX[7])
       + d2 * (OBS_RADIX[3] * OBS_RADIX[4] * OBS_RADIX[5] * OBS_RADIX[6] * OBS_RADIX[7])
       + d3 * (OBS_RADIX[4] * OBS_RADIX[5] * OBS_RADIX[6] * OBS_RADIX[7])
       + d4 * (OBS_RADIX[5] * OBS_RADIX[6] * OBS_RADIX[7])
       + d5 * (OBS_RADIX[6] * OBS_RADIX[7])
       + d6 * OBS_RADIX[7]
       + d7;
}

function decodeObs(code) {
  const d = new Array(8);
  let c = code;
  for (let k = 7; k >= 0; k--) { d[k] = c % OBS_RADIX[k]; c = (c / OBS_RADIX[k]) | 0; }
  return d;
}

// ─────────────────────────── Q 表存储 ───────────────────────────
// 宏观策略：每种族一张（共享 → 种族战略文化，同族互相受益）
const macroQ = {
  human: new Float32Array(OBS_SIZE * STRATEGIES.length),
  calamity: new Float32Array(OBS_SIZE * STRATEGIES.length),
  nether: new Float32Array(OBS_SIZE * STRATEGIES.length),
  end: new Float32Array(OBS_SIZE * STRATEGIES.length),
};
// 战和战术：relPow(4) × 邦交(3) × 疲劳(3) × 交战(2) = 72 态 × 3 动作（维持/升级/缓和）
const WAR_ACTIONS = ['HOLD', 'ESCALATE', 'DEESCALATE'];
const WAR_OBS = 4 * 3 * 3 * 2;
const warQ = new Float32Array(WAR_OBS * WAR_ACTIONS.length);
// 政策战术：交战(2) × 饥荒(2) × 稳定(3) × 民心(3) = 36 态 × 4 预设
const POLICY_PRESETS = [
  { key: 'war',      name: '战时动员', military: 0.62, research: 0.22, tax: 0.46 },
  { key: 'growth',   name: '生息养民', military: 0.24, research: 0.34, tax: 0.16 },
  { key: 'science',  name: '兴学重教', military: 0.18, research: 0.62, tax: 0.32 },
  { key: 'recovery', name: '休养生息', military: 0.18, research: 0.24, tax: 0.1 },
];
const POLICY_OBS = 2 * 2 * 3 * 3;
const policyQ = new Float32Array(POLICY_OBS * POLICY_PRESETS.length);

// ── 战争学说（v4）：军力比(3) × 战分领先(3) × 疲劳(2) × 战争阶段(2) = 36 态 × 5 学说 ──
// relPow<0.9/0.9-1.3/≥1.3；lead<-3/-3..3/>3；fat>45；开战≤90回
function doctrineObsCode(relPowB, lead, fatigue, opening) {
  const pw = relPowB < 0.9 ? 0 : relPowB < 1.3 ? 1 : 2;
  const ld = lead < -3 ? 0 : lead > 3 ? 2 : 1;
  return pw * 12 + ld * 4 + (fatigue > 45 ? 2 : 0) + (opening ? 1 : 0);
}
const DOCTRINE_OBS = 36;
const doctrineQ = new Float32Array(DOCTRINE_OBS * WAR_DOCTRINES.length);

// 启发式先验播种：开局即有合理行为，学习负责精化（不依赖冷启动探索）
(function seedPriors() {
  for (let s = 0; s < OBS_SIZE; s++) {
    const d = decodeObs(s);
    const [relPow, atWar, fatigue, stab, ext, food, threat, pressure] = d;
    const bias = [0, 0, 0, 0, 0];
    if (atWar) { bias[SIdx.CONSOLIDATE] += 0.5; bias[SIdx.WAR] += 0.2; }
    if (threat === 2) { bias[SIdx.CONSOLIDATE] += 0.55; bias[SIdx.WAR] -= 0.25; }
    if (relPow === 3 && !atWar && threat <= 1) { bias[SIdx.WAR] += 0.3; bias[SIdx.EXPAND] += 0.35; }
    if (relPow === 0) { bias[SIdx.DEVELOP] += 0.3; bias[SIdx.CONSOLIDATE] += 0.2; }
    if (ext === 2) { bias[SIdx.CONSOLIDATE] += 0.55; bias[SIdx.EXPAND] -= 0.3; bias[SIdx.COLONIZE] -= 0.2; }
    if (food === 0) bias[SIdx.DEVELOP] += 0.45;
    if (pressure >= 2) bias[SIdx.CONSOLIDATE] += 0.2;
    bias[SIdx.EXPAND] += 0.1; bias[SIdx.DEVELOP] += 0.1;
    for (const race of CONFIG.races) {
      const q = macroQ[race];
      for (let a = 0; a < STRATEGIES.length; a++) q[s * STRATEGIES.length + a] = bias[a];
    }
    // 种族个性偏置（先验，非硬编码）
    macroQ.calamity[s * STRATEGIES.length + SIdx.WAR] += 0.25;
    macroQ.calamity[s * STRATEGIES.length + SIdx.EXPAND] += 0.1;
    macroQ.end[s * STRATEGIES.length + SIdx.DEVELOP] += 0.15;
    macroQ.end[s * STRATEGIES.length + SIdx.WAR] -= 0.2;
    macroQ.nether[s * STRATEGIES.length + SIdx.COLONIZE] += 0.12;
  }
  for (let s = 0; s < WAR_OBS; s++) {
    const atWar = s % 2, fatigue = ((s / 2) | 0) % 3, rel = ((s / 6) | 0) % 3, pw = (s / 18) | 0;
    if (atWar && fatigue === 2) warQ[s * 3 + 2] += 0.4;            // 疲劳交战 → 缓和
    if (atWar && pw === 3) warQ[s * 3 + 1] += 0.3;                  // 占优 → 升级
    if (!atWar && rel === 0 && pw === 3) warQ[s * 3 + 1] += 0.25;  // 敌视且强 → 升级
    if (!atWar && rel === 2) warQ[s * 3 + 0] += 0.25;              // 友邦 → 维持
  }
  for (let s = 0; s < POLICY_OBS; s++) {
    const hap = s % 3, stab = ((s / 3) | 0) % 3, famine = ((s / 9) | 0) % 2, atWar = (s / 18) | 0;
    if (atWar) policyQ[s * 4 + 0] += 0.5;
    if (famine) policyQ[s * 4 + 1] += 0.4;
    if (!atWar && !famine && stab === 0) policyQ[s * 4 + 3] += 0.35;
    if (!atWar && !famine && stab === 2) policyQ[s * 4 + 2] += 0.25;
  }
  // 战争学说先验（v4）：强而领先→闪击/围攻；雄厚→消耗；弱势→守御/游击；疲劳→守
  for (let s = 0; s < DOCTRINE_OBS; s++) {
    const opening = s % 2, fat = ((s / 2) | 0) % 2, ld = ((s / 4) | 0) % 3, pw = (s / 12) | 0;
    const bias = [0, 0, 0, 0, 0];
    if (pw === 2 && ld === 2 && opening && !fat) bias[DOCTRINE_IDX.BLITZ] += 0.6;
    if (pw === 2 && ld === 2 && !opening) { bias[DOCTRINE_IDX.SIEGE] += 0.4; bias[DOCTRINE_IDX.ATTRITION] += 0.3; }
    if (pw === 2 && ld <= 1) bias[DOCTRINE_IDX.ATTRITION] += 0.35;
    if (pw === 1 && ld === 2) bias[DOCTRINE_IDX.SIEGE] += 0.3;
    if (pw === 1 && ld <= 1) bias[DOCTRINE_IDX.GUERRILLA] += 0.35;
    if (pw === 0) { bias[DOCTRINE_IDX.DEFENSE] += 0.45; bias[DOCTRINE_IDX.GUERRILLA] += 0.25; }
    if (ld === 0) bias[DOCTRINE_IDX.DEFENSE] += 0.3;
    if (fat) bias[DOCTRINE_IDX.DEFENSE] += 0.3;
    for (let a = 0; a < 5; a++) doctrineQ[s * 5 + a] = bias[a];
  }
})();

// ─────────────────────────── 学习原语 ───────────────────────────
function argmax(Q, s, nActions) {
  let best = 0, bv = -Infinity;
  for (let a = 0; a < nActions; a++) { const v = Q[s * nActions + a]; if (v > bv) { bv = v; best = a; } }
  return best;
}
function qUpdate(Q, s, a, r, s2, nActions) {
  const i = s * nActions + a;
  const maxNext = Math.max(...Array.from(Q.subarray(s2 * nActions, s2 * nActions + nActions)));
  Q[i] += A_() * (r + G_() * maxNext - Q[i]);
}
function epsGreedy(Q, s, nActions, eps) {
  if (rng.next() < eps) return rng.int(0, nActions - 1);
  return argmax(Q, s, nActions);
}

// ─────────────────────────── 奖励函数（导出供采集器计算回报流） ───────────────────────────
export function relPowerNow(civ) {
  let sum = 0, n = 0;
  for (const o of state.civs) {
    if (o.id === civ.id || o.isDeleted) continue;
    if (!relOf(civ.id, o.id).contact) continue;
    sum += civStrength(o); n++;
  }
  return n ? civStrength(civ) / (sum / n) : 1;
}

export function snapBase(civ) {
  return {
    terr: civ.territory.length,
    stab: civ.economy.stability,
    pop: civ.population,
    fat: civ.military.fatigue,
    won: civ.stats.battlesWon,
    lost: civ.stats.battlesLost,
    relPow: relPowerNow(civ),
  };
}

// 国势增量 → 标量奖励（各分量归一化后加权，限幅防止单事件主导）
export function computeReward(civ, b) {
  const dTerr = (civ.territory.length - b.terr) / Math.max(6, b.terr * 0.5);
  const dStab = (civ.economy.stability - b.stab) * 2.0;
  const dRel = (relPowerNow(civ) - b.relPow) / 1.5;
  const dPop = (civ.population - b.pop) / Math.max(6, b.pop) * 1.2;
  const dFat = (civ.military.fatigue - b.fat) * -0.012;
  const dBat = ((civ.stats.battlesWon - b.won) - (civ.stats.battlesLost - b.lost)) * 0.05;
  return U.clamp(dTerr * 1.0 + dStab + dRel * 0.9 + dPop + dFat + dBat, -1.6, 1.6);
}

// ─────────────────────────── 决策主循环 ───────────────────────────
export function aiTick() {
  const devExpansion = (state.devRates?.expansion ?? 5) / 5;
  for (const civ of state.civs) {
    if (civ.isDeleted) continue;
    if ((civ.id + state.gameTime) % THINK !== 0) continue;
    const mods = civ._mods || collectMods(civ);
    ensureCache(civ);
    // 趋势快照（30 回合等效速率 → v2 观测特征用；错峰天然分散开销）
    if (!civ._trend || state.gameTime - civ._trend.turn >= 30) updateTrendSnap(civ);

    // ── 宏观策略：学习更新 + 后端选择 ──
    const s = obsCode(civ);
    const ai = civ.ai;
    if (ai.lastObs >= 0 && ai.lastAct >= 0 && ai.base) {
      const r = computeReward(civ, ai.base);
      qUpdate(macroQ[civ.race] || macroQ.human, ai.lastObs, ai.lastAct, r, s, STRATEGIES.length);
      // 遥测：奖励流（采集器折算折扣回报 → 宏观决策的优势权重）
      if (telemetry) {
        try { telemetry({ kind: 'reward', civId: civ.id, turn: state.gameTime, reward: r }); } catch (_) { }
      }
    }
    const eps = U.clamp(0.05 + (mods.aggression || 0.7) * 0.06, 0.05, 0.16);
    const neu = (AI.active !== 'qtable') ? Neural.decide(civ) : null;
    let act;
    if (neu && AI.active === 'neural') {
      act = sampleCdf(neu.macroP, 0);
    } else if (neu && AI.active === 'hybrid') {
      const qp = qProbs(macroQ[civ.race] || macroQ.human, s, STRATEGIES.length);
      act = sampleCdf(qp.map((q, i) => 0.5 * q + 0.5 * neu.macroP[i]));
    } else {
      act = epsGreedy(macroQ[civ.race] || macroQ.human, s, STRATEGIES.length, eps);
    }
    // 遥测：宏观决策样本（obs 里的国策 one-hot = 决策前旧国策 → 网络学到"惯性"）
    //   raw  = 防抖前的原始策略选择（监督信号——游戏端防抖推理时同样保留）
    //   action = 防抖后生效动作
    // 防抖（避免国策抖动）：1) 最小停留 48 回合对所有后端生效；
    // 2) Q 值优势门槛仅当 Q 声音参与决策（qtable/hybrid）时生效
    const rawAct = act;
    if (ai.strat >= 0 && act !== ai.strat) {
      const dwell = state.gameTime - (ai.stratSince || 0) < HOLD_();
      let keep = dwell;
      if (!keep && AI.active !== 'neural') {
        const Q = macroQ[civ.race] || macroQ.human;
        keep = Q[s * STRATEGIES.length + act] < Q[s * STRATEGIES.length + ai.strat] + 0.15;
      }
      if (keep) act = ai.strat;
    }
    if (telemetry) emitObs('macro', civ, buildObs(civ), act, { raw: rawAct });
    if (act !== ai.strat) ai.stratSince = state.gameTime;
    ai.lastObs = s; ai.lastAct = act;
    ai.base = snapBase(civ);
    setStrategy(civ, act);

    // ── 战术层执行（各按不同节奏，避免决策抖动） ──
    thinkExpansion(civ, mods, devExpansion);
    if ((civ.id + state.gameTime) % (THINK * 5) === 0) thinkWarPeace(civ, mods);
    if ((civ.id + state.gameTime) % (THINK * 15) === 0) thinkDoctrine(civ, mods);
    if ((civ.id + state.gameTime) % (THINK * 12) === 0) thinkTreaties(civ, mods);
    if ((civ.id + state.gameTime) % (THINK * 3) === 0) thinkColony(civ, mods);
    if ((civ.id + state.gameTime) % (THINK * 10) === 0) thinkPolicies(civ, mods);
    if ((civ.id + state.gameTime) % (THINK * 20) === 0) thinkReform(civ, mods);
    if ((civ.id + state.gameTime) % (THINK * 25) === 0) thinkRacePolicy(civ, mods);
    if ((civ.id + state.gameTime) % (THINK * 25) === 0) thinkWonders(civ, mods);
  }
  // 新文明自然萌发
  if (state.civs.length < state.dynamic.civLimit && rng.chance(0.0035 * state.dynamic.spawnRate)) {
    spawnRandomCiv();
  }
}

function setStrategy(civ, act) {
  const ai = civ.ai;
  if (ai.strat === act) return;
  const prev = ai.strat >= 0 ? STRATEGIES[ai.strat] : null;
  ai.strat = act;
  const cur = STRATEGIES[act];
  // 立国初期不刷屏：建国 30 回合内或首次决策不播报
  // 注：addEvent 已同时写入事件日志与编年史，无需再调 chronicle
  if (prev && state.gameTime - civ.born > 30) {
    addEvent(`${civ.name} 国策由【${prev.name}】转向【${cur.name}】`, cur.color, 'civ');
  }
}

// 当前国策（UI 用）
export function currentStrategy(civ) {
  const a = civ.ai?.strat;
  return (a === undefined || a === null || a < 0) ? null : STRATEGIES[a];
}

// ─────────────────────────── 战术：扩张目标选择 ───────────────────────────
function strategyOf(civ) { const a = civ.ai.strat; return (a === undefined || a === null || a < 0) ? STRATEGIES[0] : STRATEGIES[a]; }

function thinkExpansion(civ, mods, devExpansion) {
  // 遥测：扩张门样本（标签 = 本回合是否实际拓土）
  const teleObs = telemetry ? buildObs(civ) : null;
  const fired = attemptExpansion(civ, mods, devExpansion);
  if (telemetry) emitObs('expand', civ, teleObs, fired ? 1 : 0);
}

function attemptExpansion(civ, mods, devExpansion) {
  const strat = strategyOf(civ);
  const g = state.grid;
  const terr = civ.territory.length;
  const adminCap = 18 + civ.tech * 0.35 + civ.reforms * 9 + civ.stage * 8;
  const density = civ.population / Math.max(1, terr);

  // 策略调制：开拓/远殖更积极；守成/内政收敛
  const stratMul = { EXPAND: 1.7, DEVELOP: 0.55, WAR: 0.8, CONSOLIDATE: 0.45, COLONIZE: 0.85 }[strat.key] || 1;
  const overext = terr > adminCap * 1.4 ? 0.35 : 1;
  // 教师欲望（Q 表后端直接使用；也是神经模式的对照项）
  let desire = 0.18 * stratMul * state.dynamic.expansion * state.dynamic.expansionFrequency * devExpansion *
    (mods.aggression * 0.5 + Math.min(1, density * 0.35)) * overext *
    (civ.economy.stability < 0.3 ? 0.3 : 1);

  // 神经网络扩张头：P(拓土|观测) 与教师欲望同源同标定（都是伯努利概率）——
  //   neural  → 直接替换（滑杆倍率保留在外层）
  //   hybrid → 与教师欲望 50/50 概率集成
  // 绝不做 desire×p 的连乘（那会把欲望平方化、过度抑制扩张）
  if (AI.active !== 'qtable') {
    const neu = Neural.decide(civ);
    if (neu) {
      const sliderMul = state.dynamic.expansion * state.dynamic.expansionFrequency * devExpansion;
      if (AI.active === 'neural') desire = U.clamp(neu.expandP, 0.01, 0.95) * sliderMul;
      else desire = 0.5 * desire + 0.5 * U.clamp(neu.expandP, 0.01, 0.95) * sliderMul;
    }
  }
  if (!rng.chance(Math.min(0.95, desire))) return false;

  const border = borderCells(civ);
  if (!border.length) return false;

  // 采样找最优目标格（启发式评分 + 策略调制）
  let best = -1, bestScore = -1;
  const samples = Math.min(border.length, 10);
  const minScore = strat.key === 'CONSOLIDATE' ? 0.75 : strat.key === 'DEVELOP' ? 0.55 : 0;
  for (let s = 0; s < samples; s++) {
    const i = border[rng.int(0, border.length - 1)];
    const cx = cellX(i), cy = cellY(i);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      const ni = ny * g.cols + nx;
      if (g.owner[ni] !== 0 || g.terrain[ni] === 4) continue;
      let score = g.fertility[ni];
      if (g.resource[ni] === RES.FOOD) score += 0.7;
      else if (g.resource[ni] === RES.MATERIALS) score += 0.5;
      else if (g.resource[ni] === RES.ENERGY) score += 0.4;
      else if (g.resource[ni] === RES.TECH) score += 0.45;
      score *= 1 / TERRAIN[g.terrain[ni]].cost;
      score += rng.range(0, 0.4);
      if (score > bestScore) { bestScore = score; best = ni; }
    }
  }
  if (best < 0 || bestScore < minScore) return false;
  const cost = 2.2 * TERRAIN[g.terrain[best]].cost * state.dynamic.expansionSpeed;
  if (civ.resources.materials < cost) return false;
  // ── v7 军团前置定律：开拓需军团到位 ──
  // 军队系统开启时，拓土不再凭空发生：
  //   ESCORT    —— 军团已在目标邻近（≤2），护垦直接拓土（旧速度）
  //   DISPATCHED—— 指派最近可用军团发起拓殖远征（抵达后屯垦 settleTurns 回合才易帜）
  //   FAIL      —— 无军团可派：扩张失败（军团成为扩张的硬瓶颈，AI 将倾向养军）
  if (state.armySystem?.enabled) {
    const dis = dispatchColonizer(civ, best);
    if (dis === 'FAIL') return false;
    if (dis === 'DISPATCHED') {
      civ.resources.materials -= cost;   // 远征筹备一次性耗尽
      return false;                      // 本回合未拓土（军团层抵达后才会 setOwner）
    }
    // ESCORT → 落到下方直接拓土
  }
  civ.resources.materials -= cost;
  setOwner(best, civ.id);
  civ.stats.cellsTaken++;
  return true;
}

// ─────────────────────────── 战术：战和决策（Q 表） ───────────────────────────
function warObsCode(relPowBucket, relScore, fatigue, atWar) {
  const rel = relScore <= -20 ? 0 : relScore >= 25 ? 2 : 1;
  const fat = fatigue >= 55 ? 2 : fatigue >= 25 ? 1 : 0;
  const pw = U.clamp(relPowBucket, 0, 3);
  return pw * 18 + rel * 6 + fat * 2 + (atWar ? 1 : 0);
}

function thinkWarPeace(civ, mods) {
  const wars = warsOf(civ.id);
  const ai = civ.ai;
  const myS = civStrength(civ);
  const strat = strategyOf(civ);
  // 神经网络：一次前向，战和槽位复用（含各交战国/候选目标）
  const neu = (AI.active !== 'qtable') ? Neural.decide(civ) : null;

  // 战和动作选择：三后端统一入口
  //   inWar 语境：维持/升级/缓和 → 采样（可逆动作，保留多样性）
  //   候选宣战语境（在下方候选循环）：argmax 门控 + 概率估值
  const pickWar = (slotProbs, s) => {
    if (slotProbs && AI.active === 'neural') return sampleCdf(slotProbs, 1);
    if (slotProbs && AI.active === 'hybrid') {
      const qp = qProbs(warQ, s, 3);
      return sampleCdf(slotProbs.map((p, i) => 0.5 * p + 0.5 * qp[i]), 1);
    }
    return epsGreedy(warQ, s, 3, EPS_());
  };

  // 1) 现有战争：逐条评估（学习上一步的结果）
  for (const w of wars) {
    const enemy = state.civsMap.get(w.enemy);
    if (!enemy || enemy.isDeleted) continue;
    const r = w.rel;
    const myLead = (r.a === civ.id ? r.warScoreA - r.warScoreB : r.warScoreB - r.warScoreA);
    const pwB = myS / Math.max(1, civStrength(enemy)) >= 1.4 ? 3 : myS / Math.max(1, civStrength(enemy)) >= 1.1 ? 2 : myS / Math.max(1, civStrength(enemy)) >= 0.75 ? 1 : 0;
    const s = warObsCode(pwB, r.score, civ.military.fatigue, 1);
    // 奖励：战争得分变化 + 战果 − 疲劳损耗
    const lastWS = ai.warBase?.[w.enemy];
    if (lastWS !== undefined) {
      const rw = (myLead - lastWS) * 0.05 + ((civ.stats.battlesWon - (ai.warBase?.won || 0)) - (civ.stats.battlesLost - (ai.warBase?.lost || 0))) * 0.05 - civ.military.fatigue * 0.004;
      qUpdate(warQ, ai.warLast?.s ?? s, ai.warLast?.a ?? 0, U.clamp(rw, -1, 1), s, 3);
    }
    const a = pickWar(Neural.warSlot(neu, w.enemy), s);
    ai.warLast = { s, a };
    ai.warBase = ai.warBase || {};
    ai.warBase[w.enemy] = myLead;
    ai.warBase.won = civ.stats.battlesWon; ai.warBase.lost = civ.stats.battlesLost;
    // 遥测：交战中的战和决策（目标强制入槽 0，排列等变 → 与推理分布一致）
    if (telemetry) emitObs('war', civ, buildObs(civ, { include: [w.enemy] }), a, { target: w.enemy, atWar: 1 });

    if (a === 2) { // 缓和 → 求和（依战争目标与战果拟定和约条款）
      const goal = warGoalOf(r);
      const goalLead = goal === 'PUNISH' ? 6 : goal === 'VASSALIZE' ? 10 : 12;
      const fatigued = civ.military.fatigue > 70;
      const behind = myLead <= -8 && civ.military.fatigue > 55;   // 落败方求和（城下之盟）
      if (myLead >= goalLead || fatigued || behind) {
        makePeace(civ.id, w.enemy, 'auto');
        return;
      }
    }
    // 升级/维持：交战中继续由 militaryTick 执行进攻
  }

  // 2) 无战争（或征伐策略）：评估是否对新目标宣战
  if (wars.length >= 2) return;            // 硬约束：避免两线作战
  if (civ.overlord) return;                 // 硬约束：附庸不主动开战
  if (civ.military.fatigue > 45) return;    // 硬约束：疲劳过高不启新战

  // 硬约束排除：盟友 / 互不侵犯对象
  const candidates = [];
  for (const o of state.civs) {
    if (o.id === civ.id || o.isDeleted) continue;
    const r = relOf(civ.id, o.id);
    if (!r.contact || r.war) continue;
    if (hasTreaty(civ.id, o.id, 'alliance') || hasTreaty(civ.id, o.id, 'non_aggression')) continue;
    if (o.overlord && o.overlord !== civ.id) {
      const overlord = state.civsMap.get(o.overlord);
      if (overlord && hasTreaty(civ.id, o.overlord, 'alliance')) continue;
    }
    candidates.push({ o, r });
  }
  if (!candidates.length) return;

  let target = null, targetS = -1, targetA = 0, bestVal = -Infinity;
  for (const { o, r } of candidates) {
    const ratio = myS / Math.max(1, civStrength(o));
    if (ratio < 0.9) continue;              // 硬约束：不主动进攻明显强于己者
    const pwB = ratio >= 1.6 ? 3 : ratio >= 1.15 ? 2 : ratio >= 0.9 ? 1 : 0;
    const s = warObsCode(pwB, r.score, civ.military.fatigue, 0);
    // 后端选择：宣战是不可逆动作 → 概率集成的 argmax 门控（非采样）
    const slotP = Neural.warSlot(neu, o.id);
    let a, val;
    if (slotP && AI.active === 'neural') {
      a = argmaxArr(slotP);
      val = slotP[1];                          // P(升级)
    } else if (slotP && AI.active === 'hybrid') {
      const qp = qProbs(warQ, s, 3);
      a = argmaxArr(slotP.map((p, i) => p + qp[i]));
      val = 0.5 * slotP[1] + 0.5 * qp[1];
    } else {
      a = epsGreedy(warQ, s, 3, EPS_());
      val = warQ[s * 3 + a];
    }
    // 地理折扣：远敌折价（跨大陆远征损耗高、占领难维系）
    const cA = centroid(civ), cB = centroid(o);
    if (cA && cB && state.grid) {
      const diag = Math.hypot(state.grid.w, state.grid.h) || 1;
      val -= U.clamp(Math.hypot(cA.x - cB.x, cA.y - cB.y) / diag, 0, 1) * 0.45;
    }
    // 目标偏好（启发式，不进 Q 表）
    val += (r.score < 0 ? 0.15 : 0) + (civ.racePolicy[o.race] === 'exterminate' ? 0.2 : 0);
    if (strat.key === 'WAR') val += 0.35;
    if (civ.race === 'calamity') val += 0.15;
    if (civ.race === 'end') val -= 0.25;
    if (o.overlord) val -= 0.3;
    // 遥测：候选目标的战和评估（目标强制入槽 0）
    if (telemetry) emitObs('war', civ, buildObs(civ, { include: [o.id] }), a, { target: o.id, atWar: 0 });
    if (val > bestVal && a === 1) { bestVal = val; target = o; targetS = s; targetA = a; }
  }
  if (target) {
    const reasons = ['疆土之争', '宿怨爆发', '资源争夺', '霸权争夺', '种族仇恨'];
    // 宣战时同步拟定战争目标（v4）；学说由 declareWar 启发式初始化，首个 thinkDoctrine 再 Q 化
    declareWar(civ.id, target.id, rng.pick(reasons), { goal: pickWarGoal(civ, target) });
    ai.warLast = { s: targetS, a: targetA };
    ai.warBase = { [target.id]: 0, won: civ.stats.battlesWon, lost: civ.stats.battlesLost };
  }
}

// ─────────────────────────── 战术：战争学说（v4，Q 表 + 神经集成） ───────────────────────────
function thinkDoctrine(civ, mods) {
  const wars = warsOf(civ.id);
  if (!wars.length) return;
  const ai = civ.ai;
  const myS = civStrength(civ);
  const neu = (AI.active !== 'qtable') ? Neural.decide(civ) : null;

  for (const w of wars) {
    const enemy = state.civsMap.get(w.enemy);
    if (!enemy || enemy.isDeleted) continue;
    const r = w.rel;
    const cur = doctrineOf(civ.id, r);
    const sinceKey = r.a === civ.id ? 'docASince' : 'docBSince';
    // 刚换过策则观望（60 回合冷却，含宣战时的初始学说）
    if (cur >= 0 && state.gameTime - (r[sinceKey] || 0) < 60) continue;

    const relPow = myS / Math.max(1, civStrength(enemy));
    const myLead = (r.a === civ.id ? r.warScoreA - r.warScoreB : r.warScoreB - r.warScoreA);
    const warAge = r.warSince != null ? state.gameTime - r.warSince : 0;
    const s = doctrineObsCode(relPow, myLead, civ.military.fatigue, warAge <= 90);

    // 学习：上次学说决策后的战果变化
    const last = ai.docLast?.[w.enemy];
    if (last !== undefined) {
      const rw = U.clamp((myLead - last.lead) * 0.04 - civ.military.fatigue * 0.003, -1, 1);
      qUpdate(doctrineQ, last.s, last.a, rw, s, 5);
    }

    // 后端选择：学说选择（可逆、中频 → 采样）
    let a;
    const slotP = neu ? Neural.doctrineSlot(neu, w.enemy) : null;
    if (slotP && AI.active === 'neural') {
      a = sampleCdf(slotP, cur >= 0 ? cur : 0);
    } else if (slotP && AI.active === 'hybrid') {
      const qp = qProbs(doctrineQ, s, 5);
      a = sampleCdf(slotP.map((p, i) => 0.5 * p + 0.5 * qp[i]), cur >= 0 ? cur : 0);
    } else {
      a = epsGreedy(doctrineQ, s, 5, EPS_());
    }
    // 种族风味偏置（Q 先验已含；此处保留轻量个性）
    if (civ.race === 'calamity' && rng.chance(0.2)) a = DOCTRINE_IDX.BLITZ;
    if (civ.race === 'nether' && rng.chance(0.2)) a = DOCTRINE_IDX.GUERRILLA;
    if (civ.race === 'end' && rng.chance(0.2)) a = DOCTRINE_IDX.DEFENSE;

    // 遥测：学说决策（目标强制入槽 0，与战和样本同构）
    if (telemetry) emitObs('doctrine', civ, buildObs(civ, { include: [w.enemy] }), a, { target: w.enemy, atWar: 1 });
    setDoctrine(civ.id, r, a);
    ai.docLast = ai.docLast || {};
    ai.docLast[w.enemy] = { s, a, lead: myLead };
  }
}

// ─────────────────────────── 战术：伟业工程（v4） ───────────────────────────
function thinkWonders(civ, mods) {
  if (state.gameTime - (civ.ai.lastWonderTry || 0) < 100) return;
  civ.ai.lastWonderTry = state.gameTime;
  // 已有在建/已成的伟业不再启动
  if ((state.wonders || []).some(w => w.owner === civ.id)) return;
  const avail = availableWonders(civ);
  if (!avail.length) return;
  if (civ.territory.length < 12 || civ.economy.stability < 0.45) return;
  if (civ.resources.materials < 260 || civ.resources.energy < 160) return;
  const strat = strategyOf(civ);
  const mul = { DEVELOP: 1.0, CONSOLIDATE: 1.2, EXPAND: 0.6, WAR: 0.3, COLONIZE: 0.4 }[strat.key] || 0.6;
  const def = pickWonderFor(civ);
  if (def && rng.chance(0.55 * mul)) startWonder(civ, def.key);
}

// ─────────────────────────── 战术：政策组合（Q 表） ───────────────────────────
function thinkPolicies(civ, mods) {
  if (state.gameTime - (civ.ai.lastPolicyShift || 0) < 40) return;
  const P = civ.policies;
  const atWar = isAtWar(civ);
  const famine = civ.resources.food < civ.population * 0.5;

  const stab = civ.economy.stability >= 0.62 ? 2 : civ.economy.stability >= 0.34 ? 1 : 0;
  const hap = civ.economy.happiness >= 0.6 ? 2 : civ.economy.happiness >= 0.35 ? 1 : 0;
  const s = (atWar ? 1 : 0) * 18 + (famine ? 1 : 0) * 9 + stab * 3 + hap;

  // 后端选择：政策取向（可逆、缓慢 → 采样保留多样性）
  const neu = (AI.active !== 'qtable') ? Neural.decide(civ) : null;
  let a;
  if (neu && AI.active === 'neural') {
    a = sampleCdf(neu.policyP, 0);
  } else if (neu && AI.active === 'hybrid') {
    const qp = qProbs(policyQ, s, 4);
    a = sampleCdf(qp.map((q, i) => 0.5 * q + 0.5 * neu.policyP[i]));
  } else {
    a = epsGreedy(policyQ, s, 4, EPS_());
  }
  if (telemetry) emitObs('policy', civ, buildObs(civ), a);
  const preset = POLICY_PRESETS[a];
  // 战术偏好：征伐倾向战时动员（非 Q 逻辑直接给出合理先验）
  const strat = strategyOf(civ);
  const want = { military: preset.military, research: preset.research, tax: preset.tax };
  if (strat.key === 'WAR') { want.military = Math.max(want.military, 0.55); want.tax = Math.max(want.tax, 0.42); }
  if (strat.key === 'DEVELOP') { want.research = Math.max(want.research, 0.5); }
  if (strat.key === 'CONSOLIDATE') { want.tax = Math.min(want.tax, 0.22); }

  let changed = false;
  for (const k of ['military', 'research', 'tax']) {
    if (Math.abs(P[k] - want[k]) > 0.1) { P[k] += Math.sign(want[k] - P[k]) * 0.06; changed = true; }
  }
  if (changed) civ.ai.lastPolicyShift = state.gameTime;
  P.military = U.clamp(P.military, 0.1, 0.8);
  P.research = U.clamp(P.research, 0.1, 0.7);
  P.tax = U.clamp(P.tax, 0.08, 0.55);

  // 政策学习：以稳定+民心变化为回报
  const ai = civ.ai;
  if (ai.polLast) {
    const r = U.clamp(((civ.economy.stability - (ai.polBase?.stab ?? civ.economy.stability)) +
      (civ.economy.happiness - (ai.polBase?.hap ?? civ.economy.happiness))) * 2, -1, 1);
    qUpdate(policyQ, ai.polLast.s, ai.polLast.a, r, s, 4);
  }
  ai.polLast = { s, a };
  ai.polBase = { stab: civ.economy.stability, hap: civ.economy.happiness };
}

// ─────────────────────────── 战术：条约（策略门控） ───────────────────────────
function thinkTreaties(civ, mods) {
  const strat = strategyOf(civ);
  if (strat.key === 'WAR' && rng.chance(0.7)) return; // 征伐期减少条约努力
  if (state.gameTime - (civ.ai.lastTreatyTry || 0) < 50) return;
  civ.ai.lastTreatyTry = state.gameTime;
  const myS = civStrength(civ);
  for (const o of state.civs) {
    if (o.id === civ.id || o.isDeleted) continue;
    const r = relOf(civ.id, o.id);
    if (r.war) continue;
    const oS = civStrength(o);
    const fear = oS / Math.max(1, myS);
    const eager = strat.key === 'DEVELOP' || strat.key === 'CONSOLIDATE' ? 1.4 : 1;
    if (r.score > 55 && rng.chance(0.3 * eager) && !hasTreaty(civ.id, o.id, 'alliance')) { proposeTreaty(civ.id, o.id, 'alliance'); return; }
    if (r.score > 32 && rng.chance(0.3 * eager)) {
      const pool = strat.key === 'DEVELOP' ? ['tech_share', 'cultural_exchange', 'economic_union'] : ['tech_share', 'cultural_exchange', 'economic_union'];
      const type = rng.pick(pool);
      if (!hasTreaty(civ.id, o.id, type)) { proposeTreaty(civ.id, o.id, type); return; }
    }
    if (fear > 1.8 && r.score > -20 && rng.chance(0.25) && !hasTreaty(civ.id, o.id, 'non_aggression')) {
      proposeTreaty(civ.id, o.id, 'non_aggression'); return;
    }
    if (myS > oS * 3 && r.score > 10 && rng.chance(0.12 * eager) && !o.overlord) {
      proposeTreaty(civ.id, o.id, 'vassal'); return;
    }
  }
}

// ─────────────────────────── 战术：殖民（策略调制） ───────────────────────────
function thinkColony(civ, mods) {
  const CC = CONFIG.colonyConfig;
  if (civ.colonyCooldown > 0 || civ.colonies.length >= CONFIG.maxColoniesPerCiv) return;
  if (civ.territory.length < CC.minTerritory) return;
  if (civStrength(civ) < CC.minStrength) return;
  const strat = strategyOf(civ);
  const mul = strat.key === 'COLONIZE' ? 2.4 : strat.key === 'EXPAND' ? 1.2 : 0.5;
  const chance = raceTraits(civ.race).colonyChance * 4 * mul * (mods.adaptability || 1) * state.dynamic.expansion;
  if (rng.chance(Math.min(0.5, chance))) foundColony(civ);
}

// ─────────────────────────── 改革（策略调制） ───────────────────────────
function thinkReform(civ) {
  if (state.gameTime - (civ.ai.lastReformTry || 0) < 80) return;
  civ.ai.lastReformTry = state.gameTime;
  const strat = strategyOf(civ);
  const eager = strat.key === 'DEVELOP' || strat.key === 'CONSOLIDATE';
  const threshold = eager ? 0.58 : 0.68;
  if (civ.cohesion > threshold && civ.resources.materials > 240 && civ.resources.energy > 140 && civ.economy.stability > (eager ? 0.5 : 0.6)) {
    applyReform(civ);
  }
}

// ─────────────────────────── 种族政策（风味保留） ───────────────────────────
function thinkRacePolicy(civ, mods) {
  const aggression = mods.aggression || 1;
  for (const o of state.civs) {
    if (o.id === civ.id || o.isDeleted || o.race === civ.race) continue;
    const r = relOf(civ.id, o.id);
    if (!r.contact) continue;
    const cur = civ.racePolicy[o.race];
    let next = cur;
    if (r.war && civ.race !== 'end') next = rng.chance(0.3 * aggression) ? 'exterminate' : 'isolate';
    else if (r.score > 45) next = rng.chance(0.4) ? 'coexist' : cur === 'exterminate' ? 'isolate' : cur;
    else if (r.score > 15 && civ.culture > 0.8 && (mods.assimilation || 1) > 1) next = rng.chance(0.3) ? 'assimilate' : cur;
    if (next !== cur) {
      civ.racePolicy[o.race] = next;
      const labels = { coexist: '和平共处', isolate: '隔离排斥', assimilate: '同化归流', exterminate: '种族灭绝' };
      addEvent(`${civ.name} 对${CONFIG.raceNames[o.race]}转向【${labels[next]}】政策`, '#c8a2c8', 'civ');
    }
  }
}

// ═══════════════════════════ Q 表持久化（存档） ═══════════════════════════
export function aiBrainSerialize() {
  const enc = (arr) => {
    // 裸 Float32 → base64（每值 4 字节小端）
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    let bin = '';
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return btoa(bin);
  };
  return {
    macro: { human: enc(macroQ.human), calamity: enc(macroQ.calamity), nether: enc(macroQ.nether), end: enc(macroQ.end) },
    war: enc(warQ), policy: enc(policyQ), doctrine: enc(doctrineQ),
  };
}

export function aiBrainDeserialize(data) {
  if (!data) return;
  const dec = (b64, target) => {
    try {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const f = new Float32Array(bytes.buffer);
      if (f.length === target.length) target.set(f);
    } catch (_) { /* 损坏则保留先验 */ }
  };
  for (const race of CONFIG.races) if (data.macro?.[race]) dec(data.macro[race], macroQ[race]);
  if (data.war) dec(data.war, warQ);
  if (data.policy) dec(data.policy, policyQ);
  if (data.doctrine) dec(data.doctrine, doctrineQ);
}

// 学习状态概况（调试/遥测）
export function brainStats() {
  const vis = (Q, nA) => {
    let n = 0, sum = 0;
    for (let i = 0; i < Q.length; i++) if (Q[i] !== 0) { n++; sum += Math.abs(Q[i]); }
    return { nonzero: n, meanAbs: n ? (sum / n).toFixed(3) : '0' };
  };
  return {
    macro: { human: vis(macroQ.human, 5), calamity: vis(macroQ.calamity, 5), nether: vis(macroQ.nether, 5), end: vis(macroQ.end, 5) },
    war: vis(warQ, 3), policy: vis(policyQ, 4), doctrine: vis(doctrineQ, 5),
  };
}
