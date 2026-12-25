// ═══════════════════════════════════════════════════════════
// military.js — 战争执行 / 三阶段占领 / 战争疲劳 / 战果统计
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, rng, addEvent, Bus } from './core.js';
import { TERRAIN, setOwner, cellX, cellY } from './world.js';
import { civStrength, borderCells, killCiv } from './civs.js';
import { relOf, warsOf, relocateCapital, hasTreaty } from './diplomacy.js';
import { doctrineOf, doctrineBattleMods, guerrillaAftermath, warGoalOf, DOCTRINE_IDX } from './warfare.js';
import { spawnEffect } from './render.js';
import { armyGarrisonBonus, civHasActiveFieldArmy, attackerArmyPresent } from './armies.js';
import { militiaDefenseBonus } from './provinces.js';

const A = CONFIG.attackSystem;
const _nb = new Array(4);

// ─────────────────────────── 攻防评估 ───────────────────────────
function attackPower(civ, mods, desperate) {
  const strength = civStrength(civ);
  let p = A.baseAttackPower
    + civ.military.power * A.militaryPowerMultiplier * (mods?.military || 1)
    + strength * A.strengthPowerMultiplier * 0.08
    + civ.tech * A.technologyPowerMultiplier;
  p *= 0.6 + civ.military.morale * 0.6;
  if (desperate) p *= 1 + A.warDesperationBonus;
  return p;
}

function defensePower(civ, mods, cellIdx, isCapitalZone) {
  const strength = civStrength(civ);
  const terr = TERRAIN[state.grid.terrain[cellIdx]];
  let p = 1.0
    + civ.military.power * A.militaryPowerMultiplier * (mods?.military || 1) * (mods?.defense || 1)
    + strength * A.strengthPowerMultiplier * 0.08
    + civ.tech * A.technologyPowerMultiplier;
  p *= 0.7 + civ.economy.stability * 0.6;
  if (isCapitalZone) p *= A.capitalDefenseBonus;
  else if (terr) p *= terr.defense;
  return p;
}

// ─────────────────────────── 主循环 ───────────────────────────
export function militaryTick() {
  let budget = 10; // 全局每回合攻击结算上限（性能与节奏）
  const freq = state.dynamic.militaryResponse * ((state.devRates?.attackFrequency ?? 8) / 8);

  for (const civ of state.civs) {
    if (budget <= 0) break;
    if (civ.isDeleted || civ.overlord) continue;
    if ((civ.id + state.gameTime) % 3 !== 0) continue; // 每文明每3回合决策一次
    const wars = warsOf(civ.id);
    if (!wars.length) continue;
    // 可视军队系统（v5）：有现役野战军迎敌的文明，其进攻由军队层执行；
    // 抽象引擎只兜底无军/无法抵达的战争（跨海、征募中等）
    let warsForAbstract = wars;
    if (state.armySystem?.enabled) {
      warsForAbstract = wars.filter(w => !civHasActiveFieldArmy(civ.id, w.enemy));
      if (!warsForAbstract.length) continue;
    }
    const mods = civ._mods || {};
    // 学说 × 战争目标 → 进攻频率调制（守势/惩戒性战争更少主动进攻）
    let docFreq = 1, goalFreq = 1;
    for (const w of wars) {
      const di = doctrineOf(civ.id, w.rel);
      const goal = warGoalOf(w.rel);
      if (di === DOCTRINE_IDX.DEFENSE) docFreq = Math.min(docFreq, 0.6);
      if (di === DOCTRINE_IDX.GUERRILLA) docFreq = Math.min(docFreq, 0.85);
      if (goal === 'PUNISH' && w.rel.goalBy === civ.id) goalFreq = Math.min(goalFreq, 0.75);
    }
    const nAttacks = Math.min(budget, Math.max(
      0,
      Math.round(
        (A.baseAttackFrequency + (mods.aggression || 1) * A.frequencyAggressionMultiplier) *
        freq * state.mods.eventFrequency * 0.5 * docFreq * goalFreq)) ||
      (docFreq * goalFreq < 0.5 ? 1 : 0));
    for (let k = 0; k < nAttacks && budget > 0; k++) {
      if (executeWarTurn(civ, warsForAbstract)) budget--;
    }
  }
}

