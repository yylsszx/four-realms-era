// ═══════════════════════════════════════════════════════════
// armies.js — 常备军团系统 2.0（v6「天机重铸 · 常备军团」）
//
// 从「宣战才誓师、停战即复员」的战争具象，升级为常备的文明支柱：
//   · 常备军团：平时也存在——戍边 / 维稳 / 演训 / 休整轮换，战时动员扩编
//   · 任务谱（8）：advance 推进 / siege 围攻 / intercept 截击 / defend 戍边
//                 suppress 维稳 / drill 演训 / rest 休整 / retreat 溃退
//   · 双向演化（非单向）：兵力动员扩编↑缩编↓；经验战斗演训↑、久疏阵↓；
//     士气胜负波动；维持费按任务计价（戍边屯田、演训加倍）
//   · 每军自己的脑：战术神经网络 fourrealms_tactical_v1（NN 就绪用网推理，
//     未就绪回落规则教师；玩家军令始终最高优先级）
//   · 主网探针：armyProbeFeatures() 为文明主网络观测提供军团通道（ai_features v4 消费）
//   · 维稳权责：suppress 军抬升格忠诚、覆盖格叛乱概率减半
//   · 抗击权责：敌军入境，戍边军自动迎击（半径扩至 2）
//
// 性能预算：≤30 军 · 决策每军 4 回合一次 · BFS 上限 90 步 · 零每帧分配
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, rng, addEvent, Bus } from './core.js';
import { T_WATER, setOwner, cellX, cellY, neighbors, N4 } from './world.js';
import { warsOf, relOf } from './diplomacy.js';
import { doctrineOf, DOCTRINE_IDX, WAR_DOCTRINES, allDefensive } from './warfare.js';
import { resolveAttack } from './military.js';
import { spawnEffect } from './render.js';
import { Wasm } from './wasm.js';

export const ARMY_CFG = {
  musterEvery: 8,            // 征募判定间隔（回合）
  musterFood: 55, musterMaterials: 40,
  standingMusterFood: 30,    // 常备征募成本（和平期，低于战时）
  sizeBase: 34, sizePerPower: 0.5, sizeMax: 190,
  upkeepFoodPerSize: 0.0022, // 每兵每回合粮秣（基础；任务系数调制）
  attackEvery: 8,            // 每军攻格冷却
  attackBudgetPerTick: 4,    // 全局每回合集团军攻格上限
  marchPerTick: 1,           // 每回合步数（闪电 +1）
  routSizeRatio: 0.30,       // 兵力低于峰值此比例 → 溃退
  routMorale: 0.24,
  garrisonDefBonus: 1.24,     // 驻军护格防御乘数
  fieldDmg: 0.15,            // 野战每回合杀伤系数
  pathMaxSteps: 90,
  standingPowerDiv: 22000,    // 每 22K 军力多一支常备
  decideEvery: 4,            // 战术决策间隔（回合/军）
  // ── v7 军团前置定律 ──
  colonizeTurns: 10,        // 屯垦回合数（拓殖军抵近 → 易帜）
  contestedRadius: 1,        // 守军判定半径（目标格周围）
  pursueLoss: 0.20,          // 追击战：撤退军被同格敌军追上的额外损耗比例
  fieldBreakSize: 0.42,      // 会战败象：兵力低于峰值此比例 → 败逃
  fieldBreakMorale: 0.30,    // 会战败象：士气低于此值 → 败逃
};

// 任务谱：展示名 / 徽章 / 维持费系数 / 是否作战任务
export const DUTIES = {
  advance:   { label: '推进', icon: '⚔', upkeep: 1.0, combat: true },
  siege:     { label: '围攻', icon: '⚑', upkeep: 1.0, combat: true },
  intercept: { label: '截击', icon: '✖', upkeep: 1.0, combat: true },
  defend:    { label: '戍边', icon: '⛨', upkeep: 0.25, combat: false },
  suppress:  { label: '维稳', icon: '✚', upkeep: 0.5, combat: false },
  colonize:  { label: '拓殖', icon: '⌂', upkeep: 0.8, combat: false },   // v7：拓殖远征
  drill:     { label: '演训', icon: '♻', upkeep: 1.5, combat: false },
  rest:      { label: '休整', icon: '💤', upkeep: 0.5, combat: false },
  retreat:   { label: '溃退', icon: '▸', upkeep: 1.0, combat: false },
  garrison:  { label: '待命', icon: '·', upkeep: 0.25, combat: false },  // 无任务兜底
};

// 运行时参数读取（天机阁·法则注册表接管；缺省回退内置）
const SYS = () => state.armySystem;
const P_MAXPER = () => SYS().maxPerCiv ?? 4;
const P_STANDSHARE = () => SYS().standingShare ?? 0.22;
const P_UPKEEP = () => SYS().upkeepMul ?? 1.0;
const P_SUPPGAIN = () => SYS().suppressGain ?? 0.004;
const P_DECAY = () => SYS().expDecayEvery ?? 60;
const P_INTRAD = () => SYS().interceptRadius ?? 6;
const P_COLONIZE = () => SYS().colonizeTurns ?? ARMY_CFG.colonizeTurns;
const P_PURSUE = () => SYS().pursueLoss ?? ARMY_CFG.pursueLoss;
const P_CONTRAD = () => SYS().contestedRadius ?? ARMY_CFG.contestedRadius;

const ORDINALS = ['一', '二', '三', '四', '五', '六'];
const _nbArr = new Array(4);

// ─────────────────────────── 初始化 / 事件挂接 ───────────────────────────
export function initArmies() {
  Bus.on('war', ({ a, b }) => {
    if (!SYS()?.enabled) return;
    // 宣战即动员：扩编既有常备 + 增补新军奔赴前线
    musterForWar(a, b, 1);
    musterForWar(b, a, 1);
  });
  Bus.on('civDied', (civ) => disbandCivArmies(civ.id, true));
  Bus.on('gameStarted', () => {
    try {
      const prefs = JSON.parse(localStorage.getItem('fourRealms_devPrefs') || '{}');
      if (prefs.armySystem && !SYS().enabled) setArmySystem(true);
      if (prefs.nnNaming === false) state.nnNaming = false;
    } catch (_) { /* localStorage 不可用 → 默认关闭 */ }
    // 常备军建制：开局即常备（若开启）
    if (SYS().enabled) ensureStanding();
  });
  Bus.on('worldRebuilt', () => { /* 读档后军队由 deserialize 恢复；渲染层坐标自愈 */ });
  // 天机阁「天降军团」请托
  Bus.on('createArmyRequest', ({ civId, opts }) => {
    const civ = state.civsMap.get(civId);
    if (!civ || civ.isDeleted) return;
    if (state.armies.filter(a => a.civ === civId).length >= P_MAXPER()) { addEvent('该文明军团已达上限', '#888', 'war'); return; }
    createArmy(civ, opts);
  });
}

// ─────────────────────────── 开关（开发者模式） ───────────────────────────
export function setArmySystem(on) {
  const sys = state.armySystem || (state.armySystem = { enabled: false, nextId: 1 });
  if (sys.enabled === on) return;
  sys.enabled = on;
  if (on) {
    let n = 0;
    for (const [, r] of state.relations) {
      if (!r.war) continue;
      n += musterForWar(r.a, r.b, 1);
      n += musterForWar(r.b, r.a, 1);
    }
    n += ensureStanding();
    addEvent(n ? `天机阁开启「沙场点兵」——${n} 支集团军整备出营` : '天机阁开启「沙场点兵」', '#d4a843', 'gold', true);
  } else {
    const n = state.armies.length;
    for (const army of state.armies) returnPower(army);
    state.armies.length = 0;
    addEvent(n ? `天机阁收拢兵符，${n} 支集团军解甲归田` : '天机阁关闭「沙场点兵」', '#7a828c', 'gold', true);
  }
  Bus.emit('armySystemToggled', on);
}

// ─────────────────────────── 军队生命周期 ───────────────────────────
function armyName(civ) {
  const cnt = state.armies.filter(x => x.civ === civ.id).length;
  const base = civ.name.length > 2 ? civ.name.slice(0, 2) : civ.name.slice(0, 1);
  return `${base}${ORDINALS[Math.min(cnt, ORDINALS.length - 1)]}军`;
}

