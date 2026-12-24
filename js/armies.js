// ═══════════════════════════════════════════════════════════
// armies.js — 可视集团军系统（v5）
//
// 把战争从「前线格子互相吞」升级为看得见的战争：
//   · 集团军实体：征募 → 行军（BFS 寻路）→ 野战会战 → 围攻坚城
//     → 溃退重整 → 复员，全程在地图上以战旗呈现
//   · 学说调制行军速度 / 目标选择 / 会战风格（闪电/围攻/消耗/防御/游击）
//   · 与军事引擎共用 resolveAttack（military.js）：占格、战果、
//     疲劳、占领三阶段、和约谈判全部一致——只是「由谁在哪打」变得可见
//   · 开发者模式开关（默认关）：关闭即回到 v4 抽象战争，零行为差异
//
// 性能预算：≤60 军 · 每 5 回合重定目标 · BFS 上限 90 步 · 零每帧分配
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, rng, addEvent, chronicle, Bus } from './core.js';
import { T_WATER, setOwner, cellX, cellY, neighbors, N4 } from './world.js';
import { warsOf, relOf } from './diplomacy.js';
import { doctrineOf, DOCTRINE_IDX, WAR_DOCTRINES, allDefensive } from './warfare.js';
import { resolveAttack } from './military.js';
import { spawnEffect } from './render.js';

export const ARMY_CFG = {
  maxPerCiv: 4,
  musterEvery: 8,            // 征募判定间隔（回合）
  musterFood: 55, musterMaterials: 40,
  sizeBase: 34, sizePerPower: 0.5, sizeMax: 190,
  upkeepFoodPerSize: 0.0022, // 每兵每回合粮秣（作战军；驻防/待命军免维护）
  attackEvery: 8,            // 每军攻格冷却
  attackBudgetPerTick: 4,    // 全局每回合集团军攻格上限（对齐旧版抽象预算节奏）
  marchPerTick: 1,           // 每回合步数（闪电 +1）
  routSizeRatio: 0.30,       // 兵力低于峰值此比例 → 溃退
  routMorale: 0.24,
  garrisonDefBonus: 1.24,    // 驻军护格防御乘数
  fieldDmg: 0.15,            // 野战每回合杀伤系数
  pathMaxSteps: 90,
};

const ORDINALS = ['一', '二', '三', '四', '五'];
const _nbArr = new Array(4);

// ─────────────────────────── 初始化 / 事件挂接 ───────────────────────────
export function initArmies() {
  Bus.on('war', ({ a, b }) => {
    if (!state.armySystem?.enabled) return;
    // 宣战即动员：双方各出一军奔赴前线（规模取军力切片）
    musterForWar(a, b, 1);
    musterForWar(b, a, 1);
  });
  Bus.on('civDied', (civ) => disbandCivArmies(civ.id, true));
  // 新世界沿用「实验特性」持久化偏好（开发者模式勾选）
  Bus.on('gameStarted', () => {
    try {
      const prefs = JSON.parse(localStorage.getItem('fourRealms_devPrefs') || '{}');
      if (prefs.armySystem && !state.armySystem.enabled) setArmySystem(true);
      if (prefs.nnNaming === false) state.nnNaming = false;
    } catch (_) { /* localStorage 不可用 → 默认关闭 */ }
  });
  Bus.on('worldRebuilt', () => { /* 读档后军队由 deserialize 恢复；渲染层坐标自愈 */ });
}