// 返回是否实际发生战斗
function executeWarTurn(civ, wars) {
  const mods = civ._mods || {};
  // 挑选目标：优先能实际接战（接壤）的敌人，避免对无接壤者浪费进攻预算
  let best = null, bestTarget = -1;
  for (const w of wars) {
    const enemy = state.civsMap.get(w.enemy);
    if (!enemy || enemy.isDeleted) continue;
    const ratio = civ.military.power / Math.max(1, enemy.military.power);
    const score = ratio + (civ.race === 'calamity' ? 0.3 : 0);
    if (!best || score > best.score) best = { enemy, rel: w.rel, score };
  }
  if (!best) return false;

  // 无接壤时退而求其次：遍历其它交战国找有接壤者
  let target = pickTargetCell(civ, best.enemy);
  if (target < 0) {
    let alt = null, altScore = -Infinity;
    for (const w of wars) {
      const enemy = state.civsMap.get(w.enemy);
      if (!enemy || enemy.isDeleted) continue;
      const t = pickTargetCell(civ, enemy);
      if (t >= 0) {
        const sc = civ.military.power / Math.max(1, enemy.military.power);
        if (sc > altScore) { altScore = sc; alt = { enemy, rel: w.rel }; bestTarget = t; }
      }
    }
    if (!alt) return false;
    best = alt;
    target = bestTarget;
  }
  const { enemy, rel } = best;
  // ── v7 军团前置定律：占格须军团在场 ──
  // 无军团在场的进攻 → 消耗对峙：只磨损不占地（两军对垒、斥候交锋）
  if (state.armySystem?.enabled && !attackerArmyPresent(civ.id, target)) {
    abstractAttrition(civ, enemy);
    return true;   // 消耗了进攻预算，但无土地易手
  }
  return resolveAttack(civ, enemy, target, { rel });
}

// v7 消耗对峙：无军团在场的战争只能互相磨损（军力/士气/疲劳），不占格
function abstractAttrition(civ, enemy) {
  const wear = 0.006 * (state.devRates?.attackFrequency ?? 8) / 8;
  civ.military.power = Math.max(2, civ.military.power * (1 - wear));
  enemy.military.power = Math.max(2, enemy.military.power * (1 - wear * 0.8));
  civ.military.fatigue = Math.min(CONFIG.warFatigue.maxFatigue, civ.military.fatigue + CONFIG.warFatigue.attackIncrement * 0.5);
  enemy.military.fatigue = Math.min(CONFIG.warFatigue.maxFatigue, enemy.military.fatigue + CONFIG.warFatigue.defenseIncrement * 0.5);
  if (rng.chance(0.04)) addEvent(`${civ.name} 与 ${enemy.name} 前线对峙，斥候交锋互有伤亡`, '#8a929c', 'war');
}