// 军团工厂（誓师与常备共用）
function createArmy(civ, opts = {}) {
  const size = opts.size ?? Math.min(ARMY_CFG.sizeMax, Math.round(
    ARMY_CFG.sizeBase + civ.military.power * ARMY_CFG.sizePerPower * (0.8 + rng.range(0, 0.4))));
  const spawn = opts.cell ?? civ.capital.idx;
  const army = {
    id: state.armySystem.nextId++,
    civ: civ.id,
    name: opts.name ?? armyName(civ),
    cell: spawn,
    size, sizePeak: size,
    morale: opts.morale ?? (0.68 + rng.range(0, 0.12)),
    exp: opts.exp ?? 0,
    mission: opts.mission ?? 'drill',      // 默认演训（常备态）
    enemy: opts.enemy ?? -1,
    target: -1,
    path: [],
    _settle: 0,                             // v7：拓殖屯垦进度
    cooldown: rng.int(0, ARMY_CFG.attackEvery),
    bornAt: state.gameTime,
    standing: !!opts.standing,             // 常备标记（vs 战时扩编）
    manualUntil: 0,                         // 玩家军令锁定（此回合前 AI 不得改任务）
    _lastCombatT: -999, _lastDrillT: -999,
    // 渲染插值（像素坐标；armiesTick 更新，drawArmies 平滑追赶）
    px: (cellX(spawn) + 0.5) * state.grid.cellSize,
    py: (cellY(spawn) + 0.5) * state.grid.cellSize,
    _battleT: 0, _battleFlash: 0,
  };
  state.armies.push(army);
  return army;
}

function musterForWar(civId, enemyId, count, quiet = false) {
  const civ = state.civsMap.get(civId), enemy = state.civsMap.get(enemyId);
  if (!civ || !enemy || civ.isDeleted || enemy.isDeleted) return 0;
  if (!relOf(civId, enemyId)?.war) return 0;
  let made = 0;
  for (let k = 0; k < count; k++) {
    if (state.armies.filter(x => x.civ === civId).length >= P_MAXPER()) break;
    if (civ.resources.food < ARMY_CFG.musterFood || civ.resources.materials < ARMY_CFG.musterMaterials) break;
    const spawn = civ.capital.idx;
    if (!reachable(civId, spawn, enemyId)) break;
    civ.resources.food -= ARMY_CFG.musterFood;
    civ.resources.materials -= ARMY_CFG.musterMaterials;
    // 常备军转前线任务；新军出征
    const existing = state.armies.find(a => a.civ === civId && !a._dead && a.mission !== 'advance' && a.mission !== 'siege');
    if (existing) {
      existing.mission = 'advance';
      existing.enemy = enemyId;
      existing.path = [];
      made++;
      continue;
    }
    const a = createArmy(civ, { mission: 'advance', enemy: enemyId, standing: true });
    made++;
    void a;
  }
  if (made && !quiet) {
    addEvent(`${civ.name} 于都城誓师，${armyName(civ)}开赴前线`, civ.color, 'war');
  } else if (made && quiet && rng.chance(0.25)) {
    addEvent(`${civ.name} 增派 ${made} 军驰援前线`, civ.color, 'war');
  }
  return made;
}

function returnPower(army) {
  const civ = state.civsMap.get(army.civ);
  if (civ && !civ.isDeleted) {
    const back = (army.powerCost || 0) * U.clamp(army.size / Math.max(1, army.sizePeak || army.size), 0.1, 1);
    civ.military.power = Math.min(9999, civ.military.power + back);
    civ.military.morale = U.clamp((civ.military.morale + army.morale) / 2, 0.15, 1);
  }
}

function disbandCivArmies(civId, silent) {
  const keep = [];
  let n = 0;
  for (const a of state.armies) {
    if (a.civ === civId) { returnPower(a); n++; }
    else keep.push(a);
  }
  state.armies = keep;
  if (!silent && n) addEvent(`${n} 支集团军解甲归田`, '#7a828c', 'war');
}

// ─────────────────────────── 常备军建制（v6 核心：平时也存在） ───────────────────────────
// 和平期目标常备数与规模维持：动员扩编 ↑ / 长和平缩编 ↓（非单向演化）
export function ensureStanding() {
  if (!SYS()?.enabled) return 0;
  let changes = 0;
  for (const civ of state.civs) {
    if (civ.isDeleted) continue;
    const wars = warsOf(civ.id);
    const mine = state.armies.filter(a => a.civ === civ.id && !a._dead);
    if (wars.length) continue;              // 战时：扩编交由动员逻辑
    // 目标常备数：军力越大越多（1..maxPerCiv）
    const target = Math.max(1, Math.min(P_MAXPER(), 1 + Math.floor(civ.military.power / ARMY_CFG.standingPowerDiv)));
    const maintain = Math.min(ARMY_CFG.sizeMax, Math.max(16, civ.military.power * P_STANDSHARE() / target));
    if (mine.length > target) {
      // 裁军：保留经验最高的（老兵传承），其余复员
      const sorted = [...mine].sort((a, b) => b.exp - a.exp);
      for (const a of sorted.slice(target)) {
        returnPower(a); a._dead = true; changes++;
      }
      if (changes) addEvent(`${civ.name} 偃武修文，裁撤 ${changes} 军归田`, '#7a828c', 'civ');
    } else if (mine.length < target) {
      if (civ.resources.food >= ARMY_CFG.standingMusterFood) {
        civ.resources.food -= ARMY_CFG.standingMusterFood;
        createArmy(civ, { mission: 'drill', standing: true, size: Math.round(maintain * 0.6) });
        changes++;
      }
    }
    // 常备规模双向调节：高于维持线缓缩，低于则回充（每 20 回合 ±8%）
    for (const a of mine) {
      if (a.size > maintain * 1.25) a.size = Math.max(maintain * 0.8, a.size * 0.92);
      else if (a.size < maintain * 0.85) a.size = Math.min(maintain, a.size * 1.08 + 1);
      a.sizePeak = Math.max(a.sizePeak, a.size);
    }
  }
  if (changes) state.armies = state.armies.filter(a => !a._dead);
  return changes;
}

// ─────────────────────────── 寻路 ───────────────────────────
// 可通行：陆地 + （无主 / 本国 / 交战国）；中立国境不得通过
function passableFor(civId) {
  const g = state.grid;
  return (i) => {
    if (g.terrain[i] === T_WATER) return false;
    const o = g.owner[i];
    if (o === 0 || o === civId) return true;
    const r = relOf(civId, o);
    return r && r.war;
  };
}

// ── v7 统一 BFS：WASM 引擎优先，语义等价 JS 兜底 ──
// mode 0 = 无主+本国+交战；mode 1 = 仅本国（溃退）
function wasmBfs(start, civId, maxSteps, mode = 0) {
  if (Wasm.ready) {
    const r = Wasm.bfs(start, civId, maxSteps, mode);
    if (r) return r;
  }
  const pass = mode === 1
    ? (i) => state.grid.terrain[i] !== T_WATER && state.grid.owner[i] === civId
    : passableFor(civId);
  return bfs(start, pass, maxSteps);
}

function reachable(civId, fromCell, enemyId) {
  const g = state.grid;
  const dist = wasmBfs(fromCell, civId, ARMY_CFG.pathMaxSteps, 0).dist;
  for (let i = 0; i < g.n; i++) {
    if (g.owner[i] === enemyId && dist[i] >= 0) return true;
  }
  return false;
}

// BFS 返回 { dist, prev }
function bfs(start, pass, maxSteps) {
  const g = state.grid;
  const dist = new Int16Array(g.n).fill(-1);
  const prev = new Int32Array(g.n).fill(-1);
  const queue = [start];
  dist[start] = 0;
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    const cd = dist[cur];
    if (cd >= maxSteps) continue;
    const k = neighbors(cur, _nbArr);
    for (let d = 0; d < k; d++) {
      const nb = _nbArr[d];
      if (dist[nb] !== -1 || !pass(nb)) continue;
      dist[nb] = cd + 1;
      prev[nb] = cur;
      queue.push(nb);
    }
  }
  return { dist, prev };
}