// ─────────────────────────── 开关（开发者模式） ───────────────────────────
export function setArmySystem(on) {
  const sys = state.armySystem || (state.armySystem = { enabled: false, nextId: 1 });
  if (sys.enabled === on) return;
  sys.enabled = on;
  if (on) {
    // 已进行中的战争立即动员
    let n = 0;
    for (const [, r] of state.relations) {
      if (!r.war) continue;
      n += musterForWar(r.a, r.b, 1);
      n += musterForWar(r.b, r.a, 1);
    }
    addEvent(n ? `天机阁开启「沙场点兵」——${n} 支集团军誓师出征` : '天机阁开启「沙场点兵」', '#d4a843', 'gold', true);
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

function musterForWar(civId, enemyId, count, quiet = false) {
  const civ = state.civsMap.get(civId), enemy = state.civsMap.get(enemyId);
  if (!civ || !enemy || civ.isDeleted || enemy.isDeleted) return 0;
  if (!relOf(civId, enemyId)?.war) return 0;
  let made = 0;
  for (let k = 0; k < count; k++) {
    if (state.armies.filter(x => x.civ === civId).length >= ARMY_CFG.maxPerCiv) break;
    if (civ.resources.food < ARMY_CFG.musterFood || civ.resources.materials < ARMY_CFG.musterMaterials) break;
    // 若从首都无陆路可达敌境 → 不空耗（抽象引擎继续兜底该场战争）
    const spawn = civ.capital.idx;
    if (!reachable(civId, spawn, enemyId)) break;
    civ.resources.food -= ARMY_CFG.musterFood;
    civ.resources.materials -= ARMY_CFG.musterMaterials;
    const size = Math.min(ARMY_CFG.sizeMax, Math.round(
      ARMY_CFG.sizeBase + civ.military.power * ARMY_CFG.sizePerPower * (0.8 + rng.range(0, 0.4))));
    // 军力不抽调：集团军是既有军力的战场具象（额外抽调会级联触发「示弱→被宣战」）
    const powerCost = 0;
    const army = {
      id: state.armySystem.nextId++,
      civ: civId,
      name: armyName(civ),
      cell: spawn,
      size, sizePeak: size,
      morale: 0.68 + rng.range(0, 0.12),
      exp: 0,
      mission: 'advance',
      enemy: enemyId,
      target: -1,
      path: [],
      cooldown: rng.int(0, ARMY_CFG.attackEvery),
      bornAt: state.gameTime,
      powerCost,
      // 渲染插值（像素坐标；armiesTick 更新，drawArmies 平滑追赶）
      px: (cellX(spawn) + 0.5) * state.grid.cellSize,
      py: (cellY(spawn) + 0.5) * state.grid.cellSize,
      _battleT: 0, _battleFlash: 0,
    };
    state.armies.push(army);
    made++;
  }
  if (made && !quiet) {
    addEvent(`${civ.name} 于都城誓师，${armyName(civ)}开赴前线`, civ.color, 'war');
  } else if (made && quiet && rng.chance(0.25)) {
    // 周期性补充兵员：四分之一的概率播报（保留战报风味，不刷屏）
    addEvent(`${civ.name} 增派 ${made} 军驰援前线`, civ.color, 'war');
  }
  return made;
}

function returnPower(army) {
  const civ = state.civsMap.get(army.civ);
  if (civ && !civ.isDeleted) {
    // 归还与抽调等比（残军少归）——收支平衡，军力不凭空生灭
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

// ─────────────────────────── 寻路 ───────────────────────────
// 可通行：陆地 + （无主 / 本国 / 交战国）；中立国境不得通过
function passableFor(civId) {
  const g = state.grid;
  return (i) => {
    if (g.terrain[i] === T_WATER) return false;
    const o = g.owner[i];
    if (o === 0 || o === civId) return true;
    if (o === civId) return true;
    const r = relOf(civId, o);
    return r && r.war;
  };
}

function reachable(civId, fromCell, enemyId) {
  const g = state.grid;
  const dist = bfs(fromCell, passableFor(civId), ARMY_CFG.pathMaxSteps).dist;
  for (let i = 0; i < g.n; i++) {
    if (g.owner[i] === enemyId && dist[i] >= 0) return true;
  }
  return false;
}

// BFS 返回 { dist, prev } —— 复用分配（每帧一次的量级，直接新建亦可，但保持零分配习惯）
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
  const { dist, prev } = bfs(army.cell, passableFor(army.civ), ARMY_CFG.pathMaxSteps);
  // 目标：敌境中距此军最近的格子（学说调制——围攻贴近敌都，游击挑忠诚洼地）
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
  // 回溯路径（不含起点）
  const path = [];
  for (let cur = best; cur !== -1 && cur !== army.cell; cur = prev[cur]) path.push(cur);
  army.path = path.reverse();
  return true;
}

// ─────────────────────────── 目标 / 任务决策（每 5 回合或失效时） ───────────────────────────
function rethink(army) {
  const civ = state.civsMap.get(army.civ);
  if (!civ || civ.isDeleted) return;
  const wars = warsOf(army.civ);
  if (!wars.length) { army.mission = 'garrison'; army.path = []; return; }
  const doc = doctrineOf(army.civ, relOf(army.civ, army.enemy));
  // 战略防御：驻防己方边境最迫近敌军之格
  if (doc === DOCTRINE_IDX.DEFENSE && rng.chance(0.7)) {
    const home = nearestOwnBorderCell(army);
    if (home >= 0) {
      army.mission = 'defend';
      const { prev } = bfs(army.cell, passableFor(army.civ), ARMY_CFG.pathMaxSteps);
      const path = [];
      for (let cur = home; cur !== -1 && cur !== army.cell; cur = prev[cur]) path.push(cur);
      army.path = path.reverse();
      army.target = home;
      return;
    }
  }
  const ok = computePath(army);
  if (!ok) {
    // 无法抵达敌境（陆路阻断）→ 持续 15 回合后转为按兵不动，交还抽象引擎兜底
    army.standSince = army.standSince ?? state.gameTime;
    if (state.gameTime - army.standSince > 15) army.mission = 'standdown';
    return;
  }
  army.standSince = null;
}

function nearestOwnBorderCell(army) {
  const civ = state.civsMap.get(army.civ);
  if (!civ) return -1;
  const g = state.grid;
  let best = -1, bestD = Infinity;
  for (const i of civ.territory) {
    // 己方边境 = 与任一交战国接壤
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

// ─────────────────────────── 主循环 ───────────────────────────
export function armiesTick() {
  if (!state.armySystem?.enabled || !state.armies.length) return;
  const g = state.grid;
  const t = state.gameTime;

  // ── 征募补充（战争持续则续兵；静默模式防播报刷屏） ──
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

    // 粮秣与士气维持（野战征衣粮秣自备；驻防/待命就地屯田，不耗国库）
    if (army.mission === 'advance' || army.mission === 'defend') {
      civ.resources.food = Math.max(0, civ.resources.food - army.size * ARMY_CFG.upkeepFoodPerSize);
    }
    const starving = civ.resources.food <= 0.5;
    army.morale = U.clamp(army.morale + (starving ? -0.03 : 0.006) + (civ.military.morale - 0.7) * 0.004, 0.1, 1);

    // 溃退判定
    if (army.mission !== 'retreat') {
      if (army.size < army.sizePeak * ARMY_CFG.routSizeRatio || army.morale < ARMY_CFG.routMorale) {
        army.mission = 'retreat';
        army.path = [];
        if (army.size >= 45) addEvent(`${army.name} 兵败如山倒，溃退还乡`, '#e0a052', 'war');
      }
    }

    // 任务决策
    const rethinkDue = (t + army.id) % 5 === 0;
    const pathBroken = !army.path.length && (army.mission === 'advance' || army.mission === 'standdown');
    if (rethinkDue || pathBroken) rethink(army);

    // 按兵不动：仅待命（rethink 每 5 回合重试通路）
    if (army.mission === 'standdown') continue;

    // 溃退：向首都撤；抵达 → 重整
    if (army.mission === 'retreat') {
      if (army.cell === civ.capital.idx) {
        if (warsOf(army.civ).length) {
          army.mission = 'advance'; army.morale = Math.min(0.6, army.morale + 0.25);
          army.sizePeak = army.size;
          computePath(army);
        } else { returnPower(army); army._dead = true; continue; }
      } else {
        stepToward(army, civ.capital.idx);
      }
    } else if (army.mission === 'advance' || army.mission === 'defend') {
      // 行军（闪电 +1 步）
      const doc = doctrineOf(army.civ, relOf(army.civ, army.enemy));
      let steps = ARMY_CFG.marchPerTick + (doc === DOCTRINE_IDX.BLITZ && army.mission === 'advance' ? 1 : 0);
      while (steps-- > 0 && army.path.length) {
        const next = army.path[0];
        // 路径失效（中立化 / 停战 / 夺取）→ 重算
        const no = g.owner[next];
        if (g.terrain[next] === T_WATER || (no !== 0 && no !== army.civ && !relOf(army.civ, no)?.war)) {
          army.path = []; break;
        }
        army.cell = next;
        army.path.shift();
      }

    }

    // ── 野战会战：同格或相邻有敌军 ──
    if (!fought.has(army.id) && army.mission !== 'retreat') {
      const foe = findFoe(army, byCell, fought);
      if (foe) { fieldBattle(army, foe); fought.add(army.id); fought.add(foe.id); }
    }

    // ── 攻格（围攻）：军队贴近/身处敌格，冷却转好且预算未耗尽即结算 ──
    if (attackBudget > 0 && army.mission === 'advance' && army.cooldown-- <= 0) {
      army.cooldown = ARMY_CFG.attackEvery;
      const enemy = state.civsMap.get(army.enemy);
      if (enemy && !enemy.isDeleted) {
        const tgt = pickSiegeTarget(army, enemy);
        if (tgt >= 0) {
          army._battleFlash = t;
          attackBudget--;
          resolveAttack(civ, enemy, tgt, { viaArmy: army });
        }
      }
    }
  }

  // 清理
  if (state.armies.some(a => a._dead)) {
    state.armies = state.armies.filter(a => !a._dead);
  }

  // 停战复员：无战争文明的常备军只留一支驻防
  if (t % 20 === 0) {
    for (const army of [...state.armies]) {
      const civ = state.civsMap.get(army.civ);
      if (!civ || civ.isDeleted) { army._dead = true; continue; }
      const wars = warsOf(army.civ);
      if (!wars.length) {
        const mine = state.armies.filter(a => a.civ === army.civ);
        if (mine.length > 1) { returnPower(army); army._dead = true; }
        else army.mission = 'garrison';
      } else if (!wars.some(w => w.enemy === army.enemy)) {
        // 这场战争结束了，军指别处或复员
        const nw = wars[0];
        army.enemy = nw.enemy;
        army.mission = 'advance';
        computePath(army);
      }
    }
    state.armies = state.armies.filter(a => !a._dead);
  }
}

// ─────────────────────────── 野战会战 ───────────────────────────
function findFoe(army, byCell, fought) {
  const g = state.grid;
  const cx = cellX(army.cell), cy = cellY(army.cell);
  let best = null, bestD = Infinity;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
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
  // 学说野战修正：防御/游击更抗打，闪电首战凶
  const stanceMul = (doc) => doc === DOCTRINE_IDX.DEFENSE ? 1.18
    : doc === DOCTRINE_IDX.GUERRILLA ? 1.1
    : doc === DOCTRINE_IDX.BLITZ ? 1.08 : 1;
  const pow = (army, doc) => army.size * (0.55 + army.morale * 0.55) * (1 + army.exp * 0.005)
    * stanceMul(doc) * rng.range(0.78, 1.22);
  const pA = pow(a, docA), pB = pow(b, docB);
  // 交换杀伤
  b.size = Math.max(0, b.size - pA * ARMY_CFG.fieldDmg * 0.16);
  a.size = Math.max(0, a.size - pB * ARMY_CFG.fieldDmg * 0.14);
  a._battleT = state.gameTime;
  b._battleT = state.gameTime;
  a.exp = Math.min(30, a.exp + 0.5);
  b.exp = Math.min(30, b.exp + 0.5);
  // 会战播报（大规模首战才上报，防刷屏）
  if (a.size + b.size > 150 && state.gameTime - (a._lastReported || -999) > 90) {
    a._lastReported = state.gameTime;
    const site = TERRAIN_NAME(a.cell);
    addEvent(`${a.name} 与 ${b.name} 会战于${site}，血染沙场`, '#e05252', 'war');
  }
  // 伤亡定胜负 → 败方士气崩
  if (a.size > b.size) { a.morale = U.clamp(a.morale + 0.02, 0.1, 1); b.morale = U.clamp(b.morale - 0.05, 0.1, 1); }
  else { b.morale = U.clamp(b.morale + 0.02, 0.1, 1); a.morale = U.clamp(a.morale - 0.05, 0.1, 1); }
  if (rng.chance(0.6)) spawnEffect('battle', a.cell, { color: '#e05252' });
  // 歼灭
  if (a.size <= 6) { a._dead = true; addEvent(`${a.name} 全军覆没`, '#ff5555', 'war'); }
  if (b.size <= 6) { b._dead = true; addEvent(`${b.name} 全军覆没`, '#ff5555', 'war'); }
}

function TERRAIN_NAME(i) {
  // 会战地名：取地形意象（「青野」「危岩」…）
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
  // 若军队本身站在敌格（推进深入），攻脚下
  if (best < 0 && g.owner[army.cell] === enemy.id) best = army.cell;
  return best;
}

// ─────────────────────────── 驻军防御加成（military.js 消费） ───────────────────────────
// 守方文明在 target 或其相邻有集团军 → 防御 ×1.24（防御学说 ×1.38）
export function armyGarrisonBonus(defenderId, target) {
  if (!state.armySystem?.enabled || !state.armies.length) return 1;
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

const _atCell = [];
export function armiesAtCell(cellIdx) {
  _atCell.length = 0;
  for (const a of state.armies) if (a.cell === cellIdx) _atCell.push(a);
  return _atCell;
}

// 该文明是否对 enemy 有现役野战军（militaryTick 抽象兜底判定）
export function civHasActiveFieldArmy(civId, enemyId) {
  if (!state.armySystem?.enabled) return false;
  for (const a of state.armies) {
    if (a.civ === civId && a.enemy === enemyId && a.mission !== 'garrison' && a.mission !== 'standdown' && !a._dead) return true;
  }
  return false;
}

// ─────────────────────────── 溃退寻路（无通行约束版：走自家地或空地） ───────────────────────────
function stepToward(army, destCell) {
  if (army.cell === destCell) return;
  const g = state.grid;
  // BFS 自目的地出发（只走本国领土）：prev[army.cell] 即「向目的地迈一步」
  const { dist, prev } = bfs(destCell, (i) => g.terrain[i] !== T_WATER && g.owner[i] === army.civ, 120);
  if (dist[army.cell] < 0) {
    army.cell = destCell;   // 领土破碎无路 → 千里转进回都
    return;
  }
  const next = prev[army.cell];
  if (next >= 0 && next !== army.cell && g.terrain[next] !== T_WATER) army.cell = next;
}

// ─────────────────────────── 选中 / 军令（天机阁敕令） ───────────────────────────
export function armyById(id) {
  for (const a of state.armies) if (a.id === id) return a;
  return null;
}

// 点选：该格（或其周邻）有军 → 返回之（render/ui 用）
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

// 军令：指定军开赴目标格（若为敌格 → 进攻；己方格 → 驻防）
export function commandArmy(armyId, cellIdx) {
  const army = armyById(armyId);
  if (!army || cellIdx < 0 || cellIdx >= state.grid.n) return false;
  const g = state.grid;
  if (g.terrain[cellIdx] === T_WATER) { addEvent('军令无效：水泽不可驻军', '#888', 'war'); return false; }
  const o = g.owner[cellIdx];
  if (o !== 0 && o !== army.civ && !relOf(army.civ, o)?.war) {
    addEvent('军令无效：不可越境开进（须先宣战）', '#888', 'war');
    return false;
  }
  army.mission = 'advance';
  army.target = cellIdx;
  army.path = [];
  // BFS 到军令目标（不可达 → 直线感提示 + 原地待命）
  const { dist, prev } = bfs(army.cell, passableFor(army.civ), ARMY_CFG.pathMaxSteps * 2);
  if (dist[cellIdx] >= 0) {
    const path = [];
    for (let cur = cellIdx; cur !== -1 && cur !== army.cell; cur = prev[cur]) path.push(cur);
    army.path = path.reverse();
    if (o && o !== army.civ) army.enemy = o;   // 直指敌境 → 转攻该国
    addEvent(`敕令既下：${army.name} 挥师出征`, '#d4a843', 'war');
    return true;
  }
  army.mission = 'garrison';
  addEvent(`${army.name} 无路可抵，就地待命`, '#7a828c', 'war');
  return false;
}

// ─────────────────────────── 渲染数据（drawArmies 每帧消费） ───────────────────────────
// 像素坐标平滑：armiesTick 只改 cell；此处向目标格中心缓动（帧率无关的指数逼近）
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
    sys: { enabled: !!state.armySystem?.enabled, nextId: state.armySystem?.nextId || 1 },
    list: state.armies.map(a => ({
      id: a.id, civ: a.civ, name: a.name, cell: a.cell,
      size: Math.round(a.size), sizePeak: Math.round(a.sizePeak),
      morale: Math.round(a.morale * 100) / 100, exp: Math.round(a.exp * 10) / 10,
      mission: a.mission, enemy: a.enemy, target: a.target,
      cooldown: a.cooldown, bornAt: a.bornAt,
      px: Math.round(a.px), py: Math.round(a.py),
    })),
  };
}

export function deserializeArmies(data) {
  if (!data || !Array.isArray(data.list)) {
    // 旧档（≤v4）无军队字段 → 关闭系统并清空（防止残留上一局的开启状态）
    state.armies = [];
    if (state.armySystem) state.armySystem.enabled = false;
    Bus.emit('armySystemToggled', false);
    return;
  }
  const sys = state.armySystem || (state.armySystem = { enabled: false, nextId: 1 });
  sys.enabled = !!data.sys?.enabled;
  sys.nextId = data.sys?.nextId || 1;
  state.armies = data.list.filter(a => state.civsMap.has(a.civ)).map(a => ({
    ...a,
    path: [],
    _battleT: 0, _battleFlash: 0, _dead: false,
  }));
  Bus.emit('armySystemToggled', sys.enabled);
}