// ─────────────────────────── 战斗结算（军队层与抽象引擎共用核心） ───────────────────────────
// v5 提取：armies.js 的集团军与 executeWarTurn 走同一套
// 攻防算式 / 学说修正 / 疲劳 / 占领三阶段 / 战果与播报，行为完全一致。
// opts: { rel, viaArmy?: army, desperate?: bool }
export function resolveAttack(civ, enemy, target, opts = {}) {
  const rel = opts.rel || relOf(civ.id, enemy.id);
  if (!rel || !rel.war) return false;
  // v7 军团前置定律：占格须攻方军团在场（军团层 viaArmy 自带在场；抽象引擎无军团 → 拒绝）
  if (state.armySystem?.enabled && !opts.viaArmy && !attackerArmyPresent(civ.id, target)) return false;
  const mods = civ._mods || {};

  // 我方被夺土地 → 复仇渴望
  const losing = (rel.warScoreB > rel.warScoreA + 3 && rel.a === civ.id) || (rel.warScoreA > rel.warScoreB + 3 && rel.b === civ.id);
  const desperate = opts.desperate ?? (losing && rng.chance(0.4));

  const enemyMods = enemy._mods || {};
  const eCap = enemy.capital.idx;
  const isCapitalZone = target === eCap || manhattan(target, eCap) <= 1;
  const siege = manhattan(target, eCap) <= 2;

  let ap = attackPower(civ, mods, desperate);
  let dp = defensePower(enemy, enemyMods, target, isCapitalZone);
  // ── 集团军加成（v5 可视军队层）──
  const army = opts.viaArmy || null;
  if (army) {
    // 野战军压阵：兵力规模 + 士气 + 沙场经验 → 攻势加成（最高 +45%）
    ap *= 1 + 0.20 * U.clamp(army.size / 100, 0, 1.6) * (0.65 + army.morale * 0.45) + army.exp * 0.006;
    dp *= armyGarrisonBonus(enemy.id, target);   // 守方驻军在场的防御加成
  } else if (state.armySystem?.enabled) {
    dp *= armyGarrisonBonus(enemy.id, target);
  }
  // v7 州民兵守备：州内格守方防御小加成（民兵组织度，最高 +10%）
  dp *= militiaDefenseBonus(enemy.id, target);
  // ── 学说修正（v4）：攻防算式 / 疲劳增速 / 连锁追击 ──
  const dm = doctrineBattleMods(civ.id, enemy.id, rel, siege);
  ap *= dm.apMul;
  dp *= dm.dpMul;   // 守方防御乘数（战略防御 1.35 / 游击 1.12 等）→ 直接放大守方
  if (siege) ap *= A.siegeEffectiveness + 0.6; // 围攻坚城有额外折扣
  let surprise = false, crit = false;
  if (rng.chance(A.surpriseAttackChance)) { surprise = true; dp /= (1 + TERRAIN[state.grid.terrain[target]].defense) * 0.5 + 0.7; }
  if (rng.chance(A.criticalHitChance)) { crit = true; ap *= A.criticalHitMultiplier; }
  // 疲劳惩罚
  const fatA = civ.military.fatigue, fatD = enemy.military.fatigue;
  if (fatA > CONFIG.warFatigue.thresholdHigh) ap *= 1 - (fatA - CONFIG.warFatigue.thresholdHigh) / 200;
  if (fatD > CONFIG.warFatigue.thresholdHigh) dp *= 1 - (fatD - CONFIG.warFatigue.thresholdHigh) / 200;

  const p = ap / (ap + dp);
  const win = rng.next() < p;

  // 战斗特效
  spawnEffect('battle', target, { color: win ? civ.color : enemy.color, crit, siege });

  state.stats.battles++;
  // 疲劳增速：学说调制（消耗战噬敌、闪击己耗）
  civ.military.fatigue = Math.min(CONFIG.warFatigue.maxFatigue, civ.military.fatigue + CONFIG.warFatigue.attackIncrement * dm.attFatMul);
  enemy.military.fatigue = Math.min(CONFIG.warFatigue.maxFatigue, enemy.military.fatigue + CONFIG.warFatigue.defenseIncrement * dm.defFatMul);
  // 消耗战：敌方士气受蚀
  if (dm.attrition) enemy.military.morale = U.clamp(enemy.military.morale - 0.012, 0.15, 1);

  if (win) {
    setOwner(target, civ.id);
    state.grid.occPhase[target] = 1;
    // 围攻学说：夺地消化快（军管期短）
    state.grid.occTimer[target] = dm.siege ? 12 : 22;
    civ.military.power = Math.max(2, civ.military.power * (1 - 0.012));
    enemy.military.power = Math.max(2, enemy.military.power * (1 - 0.03));
    if (rel.a === civ.id) rel.warScoreA++; else rel.warScoreB++;
    civ.stats.battlesWon++; civ.stats.cellsTaken++;
    enemy.stats.cellsLost++;
    // 游击战：占领余波（敌境忠诚/稳定受蚀）
    if (dm.guerrilla) guerrillaAftermath(enemy, target);
    // 围攻学说：攻打京畿附带稳定打击
    if (dm.siege && siege) enemy.economy.stability = U.clamp(enemy.economy.stability - 0.008, 0.02, 1);
    if (target === eCap) {
      // 攻陷首都
      addEvent(`⚑ ${civ.name} 攻陷 ${enemy.name} 的首都！`, '#ff5555', 'war', true);
      if (rel.a === civ.id) rel.warScoreA += 5; else rel.warScoreB += 5;
      relocateCapital(enemy);
      if (enemy.territory.length <= 2) { // 灭国
        addEvent(`${enemy.name} 首都陷落，社稷倾覆`, '#ff5555', 'war', true);
      }
    }
    // 闪电战：高机动连续占领（仅在战果领先时发动，避免战局随机暴走）
    const myLead = (rel.a === civ.id ? rel.warScoreA - rel.warScoreB : rel.warScoreB - rel.warScoreA);
    if (myLead >= 3 && rng.chance(A.blitzkriegEffectiveness * 0.45 * dm.blitzMul * raceMobility(civ))) {
      const t2 = pickTargetCell(civ, enemy);
      if (t2 >= 0) {
        setOwner(t2, civ.id);
        state.grid.occPhase[t2] = 1; state.grid.occTimer[t2] = dm.siege ? 12 : 22;
        spawnEffect('battle', t2, { color: civ.color, crit: false, siege: false });
      }
    }
    // 野战军推进：胜则向前压入新夺之地
    if (army) {
      army.cell = target;
      army.path = [];
      army.morale = U.clamp(army.morale + 0.02, 0.2, 1);
    }
  } else {
    civ.military.power = Math.max(2, civ.military.power * (1 - 0.028 * A.destructionMultiplier));
    enemy.military.power = Math.max(2, enemy.military.power * (1 - 0.008));
    if (rel.a === enemy.id) rel.warScoreA++; else rel.warScoreB++;
    enemy.stats.battlesWon++; civ.stats.battlesLost++;
    // 野战军攻挫：士气与兵员受损
    if (army) {
      army.morale = U.clamp(army.morale - 0.06, 0.15, 1);
      army.size = Math.max(8, army.size * (1 - 0.05));
    }
  }

  // 极端疲劳 → 前线哗变风险
  if (civ.military.fatigue >= CONFIG.warFatigue.thresholdCritical && rng.chance(0.04)) {
    addEvent(`${civ.name} 前线部队因过度疲劳哗变`, '#e0a052', 'war');
    civ.economy.stability = U.clamp(civ.economy.stability - 0.1, 0.02, 1);
    civ.military.fatigue -= 20;
  }
  return true;
}