function computePath(army) {
  const civ = state.civsMap.get(army.civ);
  const enemy = state.civsMap.get(army.enemy);
  if (!civ || !enemy || enemy.isDeleted) { army.path = []; return false; }
  const { dist, prev } = wasmBfs(army.cell, army.civ, ARMY_CFG.pathMaxSteps, 0);
  let best = -1, bestScore = -Infinity;
  const g = state.grid;
  const doc = doctrineOf(army.civ, relOf(army.civ, army.enemy));
  for (const i of enemy.territory) {
    const d = dist[i];
    if (d < 0) continue;
    let score = -d + g.fertility[i] * 0.6 + rng.range(0, 1.2);
    if (i === enemy.capital.idx) score += doc === DOCTRINE_IDX.SIEGE ? 6 : 1.5;
    if (doc === DOCTRINE_IDX.GUERRILLA && g.loyalty[i] < 0.35) score += 3;
    if (score > bestScore) { bestScore = score; best = i; }
  }
  if (best < 0) { army.path = []; return false; }
  army.target = best;
  const path = [];
  for (let cur = best; cur !== -1 && cur !== army.cell; cur = prev[cur]) path.push(cur);
  army.path = path.reverse();
  return true;
}

// ─────────────────────────── v7 军团前置定律 ───────────────────────────
// 拓殖远征调度：返回 'ESCORT'（军团已在场护垦）/ 'DISPATCHED'（已派远征）/ 'FAIL'（无军可派）
export function dispatchColonizer(civ, targetCell) {
  const g = state.grid;
  const tx = cellX(targetCell), ty = cellY(targetCell);
  // 1) 军团邻近目标（≤2）→ 护垦：直接拓土（保持旧扩张速度）
  for (const a of state.armies) {
    if (a.civ !== civ.id || a._dead) continue;
    if (Math.abs(cellX(a.cell) - tx) + Math.abs(cellY(a.cell) - ty) <= 2) return 'ESCORT';
  }
  // 2) 指派最近可用军团（非作战/非玩家锁定/非溃退/非屯垦中）
  let best = null, bestD = Infinity;
  for (const a of state.armies) {
    if (a.civ !== civ.id || a._dead) continue;
    if (a.manualUntil > state.gameTime) continue;
    if (DUTIES[a.mission]?.combat || a.mission === 'retreat' || a.mission === 'colonize') continue;
    const d = Math.abs(cellX(a.cell) - tx) + Math.abs(cellY(a.cell) - ty);
    if (d < bestD) { bestD = d; best = a; }
  }
  if (!best) return 'FAIL';
  // 3) 寻路（可穿本国/无主/交战国境）
  const { dist, prev } = wasmBfs(best.cell, civ.id, ARMY_CFG.pathMaxSteps * 2, 0);
  if (dist[targetCell] < 0) return 'FAIL';
  const path = [];
  for (let cur = targetCell; cur !== -1 && cur !== best.cell; cur = prev[cur]) path.push(cur);
  best.path = path.reverse();
  best.mission = 'colonize';
  best.target = targetCell;
  best._settle = 0;
  best.enemy = -1;
  return 'DISPATCHED';
}

// 拓殖行军（path 失效自愈）
function colonizeStep(army) {
  const g = state.grid;
  if (!army.path.length) {
    const { dist, prev } = wasmBfs(army.cell, army.civ, ARMY_CFG.pathMaxSteps * 2, 0);
    if (dist[army.target] < 0) return false;   // 不可达 → 放弃
    const path = [];
    for (let cur = army.target; cur !== -1 && cur !== army.cell; cur = prev[cur]) path.push(cur);
    army.path = path.reverse();
  }
  const next = army.path.shift();
  if (next === undefined) return true;
  if (g.terrain[next] === T_WATER) { army.path = []; return true; }
  const o = g.owner[next];
  if (o !== 0 && o !== army.civ && !relOf(army.civ, o)?.war) { army.path = []; return true; }
  army.cell = next;
  return true;
}

// 守军判定：目标格（半径 contestedRadius）内的守方军团，按战力降序
export function defendingArmies(defenderId, target) {
  const g = state.grid;
  const r = P_CONTRAD();
  const cx = cellX(target), cy = cellY(target);
  const out = [];
  for (const a of state.armies) {
    if (a.civ !== defenderId || a._dead || a.mission === 'retreat') continue;
    if (Math.abs(cellX(a.cell) - cx) <= r && Math.abs(cellY(a.cell) - cy) <= r) out.push(a);
  }
  out.sort((a, b) => (b.size * (0.5 + b.morale * 0.5)) - (a.size * (0.5 + a.morale * 0.5)));
  return out;
}

// 攻方军团在场判定（占格前置）：目标格 3×3 内有本方军团
export function attackerArmyPresent(civId, target) {
  const g = state.grid;
  const cx = cellX(target), cy = cellY(target);
  for (const a of state.armies) {
    if (a.civ !== civId || a._dead) continue;
    if (Math.abs(cellX(a.cell) - cx) <= 1 && Math.abs(cellY(a.cell) - cy) <= 1) return true;
  }
  return false;
}

// ─────────────────────────── 局部态势观测（战术网与规则教师共用） ───────────────────────────
// 半径 r 内：敌军兵力 / 友军兵力 / 最近敌军距离
function scanLocal(army, r) {
  const g = state.grid;
  const cx = cellX(army.cell), cy = cellY(army.cell);
  let foeSize = 0, allySize = 0, foeDist = 99;
  for (const o of state.armies) {
    if (o._dead || o.civ === army.civ) continue;
    const d = Math.abs(cellX(o.cell) - cx) + Math.abs(cellY(o.cell) - cy);
    if (d > r) continue;
    const hostile = relOf(army.civ, o.civ)?.war;
    if (hostile) { foeSize += o.size; foeDist = Math.min(foeDist, d); }
    else allySize += o.size;
  }
  // 邻域格子归属（3×3）
  let enemyCells = 0, ownCells = 0, emptyCells = 0, loySum = 0, loyN = 0, fortress = 0;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      const i = ny * g.cols + nx;
      const o = g.owner[i];
      if (o === army.civ) { ownCells++; loySum += g.loyalty[i]; loyN++; }
      else if (o && relOf(army.civ, o)?.war) { enemyCells++; fortress = Math.max(fortress, g.defense?.[i] || 0); }
      else if (!o) emptyCells++;
    }
  }
  return { foeSize, allySize, foeDist, enemyCells, ownCells, emptyCells, loyAvg: loyN ? loySum / loyN : 0.5, fortress };
}

// ─────────────────────────── 战术观测向量（36 维，训练↔推理单一事实来源） ───────────────────────────
export const ARMY_OBS_DIM = 36;
export const ARMY_ACTIONS = ['advance', 'siege', 'intercept', 'defend', 'suppress', 'drill', 'rest', 'retreat'];

export function armyObs(army, out = new Float32Array(ARMY_OBS_DIM)) {
  out.fill(0);
  const civ = state.civsMap.get(army.civ);
  if (!civ) return out;
  const g = state.grid;
  const t = state.gameTime;
  const wars = warsOf(army.civ);
  const local = scanLocal(army, P_INTRAD());
  const fin = (v) => Number.isFinite(v) ? v : 0;

  // ── self（8）──
  out[0] = fin(U.clamp(army.size / ARMY_CFG.sizeMax, 0, 1.2));
  out[1] = fin(army.morale);
  out[2] = fin(army.exp / 30);
  out[3] = fin(U.clamp(civ.resources.food / 500, 0, 1.5));
  out[4] = fin((army.sizePeak - army.size) / Math.max(1, army.sizePeak));       // 损耗率
  out[5] = wars.length ? 1 : 0;                                                  // 战时
  out[6] = fin(U.clamp((t - army._lastCombatT) / 120, 0, 1));                    // 久疏战阵
  out[7] = army.manualUntil > t ? 1 : 0;                                         // 玩家军令锁定

  // ── 局部态势（14）──
  out[8] = fin(U.clamp(local.foeSize / 400, 0, 1.5));
  out[9] = fin(U.clamp(local.allySize / 400, 0, 1.5));
  out[10] = fin(U.clamp(local.foeDist / 12, 0, 1));
  out[11] = local.enemyCells / 9;
  out[12] = local.ownCells / 9;
  out[13] = local.emptyCells / 9;
  out[14] = fin(local.loyAvg);
  out[15] = fin(U.clamp(local.fortress / 3, 0, 1));
  // 距首都
  const dc = Math.abs(cellX(army.cell) - civ.capital.x) + Math.abs(cellY(army.cell) - civ.capital.y);
  out[16] = fin(U.clamp(dc / 40, 0, 1));
  // 所在格归属：本国 / 敌境 / 外国 / 无主
  const o = g.owner[army.cell];
  out[17] = o === army.civ ? 1 : 0;
  out[18] = (o && o !== army.civ && relOf(army.civ, o)?.war) ? 1 : 0;
  out[19] = (o && o !== army.civ && !relOf(army.civ, o)?.war) ? 1 : 0;
  out[20] = !o ? 1 : 0;
  // 本格忠诚（本国时）
  out[21] = o === army.civ ? fin(g.loyalty[army.cell]) : 0;
  // 士气差距（对最近敌军）
  const foe = nearestFoeArmy(army, P_INTRAD());
  out[22] = foe ? fin(U.clamp((army.size * (0.5 + army.morale * 0.5)) / Math.max(1, foe.size * (0.5 + foe.morale * 0.5)) - 1, -1, 1)) : 0;
  out[23] = fin(U.clamp((t - army._lastDrillT) / 100, 0, 1));                   // 演训间隔

  // ── 战争态势（8）──
  let myTotal = 0, foeTotal = 0, lead = 0, warTurns = 0, doc = 0, goal = 0;
  if (wars.length) {
    const w = wars.find(x => x.enemy === army.enemy) || wars[0];
    myTotal = mineTroops(army.civ); foeTotal = mineTroops(w.enemy);
    lead = U.clamp(myLeadIn(army, w.rel) / 10, -1, 1);
    warTurns = U.clamp((t - (w.rel.warSince || t - 50)) / 400, 0, 1);
    doc = (doctrineOf(army.civ, w.rel) + 1) / 5;
    goal = U.clamp((w.rel.warGoal === 'conquer' ? 1 : w.rel.warGoal === 'vassalize' ? 0.6 : 0.3), 0, 1);
  }
  out[24] = fin(U.clamp(myTotal / Math.max(1, foeTotal) - 1, -1, 1));
  out[25] = fin(lead);
  out[26] = fin(civ.military.fatigue / 100);
  out[27] = fin(doc);
  out[28] = fin(goal);
  out[29] = fin(warTurns);
  out[30] = fin(civ.economy.stability);

  // ── 全局（5）──
  out[31] = fin(civ.stage / 5);
  out[32] = fin(state.globalPressure / CONFIG.globalPressure.maxPressure);
  out[33] = fin(Math.min(state.armies.length, 30) / 30);
  out[34] = fin(U.clamp(t / 4000, 0, 1));
  out[35] = fin(state.speed / 10);
  return out;
}

function mineTroops(civId) {
  let s = 0;
  for (const a of state.armies) if (a.civ === civId && !a._dead) s += a.size;
  return s;
}
function myLeadIn(army, r) {
  return r.a === army.civ ? (r.warScoreA - r.warScoreB) : (r.warScoreB - r.warScoreA);
}
function nearestFoeArmy(army, r) {
  const cx = cellX(army.cell), cy = cellY(army.cell);
  let best = null, bd = r + 1;
  for (const o of state.armies) {
    if (o._dead || o.civ === army.civ) continue;
    if (!relOf(army.civ, o.civ)?.war) continue;
    const d = Math.abs(cellX(o.cell) - cx) + Math.abs(cellY(o.cell) - cy);
    if (d < bd) { bd = d; best = o; }
  }
  return best;
}

// ─────────────────────────── 规则教师 v2（训练 BC 用 + NN 未就绪时的运行时决策） ───────────────────────────
// v2 升级：威胁×价值×协同三维评估 + 预期战损提前休整 + 战局时机（胜势扩大/劣势转守）
export function teacherDecide(army, obs) {
  const civ = state.civsMap.get(army.civ);
  if (!civ) return 'rest';
  const wars = warsOf(army.civ);
  const atWar = wars.length > 0;
  const war = atWar ? (wars.find(w => w.enemy === army.enemy) || wars[0]) : null;

  // ── 硬护栏 ──
  if (obs) {
    // 玩家军令锁定
    if (obs[7] >= 0.5) return army.mission;
    // 断粮强制休整
    if (obs[3] < 0.06 && army.mission !== 'retreat') return 'rest';
  }

  // ── 溃退判定 ──
  if (army.mission !== 'retreat') {
    if (army.size < army.sizePeak * ARMY_CFG.routSizeRatio || army.morale < ARMY_CFG.routMorale) return 'retreat';
  } else {
    if (army.cell !== civ.capital.idx) return 'retreat';
  }

  if (atWar && war) {
    const doc = doctrineOf(army.civ, war.rel);
    const lead = myLeadIn(army, war.rel);
    // ── 威胁三维（v2：观测驱动，与训练特征同源） ──
    const foePow = obs ? obs[8] : 0;             // 敌军兵力（归一）
    const foeNear = obs ? obs[10] : 1;           // 最近敌军距离
    const edge = obs ? obs[22] : 0;              // 对最近敌军战力优势（-1..1）
    const ally = obs ? obs[9] : 0;               // 友军兵力
    const inHome = obs ? obs[17] : 1;
    const inEnemy = obs ? obs[18] : 0;
    const sizeRatio = army.size / Math.max(1, army.sizePeak);
    // ── 兵力士气管理：提前休整（v2，比 v1 的 0.35 更早止损） ──
    if (army.morale < 0.45 || (sizeRatio < 0.5 && foePow > 0.1 && foeNear < 0.5)) return 'rest';
    // ── 威胁响应 ──
    if (edge < -0.45 && foeNear < 0.4) {
      return doc === DOCTRINE_IDX.GUERRILLA ? 'intercept' : 'defend';   // 敌强避战；游击放冷枪
    }
    if (edge > 0.25 && foeNear < 0.45) return 'intercept';              // 敌弱且近 → 主动歼灭
    if (inHome > 0.5 && foePow > 0.15 && foeNear < 0.5) return 'intercept';   // 敌军入寇 → 迎击
    // ── 学说 ──
    if (doc === DOCTRINE_IDX.DEFENSE) return 'defend';
    if (doc === DOCTRINE_IDX.GUERRILLA && inEnemy > 0.5) return 'advance';    // 游击：入敌境蚕食
    // ── 价值：兵临敌都 ──
    const enemyCiv = state.civsMap.get(war.enemy);
    if (enemyCiv && !enemyCiv.isDeleted) {
      const dc = Math.abs(cellX(army.cell) - enemyCiv.capital.x) + Math.abs(cellY(army.cell) - enemyCiv.capital.y);
      if (dc <= (doc === DOCTRINE_IDX.SIEGE ? 10 : 6)) return 'siege';
    }
    // ── 协同（v2）：孤立遇强收缩 / 集群推进 ──
    if (ally < 0.15 && foePow > 0.2 && foeNear < 0.35) return 'defend';
    // ── 战局时机（v2） ──
    if (lead >= 4 && inEnemy > 0.3) return 'advance';    // 胜势扩大战果
    if (lead <= -4) return 'defend';                     // 劣势转守待援
    return 'advance';
  }

  // ── 和平期（常备权责，同 v1） ──
  if (hasOccupationOrUnrest(civ)) return 'suppress';
  if (hasHostileBorder(civ)) return 'defend';
  if (army.morale < 0.55) return 'rest';
  if (army.exp < 24) return 'drill';
  return (obs && obs[14] < 0.5) ? 'defend' : 'drill';
}

// 该文明是否存在占领区或低忠诚省份（occPhase 格子或 loyalty 洼地，抽样）
function hasOccupationOrUnrest(civ) {
  const g = state.grid;
  const terr = civ.territory;
  const step = Math.max(1, Math.floor(terr.length / 50));
  for (let k = 0; k < terr.length; k += step) {
    const i = terr[k];
    if (g.occPhase[i] > 0 || g.loyalty[i] < 0.42) return true;
  }
  return false;
}

function nearestOwnBorderCell(army) {
  const civ = state.civsMap.get(army.civ);
  if (!civ) return -1;
  const g = state.grid;
  let best = -1, bestD = Infinity;
  for (const i of civ.territory) {
    const k = neighbors(i, _nbArr);
    let front = false;
    for (let d = 0; d < k; d++) {
      const o = g.owner[_nbArr[d]];
      if (o && o !== army.civ && relOf(army.civ, o)?.war) { front = true; break; }
    }
    if (!front) continue;
    const dd = Math.abs(cellX(i) - cellX(army.cell)) + Math.abs(cellY(i) - cellY(army.cell));
    if (dd < bestD) { bestD = dd; best = i; }
  }
  return best;
}