function raceMobility(civ) { return (CONFIG.raceTraits[civ.race] || {}).mobility || 1; }
function manhattan(a, b) { return Math.abs(cellX(a) - cellX(b)) + Math.abs(cellY(a) - cellY(b)); }

// 挑选攻击格：与己方接壤的敌格，优先防务薄弱/价值高（学说调制目标偏好）
function pickTargetCell(civ, enemy) {
  const g = state.grid;
  const myBorder = borderCells(civ);
  if (!myBorder.length) return -1;
  const doc = doctrineOf(civ.id, relOf(civ.id, enemy.id));
  const candidates = [];
  for (const i of myBorder) {
    const cx = cellX(i), cy = cellY(i);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      const ni = ny * g.cols + nx;
      if (g.owner[ni] === enemy.id) {
        let value = g.fertility[ni] * 0.5 + (ni === enemy.capital.idx ? 3 : 0) + rng.range(0, 0.8);
        // 围攻学说：京畿要地优先（逼近敌都）
        if (doc === 2) {
          const dc = Math.abs(cellX(ni) - enemy.capital.x) + Math.abs(cellY(ni) - enemy.capital.y);
          if (dc <= 3) value += 2.2; else value += Math.max(0, 1.2 - dc * 0.18);
        }
        // 游击战：优先敌境不稳之地（动摇省份，蚕食而入）
        if (doc === 4 && g.loyalty[ni] < 0.35) value += 1.6;
        candidates.push({ i: ni, value });
      }
    }
  }
  if (!candidates.length) return -1;
  candidates.sort((a, b) => b.value - a.value);
  return rng.chance(0.6) ? candidates[0].i : candidates[Math.min(candidates.length - 1, rng.int(0, 2))].i;
}

// ─────────────────────────── 占领三阶段 ───────────────────────────
// phase 1 军管（产出50%）→ phase 2 过渡（75%）→ 0 归化
export function occupationTick() {
  const g = state.grid;
  if (state.gameTime % 5 === 0) {
    // 每文明统计占领惩罚
    for (const civ of state.civs) {
      let p1 = 0, p2 = 0;
      for (const i of civ.territory) {
        if (g.occPhase[i] === 1) p1++; else if (g.occPhase[i] === 2) p2++;
      }
      civ._occPenalty = 1 - (p1 * 0.5 + p2 * 0.25) / Math.max(1, civ.territory.length);
    }
  }
  if (state.gameTime % 3 !== 0) return;
  for (let i = 0; i < g.n; i++) {
    const ph = g.occPhase[i];
    if (ph === 0) continue;
    if (g.occTimer[i] > 0) {
      g.occTimer[i] -= 3;
      if (g.occTimer[i] <= 0) {
        if (ph === 1) { g.occPhase[i] = 2; g.occTimer[i] = 26; }
        else if (ph === 2) { g.occPhase[i] = 0; g.occTimer[i] = 0; }
      }
    }
  }
}

// ─────────────────────────── 灭国与吞并 ───────────────────────────
export function checkAnnexations() {
  // 领土过小 → 被战争对手吞并或自然消亡
  for (const civ of [...state.civs]) {
    if (civ.isDeleted) continue;
    if (civ.territory.length === 0) {
      killCiv(civ, '失去全部疆域');
      continue;
    }
    if (civ.territory.length === 1 && rng.chance(0.008)) {
      // 单格小国被文化吸收：找到最大邻国
      const g = state.grid, i = civ.territory[0];
      const cx = cellX(i), cy = cellY(i);
      const counts = new Map();
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
        const o = g.owner[ny * g.cols + nx];
        if (o && o !== civ.id) counts.set(o, (counts.get(o) || 0) + 1);
      }
      let bestId = 0, bestC = 0;
      for (const [id, c] of counts) if (c > bestC) { bestC = c; bestId = id; }
      if (bestId) {
        setOwner(i, bestId);
        addEvent(`${civ.name} 被 ${state.civsMap.get(bestId).name} 吞并`, '#ff9800', 'war', true);
      }
    }
  }
}