// 是否有交恶/交战邻邦贴边（抽样前 40 格，性能友好）
function hasHostileBorder(civ) {
  const g = state.grid;
  const terr = civ.territory;
  const step = Math.max(1, Math.floor(terr.length / 40));
  for (let k = 0; k < terr.length; k += step) {
    const i = terr[k];
    const n = neighbors(i, _nbArr);
    for (let d = 0; d < n; d++) {
      const o = g.owner[_nbArr[d]];
      if (o && o !== civ.id) {
        const r = relOf(civ.id, o);
        if (r && (r.war || r.score < -30)) return true;
      }
    }
  }
  return false;
}

// ─────────────────────────── 任务决策（NN 优先 + 护栏；玩家军令最高） ───────────────────────────
let TacticalNet = null;   // 动态注入（nn_tactical.js 加载后 registerTacticalNet）
export function registerTacticalNet(net) { TacticalNet = net; }

// 训练遥测（collect_tactical.mjs 用：记录 观测→护栏后教师动作）
let _tacticalTelemetry = null;
export function setTacticalTelemetry(fn) { _tacticalTelemetry = fn; }

function decideDuty(army) {
  // 玩家军令锁定（armiesTick 中 manualUntil 检查）——此处不再覆盖
  const obs = armyObs(army);
  let duty;
  let viaNet = false;
  if (TacticalNet && TacticalNet.ready && SYS().tacticalNet !== false) {
    // v7 混合仲裁：NN 概率分布 × 规则情境评分（NN 提供多样性先验，规则验证可执行性）
    // 消除纯 argmax 全军趋同与低级错误（如敌强还 advance）
    const probs = TacticalNet.probs(obs);
    duty = arbitrate(army, obs, probs);
    viaNet = true;
  } else {
    duty = teacherDecide(army, obs);
  }
  // ── 硬护栏（任何决策者都不可越过） ──
  const atWar = warsOf(army.civ).length > 0;
  if (!atWar && (duty === 'advance' || duty === 'siege' || duty === 'intercept')) duty = 'defend';
  if (duty === 'intercept' && !nearestFoeArmy(army, P_INTRAD())) duty = atWar ? 'advance' : 'defend';
  if (duty === 'suppress' && !hasLowLoyaltyGround(army)) duty = 'drill';
  // 训练采集（仅教师决策时记录——网本身不产生新训练分布）
  if (_tacticalTelemetry && !viaNet) _tacticalTelemetry(army, obs, duty);
  return duty;
}

// ── v7 规则情境评分：每个任务在当前态势下的适配度 ∈ [0, 1]（0 = 不可行） ──
const DUTY_IDX = { advance: 0, siege: 1, intercept: 2, defend: 3, suppress: 4, drill: 5, rest: 6, retreat: 7 };
const _dutyScore = new Float32Array(8);
function dutyScores(army, obs) {
  const S = _dutyScore;
  S.fill(0);
  const at = (k, v) => { if (v > S[DUTY_IDX[k]]) S[DUTY_IDX[k]] = v; };
  const civ = state.civsMap.get(army.civ);
  if (!civ) { at('rest', 1); return S; }
  const wars = warsOf(army.civ);
  const foePow = obs[8], foeNear = obs[10], edge = obs[22], ally = obs[9];
  const inHome = obs[17], inEnemy = obs[18];
  const sizeRatio = army.size / Math.max(1, army.sizePeak);
  const morale = army.morale;

  if (army.mission === 'retreat') { at('retreat', 1); return S; }
  // 崩坏态：休整/溃退
  if (morale < 0.35 || sizeRatio < 0.35) { at('rest', 1); at('retreat', sizeRatio < ARMY_CFG.routSizeRatio ? 1 : 0.3); return S; }

  if (wars.length) {
    const war = wars.find(w => w.enemy === army.enemy) || wars[0];
    const doc = doctrineOf(army.civ, war.rel);
    const lead = myLeadIn(army, war.rel);
    // 截击：敌近且有胜算（弱敌强追 / 守土迎击）
    at('intercept', U.clamp((0.55 + edge * 0.5) * (foeNear < 0.4 ? 1 : foeNear < 0.7 ? 0.45 : 0.1) + (inHome > 0.5 && foePow > 0.1 ? 0.25 : 0), 0, 1));
    // 推进：在敌境/有胜势时高
    at('advance', U.clamp((inEnemy > 0.5 ? 0.85 : 0.5) * (lead >= 0 ? 1 : 0.55) * (morale > 0.5 ? 1 : 0.45), 0, 1));
    // 围攻：距敌都
    const enemyCiv = state.civsMap.get(war.enemy);
    if (enemyCiv && !enemyCiv.isDeleted) {
      const dc = Math.abs(cellX(army.cell) - enemyCiv.capital.x) + Math.abs(cellY(army.cell) - enemyCiv.capital.y);
      at('siege', dc <= 6 ? 1 : dc <= 10 ? 0.55 : 0.12);
    }
    // 戍边：本土防御 / 学说守御 / 避强
    at('defend', U.clamp((inHome > 0.5 ? 0.85 : 0.45) * (doc === DOCTRINE_IDX.DEFENSE ? 1.15 : 1) * (edge < -0.3 ? 1.25 : 1), 0, 1));
    // 休整：低士气
    at('rest', morale < 0.5 ? 1 : 0.18);
    // 溃退：败象
    at('retreat', (sizeRatio < 0.5 || morale < 0.45) ? 0.7 : 0.04);
    // 维稳/演训（战时低可行）
    at('suppress', inHome > 0.5 && obs[21] < 0.4 ? 0.35 : 0.05);
    at('drill', 0.05);
  } else {
    // 和平期常备权责（战斗任务 0 分——硬护栏一致）
    at('suppress', hasOccupationOrUnrest(civ) ? 1 : 0);
    at('defend', hasHostileBorder(civ) ? 0.85 : 0.3);
    at('drill', army.exp < 24 ? 0.9 : 0.4);
    at('rest', morale < 0.55 ? 0.95 : 0.25);
  }
  return S;
}

// ── v7 混合仲裁：score = p^α × (0.25 + ruleScore)，α=0.6 ──
function arbitrate(army, obs, probs) {
  const S = dutyScores(army, obs);
  let best = 7, bestV = -1;   // 兜底 rest
  for (let k = 0; k < 8; k++) {
    const p = probs[k], s = S[k];
    if (s <= 0) continue;                       // 不可行动作直接排除
    const v = Math.pow(Math.max(p, 1e-4), 0.6) * (0.25 + s);
    if (v > bestV) { bestV = v; best = k; }
  }
  return ARMY_ACTIONS[best];
}

function hasLowLoyaltyGround(army) {
  const civ = state.civsMap.get(army.civ);
  if (!civ) return false;
  return hasOccupationOrUnrest(civ);
}

// ─────────────────────────── 主循环 ───────────────────────────
export function armiesTick() {
  if (!SYS()?.enabled) return;
  // 常备军建制维持（先于军团数短路——军团全灭后仍可重建）
  if (state.gameTime % 20 === 0) ensureStanding();
  if (!state.armies.length) return;
  const g = state.grid;
  const t = state.gameTime;

  // ── 战时动员补充（既有逻辑） ──
  if (t % ARMY_CFG.musterEvery === 0) {
    for (const civ of state.civs) {
      if (civ.isDeleted || civ.overlord) continue;
      const wars = warsOf(civ.id);
      if (!wars.length) continue;
      for (const w of wars) {
        if (rng.chance(0.5)) musterForWar(civ.id, w.enemy, 1, true);
      }
    }
  }

  // ── 常备军建制维持：已前移至 length 短路之前（军团全灭可重建） ──

  // ── 空间索引（野战判定） ──
  const byCell = new Map();
  for (const a of state.armies) {
    if (!byCell.has(a.cell)) byCell.set(a.cell, []);
    byCell.get(a.cell).push(a);
  }

  const fought = new Set();
  let attackBudget = ARMY_CFG.attackBudgetPerTick;

  for (const army of state.armies) {
    const civ = state.civsMap.get(army.civ);
    if (!civ || civ.isDeleted) continue;

    // ── 维持费（任务计价） ──
    const duty = DUTIES[army.mission] || DUTIES.garrison;
    civ.resources.food = Math.max(0, civ.resources.food - army.size * ARMY_CFG.upkeepFoodPerSize * duty.upkeep * P_UPKEEP());
    const starving = civ.resources.food <= 0.5;
    army.morale = U.clamp(army.morale + (starving ? -0.03 : 0.006) + (civ.military.morale - 0.7) * 0.004, 0.1, 1);

    // ── 经验双向演化：久疏战阵衰减（演训免疫） ──
    if (t - army._lastCombatT > P_DECAY() && t - army._lastDrillT > P_DECAY() && army.exp > 0 && t % 10 === 0) {
      army.exp = Math.max(0, army.exp - 0.1);
    }

    // ── 溃退判定 ──
    if (army.mission !== 'retreat') {
      if (army.size < army.sizePeak * ARMY_CFG.routSizeRatio || army.morale < ARMY_CFG.routMorale) {
        army.mission = 'retreat';
        army.path = [];
        if (army.size >= 45) addEvent(`${army.name} 兵败如山倒，溃退还乡`, '#e0a052', 'war');
      }
    }

    // ── 战术决策（每 4 回合；玩家军令期间跳过；v7：拓殖远征不被打断） ──
    const decideDue = (t + army.id) % ARMY_CFG.decideEvery === 0;
    const colonizing = army.mission === 'colonize' && g.owner[army.target] === 0;
    if (decideDue && army.manualUntil <= t && army.mission !== 'retreat' && !colonizing) {
      const newDuty = decideDuty(army);
      if (newDuty !== army.mission) applyDuty(army, newDuty);
    }

    // ── 哗变（权责：动荡文明军心涣散） ──
    if (civ.economy.stability < 0.15 && army.exp > 8 && rng.chance(0.003)) {
      army.exp *= 0.5; army.morale = Math.max(0.1, army.morale - 0.3);
      addEvent(`${army.name} 前线哗变，军心涣散`, '#ff8844', 'war', true);
    }

    // ── 任务执行 ──
    switch (army.mission) {
      case 'retreat': {
        // v7 追击战：同格敌军 → 撤退军额外损耗（兵败如山倒）
        if (P_PURSUE() > 0) {
          for (const o of state.armies) {
            if (o.civ === army.civ || o._dead) continue;
            if (o.cell !== army.cell || !relOf(army.civ, o.civ)?.war) continue;
            army.size = Math.max(0, army.size * (1 - P_PURSUE() * rng.range(0.6, 1.2)));
            if (rng.chance(0.35)) spawnEffect('battle', army.cell, { color: '#e05252' });
            break;
          }
        }
        if (army.cell === civ.capital.idx) {
          if (warsOf(army.civ).length) {
            army.mission = 'advance'; army.morale = Math.min(0.6, army.morale + 0.25);
            army.sizePeak = army.size;
            computePath(army);
          } else {
            army.mission = 'rest'; army.sizePeak = army.size;   // 常备军溃退回都 → 休整保留
          }
        } else {
          stepToward(army, civ.capital.idx);
        }
        break;
      }
      case 'advance':
      case 'siege': {
        const doc = doctrineOf(army.civ, relOf(army.civ, army.enemy));
        let steps = ARMY_CFG.marchPerTick + (doc === DOCTRINE_IDX.BLITZ && army.mission === 'advance' ? 1 : 0);
        while (steps-- > 0 && army.path.length) {
          const next = army.path[0];
          const no = g.owner[next];
          if (g.terrain[next] === T_WATER || (no !== 0 && no !== army.civ && !relOf(army.civ, no)?.war)) {
            army.path = []; break;
          }
          army.cell = next;
          army.path.shift();
        }
        break;
      }
      case 'intercept': {
        const foe = nearestFoeArmy(army, P_INTRAD());
        if (foe) {
          // 直线逼近敌军（不走 BFS——截击是短程冲刺）
          stepTowardFree(army, foe.cell);
          // 截击半径内接敌 → 野战（fought 集合防重复）
          if (!fought.has(army.id) && Math.abs(cellX(army.cell) - cellX(foe.cell)) + Math.abs(cellY(army.cell) - cellY(foe.cell)) <= 1) {
            fieldBattle(army, foe); fought.add(army.id); fought.add(foe.id);
          }
        }
        break;
      }
      case 'colonize': {
        // v7 拓殖远征：行军 → 抵近 → 屯垦 settleTurns 回合 → 易帜
        const d = Math.abs(cellX(army.cell) - cellX(army.target)) + Math.abs(cellY(army.cell) - cellY(army.target));
        if (d > 1) {
          if (!colonizeStep(army)) { army.mission = 'defend'; army.target = -1; }
        } else {
          const o = g.owner[army.target];
          if (o === 0) {
            army._settle = (army._settle || 0) + 1;
            if (rng.chance(0.10)) spawnEffect('blessing', army.target, { color: civ.color });
            if (army._settle >= P_COLONIZE()) {
              setOwner(army.target, army.civ);
              civ.stats.cellsTaken++;
              army._settle = 0;
              army.mission = 'defend';
              addEvent(`${army.name} 屯垦拓土，${civ.name} 疆域又辟新土`, '#7ec8a9', 'civ');
            }
          } else {
            // 目标已被占（他国抢先/本国他军已拓）→ 收工转常备
            army.mission = 'defend'; army.target = -1; army._settle = 0;
          }
        }
        break;
      }
      case 'suppress': {
        // 维稳：所在格忠诚抬升 + 邻格减半（每 2 回合）
        if (t % 2 === 0 && g.owner[army.cell] === army.civ) {
          const gain = P_SUPPGAIN();
          g.loyalty[army.cell] = Math.min(0.95, g.loyalty[army.cell] + gain);
          const k = neighbors(army.cell, _nbArr);
          for (let d = 0; d < k; d++) {
            const nb = _nbArr[d];
            if (g.owner[nb] === army.civ) g.loyalty[nb] = Math.min(0.95, g.loyalty[nb] + gain * 0.5);
          }
          if (rng.chance(0.02)) spawnEffect('blessing', army.cell, { color: civ.color });
        }
        break;
      }
      case 'drill': {
        if (t % 3 === 0) {
          army.exp = Math.min(30, army.exp + 0.15);
          army.morale = U.clamp(army.morale + 0.004, 0.1, 1);
          army._lastDrillT = t;
        }
        break;
      }
      case 'rest': {
        if (t % 2 === 0) army.morale = U.clamp(army.morale + 0.012, 0.1, 1);
        break;
      }
      case 'defend': {
        // 戍边：若不在边境格，向最近边境缓移（低频）
        if (t % 8 === 0 && !atBorder(army)) {
          const home = nearestOwnBorderCell(army);
          if (home >= 0) { army.target = home; army.path = []; stepTowardFree(army, home); }
        }
        break;
      }
    }

    // ── 野战会战（戍边军自动迎击：半径 2） ──
    if (!fought.has(army.id) && army.mission !== 'retreat') {
      const foe = findFoe(army, byCell, fought);
      if (foe) { fieldBattle(army, foe); fought.add(army.id); fought.add(foe.id); }
    }

    // ── 攻格（推进/围攻）：v7 守军驱逐定律 ──
    // 目标有守军 → 先会战驱逐（败逃/全灭），守军敞开后方可占格；
    // 无守军 → 贴近敌格冷却转好即结算。
    if (attackBudget > 0 && (army.mission === 'advance' || army.mission === 'siege') && army.cooldown-- <= 0) {
      army.cooldown = ARMY_CFG.attackEvery;
      const enemy = state.civsMap.get(army.enemy);
      if (enemy && !enemy.isDeleted) {
        const tgt = pickSiegeTarget(army, enemy);
        if (tgt >= 0) {
          army._battleFlash = t;
          attackBudget--;
          const defenders = defendingArmies(enemy.id, tgt);
          if (defenders.length) {
            // v7 军团争锋：先击破守军，守军败逃/全灭后下一冷却期占领
            fieldBattle(army, defenders[0]);
          } else {
            resolveAttack(civ, enemy, tgt, { viaArmy: army });
          }
        }
      }
    }
  }

  // 清理
  if (state.armies.some(a => a._dead)) {
    state.armies = state.armies.filter(a => !a._dead);
  }

  // ── 战争结束的任务转场（v6：不再解散，转常备权责） ──
  if (t % 20 === 0) {
    for (const army of state.armies) {
      const civ = state.civsMap.get(army.civ);
      if (!civ || civ.isDeleted) { army._dead = true; continue; }
      const wars = warsOf(army.civ);
      if (!wars.length) {
        // 停战：战时军任务转常备（经验保留——老兵传承）
        if (army.mission === 'advance' || army.mission === 'siege' || army.mission === 'intercept') {
          army.mission = 'defend'; army.enemy = -1; army.path = [];
        }
      } else if (army.enemy < 0 || !wars.some(w => w.enemy === army.enemy)) {
        const nw = wars[0];
        army.enemy = nw.enemy;
        army.mission = 'advance';
        computePath(army);
      }
    }
    state.armies = state.armies.filter(a => !a._dead);
  }
}

// 任务落地（含寻路触发）
function applyDuty(army, duty) {
  army.mission = duty;
  army.path = [];
  if (duty === 'advance' || duty === 'siege') {
    if (army.enemy < 0) {
      const wars = warsOf(army.civ);
      if (wars.length) army.enemy = wars[0].enemy;
    }
    if (army.enemy >= 0) computePath(army);
  }
}

function atBorder(army) {
  const g = state.grid;
  const k = neighbors(army.cell, _nbArr);
  for (let d = 0; d < k; d++) {
    const o = g.owner[_nbArr[d]];
    if (o !== army.civ) return true;      // 无主/他国均算边界
  }
  return false;
}

// 自由步进（截击/戍边用：四邻中距目标最近的可通行格）
function stepTowardFree(army, destCell) {
  if (army.cell === destCell) return;
  const g = state.grid;
  const cx = cellX(army.cell), cy = cellY(army.cell);
  const dx = cellX(destCell) - cx, dy = cellY(destCell) - cy;
  // 轴向优先：先走差值大的轴
  const tryMoves = Math.abs(dx) >= Math.abs(dy)
    ? [[Math.sign(dx), 0], [0, Math.sign(dy)]]
    : [[0, Math.sign(dy)], [Math.sign(dx), 0]];
  for (const [mx, my] of tryMoves) {
    if (!mx && !my) continue;
    const nx = cx + mx, ny = cy + my;
    if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
    const ni = ny * g.cols + nx;
    if (g.terrain[ni] === T_WATER) continue;
    const o = g.owner[ni];
    if (o === 0 || o === army.civ) { army.cell = ni; return; }
  }
  // 交战国境也可穿（截击场景）
  for (const [mx, my] of tryMoves) {
    if (!mx && !my) continue;
    const nx = cx + mx, ny = cy + my;
    if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
    const ni = ny * g.cols + nx;
    if (g.terrain[ni] === T_WATER) continue;
    if (relOf(army.civ, g.owner[ni])?.war) { army.cell = ni; return; }
  }
}

// ─────────────────────────── 野战会战 ───────────────────────────
function findFoe(army, byCell, fought) {
  const g = state.grid;
  const cx = cellX(army.cell), cy = cellY(army.cell);
  let best = null, bestD = Infinity;
  for (let dx = -2; dx <= 2; dx++) {          // v6：戍边军迎击半径 2（抗击权责）
    for (let dy = -2; dy <= 2; dy++) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      const list = byCell.get(ny * g.cols + nx);
      if (!list) continue;
      for (const other of list) {
        if (other.civ === army.civ || fought.has(other.id)) continue;
        if (!relOf(army.civ, other.civ)?.war) continue;
        const dd = Math.abs(dx) + Math.abs(dy);
        if (dd < bestD) { bestD = dd; best = other; }
      }
    }
  }
  return best;
}

function fieldBattle(a, b) {
  const civA = state.civsMap.get(a.civ), civB = state.civsMap.get(b.civ);
  if (!civA || !civB) return;
  const docA = doctrineOf(a.civ, relOf(a.civ, b.civ));
  const docB = doctrineOf(b.civ, relOf(b.civ, a.civ));
  const stanceMul = (doc) => doc === DOCTRINE_IDX.DEFENSE ? 1.18
    : doc === DOCTRINE_IDX.GUERRILLA ? 1.1
    : doc === DOCTRINE_IDX.BLITZ ? 1.08 : 1;
  const pow = (army, doc) => army.size * (0.55 + army.morale * 0.55) * (1 + army.exp * 0.005)
    * stanceMul(doc) * rng.range(0.78, 1.22);
  const pA = pow(a, docA), pB = pow(b, docB);
  b.size = Math.max(0, b.size - pA * ARMY_CFG.fieldDmg * 0.16);
  a.size = Math.max(0, a.size - pB * ARMY_CFG.fieldDmg * 0.14);
  a._battleT = state.gameTime;
  b._battleT = state.gameTime;
  a._lastCombatT = state.gameTime;
  b._lastCombatT = state.gameTime;
  a.exp = Math.min(30, a.exp + 0.5);
  b.exp = Math.min(30, b.exp + 0.5);
  if (a.size + b.size > 150 && state.gameTime - (a._lastReported || -999) > 90) {
    a._lastReported = state.gameTime;
    const site = TERRAIN_NAME(a.cell);
    addEvent(`${a.name} 与 ${b.name} 会战于${site}，血染沙场`, '#e05252', 'war');
  }
  if (a.size > b.size) { a.morale = U.clamp(a.morale + 0.02, 0.1, 1); b.morale = U.clamp(b.morale - 0.05, 0.1, 1); }
  else { b.morale = U.clamp(b.morale + 0.02, 0.1, 1); a.morale = U.clamp(a.morale - 0.05, 0.1, 1); }
  if (rng.chance(0.6)) spawnEffect('battle', a.cell, { color: '#e05252' });
  // ── v7 败象即溃：军与军决出土地 ──
  // 全灭 → 解散；败象（兵力<峰值×fieldBreakSize 或 士气<fieldBreakMorale）→ 强制败逃
  // 败逃军让出阵地；胜方获短冷却（兵锋直取其地）
  let winner = null, loser = null;
  if (a.size <= 6) { a._dead = true; addEvent(`${a.name} 全军覆没`, '#ff5555', 'war'); loser = a; winner = b; }
  if (b.size <= 6) { b._dead = true; addEvent(`${b.name} 全军覆没`, '#ff5555', 'war'); loser = b; winner = a; }
  if (!loser) {
    const broke = (x) => x.size < x.sizePeak * ARMY_CFG.fieldBreakSize || x.morale < ARMY_CFG.fieldBreakMorale;
    if (broke(b) && !broke(a)) { loser = b; winner = a; }
    else if (broke(a) && !broke(b)) { loser = a; winner = b; }
  }
  if (loser && !loser._dead) {
    loser.mission = 'retreat';
    loser.path = [];
    addEvent(`${winner.name} 击破 ${loser.name}，敌军溃逃出阵地`, '#e05252', 'war');
  }
  if (winner && winner.mission !== 'retreat') {
    winner.cooldown = Math.min(winner.cooldown, 3);   // 兵锋直指敞开之地
    winner.morale = U.clamp(winner.morale + 0.03, 0.1, 1);
  }
}

function TERRAIN_NAME(i) {
  const t = state.grid.terrain[i];
  return ['青野', '密林', '丘陵', '危岩', '泽国', '荒漠'][t] || '四界';
}

// ─────────────────────────── 围攻目标 ───────────────────────────
function pickSiegeTarget(army, enemy) {
  const g = state.grid;
  const cx = cellX(army.cell), cy = cellY(army.cell);
  let best = -1, bestScore = -Infinity;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      if (!dx && !dy) continue;
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      const ni = ny * g.cols + nx;
      if (g.owner[ni] !== enemy.id) continue;
      let score = g.fertility[ni] + (ni === enemy.capital.idx ? 4 : 0) + rng.range(0, 0.5);
      if (score > bestScore) { bestScore = score; best = ni; }
    }
  }
  if (best < 0 && g.owner[army.cell] === enemy.id) best = army.cell;
  return best;
}

// ─────────────────────────── 驻军防御加成（military.js 消费） ───────────────────────────
export function armyGarrisonBonus(defenderId, target) {
  if (!SYS()?.enabled || !state.armies.length) return 1;
  const g = state.grid;
  const cx = cellX(target), cy = cellY(target);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      for (const a of state.armies) {
        if (a.civ !== defenderId || a.cell !== ny * g.cols + nx) continue;
        return allDefensive(defenderId) ? 1.38 : ARMY_CFG.garrisonDefBonus;
      }
    }
  }
  return 1;
}

// ── 维稳覆盖（loyalty.js 叛乱判定消费：覆盖格叛乱概率减半） ──
export function suppressCovered(cellIdx) {
  if (!SYS()?.enabled) return false;
  const g = state.grid;
  const cx = cellX(cellIdx), cy = cellY(cellIdx);
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      for (const a of state.armies) {
        if (a.mission === 'suppress' && a.cell === ny * g.cols + nx) return true;
      }
    }
  }
  return false;
}

const _atCell = [];
export function armiesAtCell(cellIdx) {
  _atCell.length = 0;
  for (const a of state.armies) if (a.cell === cellIdx) _atCell.push(a);
  return _atCell;
}

export function civHasActiveFieldArmy(civId, enemyId) {
  if (!SYS()?.enabled) return false;
  for (const a of state.armies) {
    if (a.civ === civId && a.enemy === enemyId && (a.mission === 'advance' || a.mission === 'siege' || a.mission === 'intercept') && !a._dead) return true;
  }
  return false;
}

// ─────────────────────────── 溃退寻路 ───────────────────────────
function stepToward(army, destCell) {
  if (army.cell === destCell) return;
  const g = state.grid;
  const { dist, prev } = wasmBfs(destCell, army.civ, 120, 1);
  if (dist[army.cell] < 0) {
    army.cell = destCell;
    return;
  }
  const next = prev[army.cell];
  if (next >= 0 && next !== army.cell && g.terrain[next] !== T_WATER) army.cell = next;
}

// ─────────────────────────── 主网探针（ai_features v4 消费） ───────────────────────────
// 军团是文明主网络的「眼睛」：把军团层的态势压缩为 8 维特征注入主网 SELF 观测
export function armyProbeFeatures(civ, out = new Float32Array(8)) {
  out.fill(0);
  if (!SYS()?.enabled) return out;
  const fin = (v) => Number.isFinite(v) ? v : 0;
  const mine = state.armies.filter(a => a.civ === civ.id && !a._dead);
  if (!mine.length) return out;
  let sizeSum = 0, moraleSum = 0, expSum = 0, combat = 0, suppressN = 0, upkeepSum = 0;
  for (const a of mine) {
    sizeSum += a.size;
    moraleSum += a.morale;
    expSum += a.exp;
    if (DUTIES[a.mission]?.combat) combat++;
    if (a.mission === 'suppress') suppressN++;
    upkeepSum += a.size * ARMY_CFG.upkeepFoodPerSize * (DUTIES[a.mission]?.upkeep ?? 0.25);
  }
  const g = state.grid;
  let exposure = 0;   // 前线敌军暴露：敌军距我领土质心的近度
  let wx = 0, wy = 0;
  for (const i of civ.territory) { wx += cellX(i); wy += cellY(i); }
  wx /= civ.territory.length; wy /= civ.territory.length;
  let foeNear = 99;
  for (const a of state.armies) {
    if (a.civ === civ.id || a._dead) continue;
    if (!relOf(civ.id, a.civ)?.war) continue;
    foeNear = Math.min(foeNear, Math.abs(cellX(a.cell) - wx) + Math.abs(cellY(a.cell) - wy));
  }
  exposure = foeNear >= 99 ? 0 : Math.max(0, 1 - foeNear / 40);

  out[0] = fin(Math.min(mine.length, 6) / 6);                                    // 常备军团数
  out[1] = fin(U.clamp(sizeSum / Math.max(1, civ.military.power), 0, 1.5));       // 兵力/军力
  out[2] = fin(moraleSum / mine.length);                                         // 均士气
  out[3] = fin(expSum / mine.length / 30);                                        // 均经验
  out[4] = fin(exposure);                                                        // 前线敌军暴露
  out[5] = fin(Math.min(suppressN, 3) / 3);                                       // 维稳覆盖
  out[6] = fin(Math.min(combat, 4) / 4);                                         // 作战军占比
  out[7] = fin(U.clamp(upkeepSum / Math.max(1, civ.resources.food || 1) * 30, 0, 1)); // 维持负担
  return out;
}

// ─────────────────────────── 选中 / 军令（天机阁敕令） ───────────────────────────
export function armyById(id) {
  for (const a of state.armies) if (a.id === id) return a;
  return null;
}

export function armyAtCell(cellIdx) {
  const g = state.grid;
  const cx = cellX(cellIdx), cy = cellY(cellIdx);
  let best = null, bestD = 5;
  for (const a of state.armies) {
    const d = Math.abs(cellX(a.cell) - cx) + Math.abs(cellY(a.cell) - cy);
    if (d <= 1 && d < bestD) { bestD = d; best = a; }
  }
  return best;
}

// 军令：指定军开赴目标格（敌格→进攻；己方格→驻防/维稳）
export function commandArmy(armyId, cellIdx) {
  const army = armyById(armyId);
  if (!army || cellIdx < 0 || cellIdx >= state.grid.n) return false;
  const g = state.grid;
  if (g.terrain[cellIdx] === T_WATER) { addEvent('军令无效：水泽不可驻军', '#888', 'war'); return false; }
  const o = g.owner[cellIdx];
  if (o !== 0 && o !== army.civ && !relOf(army.civ, o)?.war) {
    addEvent('军令无效：不可越境开进（须先宣战）', '#888', 'war'); return false;
  }
  const { dist, prev } = wasmBfs(army.cell, army.civ, ARMY_CFG.pathMaxSteps * 2, 0);
  if (dist[cellIdx] >= 0) {
    const path = [];
    for (let cur = cellIdx; cur !== -1 && cur !== army.cell; cur = prev[cur]) path.push(cur);
    army.path = path.reverse();
    if (o && o !== army.civ) {
      army.mission = 'advance'; army.enemy = o;          // 直指敌境 → 征伐
    } else {
      army.mission = g.loyalty[cellIdx] < 0.45 ? 'suppress' : 'defend';   // 己方 → 维稳/驻防
    }
    army.target = cellIdx;
    army.manualUntil = state.gameTime + 60;               // 玩家意志：60 回合内战术 AI 不改任务
    addEvent(`敕令既下：${army.name} 挥师出征`, '#d4a843', 'war');
    return true;
  }
  army.mission = 'garrison';
  addEvent(`${army.name} 无路可抵，就地待命`, '#7a828c', 'war');
  return false;
}

// ─────────────────────────── 渲染数据 ───────────────────────────
export function armyRenderTick() {
  const cs = state.grid?.cellSize || 12;
  for (const a of state.armies) {
    const tx = (cellX(a.cell) + 0.5) * cs, ty = (cellY(a.cell) + 0.5) * cs;
    a.px = a.px === undefined ? tx : a.px + (tx - a.px) * 0.22;
    a.py = a.py === undefined ? ty : a.py + (ty - a.py) * 0.22;
  }
}

// ─────────────────────────── 序列化 ───────────────────────────
export function serializeArmies() {
  return {
    sys: { ...state.armySystem },
    list: state.armies.map(a => ({
      id: a.id, civ: a.civ, name: a.name, cell: a.cell,
      size: Math.round(a.size), sizePeak: Math.round(a.sizePeak),
      morale: Math.round(a.morale * 100) / 100, exp: Math.round(a.exp * 10) / 10,
      mission: a.mission, enemy: a.enemy, target: a.target,
      cooldown: a.cooldown, bornAt: a.bornAt,
      standing: !!a.standing, manualUntil: a.manualUntil || 0,
      _lastCombatT: a._lastCombatT || -999, _lastDrillT: a._lastDrillT || -999,
      px: Math.round(a.px), py: Math.round(a.py),
    })),
  };
}

export function deserializeArmies(data) {
  if (!data || !Array.isArray(data.list)) {
    // 旧档（≤v4）无军队字段 → 关闭系统并清空
    state.armies = [];
    if (state.armySystem) state.armySystem.enabled = false;
    Bus.emit('armySystemToggled', false);
    return;
  }
  const sys = state.armySystem || (state.armySystem = { enabled: false, nextId: 1 });
  sys.enabled = !!data.sys?.enabled;
  sys.nextId = data.sys?.nextId || 1;
  // v6 参数：存档里的值覆盖（缺省保留代码默认）
  for (const k of ['standingShare', 'maxPerCiv', 'upkeepMul', 'suppressGain', 'expDecayEvery', 'interceptRadius', 'tacticalNet']) {
    if (data.sys && data.sys[k] !== undefined) sys[k] = data.sys[k];
  }
  state.armies = data.list.filter(a => state.civsMap.has(a.civ)).map(a => ({
    ...a,
    path: [],
    _battleT: 0, _battleFlash: 0, _dead: false,
  }));
  Bus.emit('armySystemToggled', sys.enabled);
}
