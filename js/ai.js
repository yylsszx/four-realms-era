// ═══════════════════════════════════════════════════════════
// ai.js — 文明决策：扩张 / 战和 / 条约 / 殖民 / 政策 / 改革
// 每 4 回合思考一次（错峰调度）
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, rng, addEvent } from './core.js';
import { TERRAIN, RES, setOwner, cellX, cellY, nearestCivDist } from './world.js';
import { civStrength, borderCells, ensureCache, foundColony, applyReform, collectMods, raceTraits, spawnRandomCiv } from './civs.js';
import { relOf, adjustRel, declareWar, makePeace, proposeTreaty, hasTreaty, warsOf } from './diplomacy.js';
import { spawnEffect } from './render.js';

const THINK = 4;

export function aiTick() {
  const devExpansion = (state.devRates?.expansion ?? 5) / 5;
  for (const civ of state.civs) {
    if (civ.isDeleted) continue;
    if ((civ.id + state.gameTime) % THINK !== 0) continue;
    const mods = civ._mods || collectMods(civ);
    ensureCache(civ);

    thinkExpansion(civ, mods, devExpansion);
    if ((civ.id + state.gameTime) % (THINK * 5) === 0) thinkWarPeace(civ, mods);
    if ((civ.id + state.gameTime) % (THINK * 12) === 0) thinkTreaties(civ, mods);
    if ((civ.id + state.gameTime) % (THINK * 3) === 0) thinkColony(civ, mods);
    if ((civ.id + state.gameTime) % (THINK * 10) === 0) thinkPolicies(civ, mods);
    if ((civ.id + state.gameTime) % (THINK * 20) === 0) thinkReform(civ);
    if ((civ.id + state.gameTime) % (THINK * 25) === 0) thinkRacePolicy(civ, mods);
  }
  // 新文明自然萌发
  if (state.civs.length < state.dynamic.civLimit && rng.chance(0.0035 * state.dynamic.spawnRate)) {
    spawnRandomCiv();
  }
}

// ─────────────────────────── 扩张 ───────────────────────────
function thinkExpansion(civ, mods, devExpansion) {
  const g = state.grid;
  const terr = civ.territory.length;
  const adminCap = 18 + civ.tech * 0.35 + civ.reforms * 9 + civ.stage * 8;
  const density = civ.population / Math.max(1, terr);
  const desire = 0.18 * state.dynamic.expansion * state.dynamic.expansionFrequency * devExpansion *
    (mods.aggression * 0.5 + Math.min(1, density * 0.35)) *
    (terr > adminCap * 1.4 ? 0.35 : 1) *
    (civ.economy.stability < 0.3 ? 0.3 : 1);
  if (!rng.chance(Math.min(0.95, desire))) return;

  const border = borderCells(civ);
  if (!border.length) return;
  // 采样找最优目标格
  let best = -1, bestScore = -1;
  const samples = Math.min(border.length, 10);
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
  if (best < 0) return;
  const cost = 2.2 * TERRAIN[g.terrain[best]].cost * state.dynamic.expansionSpeed;
  if (civ.resources.materials < cost) return;
  civ.resources.materials -= cost;
  setOwner(best, civ.id);
  civ.stats.cellsTaken++;
}

// ─────────────────────────── 战和决策 ───────────────────────────
function thinkWarPeace(civ, mods) {
  const wars = warsOf(civ.id);
  const myS = civStrength(civ);

  // 求和判断
  for (const w of wars) {
    const enemy = state.civsMap.get(w.enemy);
    if (!enemy || enemy.isDeleted) continue;
    const fatigued = civ.military.fatigue > CONFIG.warFatigue.thresholdHigh;
    const losing = (w.rel.a === civ.id ? w.rel.warScoreB - w.rel.warScoreA : w.rel.warScoreA - w.rel.warScoreB) > 6;
    const enemyS = civStrength(enemy);
    if ((fatigued || losing || civ.economy.stability < 0.25) && rng.chance(0.3)) {
      const winning = !losing;
      makePeace(civ.id, w.enemy, winning ? 'reparation' : null);
      return;
    }
  }

  // 宣战判断
  if (wars.length >= 2) return; // 两线作战谨慎
  if (civ.overlord) return;
  if (civ.military.fatigue > 45) return;
  const aggression = (mods.aggression || 1) * (state.dynamic.militaryResponse);
  if (!rng.chance(0.22 * Math.min(2, aggression))) return;

  let target = null, bestScore = 0;
  for (const o of state.civs) {
    if (o.id === civ.id || o.isDeleted) continue;
    const r = relOf(civ.id, o.id);
    if (!r.contact || r.war) continue;
    if (hasTreaty(civ.id, o.id, 'alliance') || hasTreaty(civ.id, o.id, 'non_aggression')) continue;
    if (o.overlord && o.overlord !== civ.id) {
      const overlord = state.civsMap.get(o.overlord);
      if (overlord && hasTreaty(civ.id, o.overlord, 'alliance')) continue;
    }
    const ratio = civ.military.power / Math.max(1, o.military.power);
    if (ratio < 1.12) continue;
    let score = (60 - r.score) * 0.02 + (ratio - 1.12) * 0.8 + aggression * 0.25;
    if (civ.racePolicy[o.race] === 'exterminate') score += 0.5;
    if (o.overlord) score -= 0.3;
    if (civ.race === 'calamity') score += 0.2;
    if (civ.race === 'end') score -= 0.5;
    if (score > bestScore) { bestScore = score; target = o; }
  }
  if (target && bestScore > 0.85) {
    const reasons = ['疆土之争', '宿怨爆发', '资源争夺', '霸权争夺', '种族仇恨'];
    declareWar(civ.id, target.id, rng.pick(reasons));
  }
}

// ─────────────────────────── 条约决策 ───────────────────────────
function thinkTreaties(civ, mods) {
  if (state.gameTime - civ.ai.lastTreatyTry < 50) return;
  civ.ai.lastTreatyTry = state.gameTime;
  const myS = civStrength(civ);
  for (const o of state.civs) {
    if (o.id === civ.id || o.isDeleted) continue;
    const r = relOf(civ.id, o.id);
    if (r.war) continue;
    const oS = civStrength(o);
    const fear = oS / Math.max(1, myS);
    if (r.score > 55 && rng.chance(0.3) && !hasTreaty(civ.id, o.id, 'alliance')) { proposeTreaty(civ.id, o.id, 'alliance'); return; }
    if (r.score > 32 && rng.chance(0.3)) {
      const type = rng.pick(['tech_share', 'cultural_exchange', 'economic_union']);
      if (!hasTreaty(civ.id, o.id, type)) { proposeTreaty(civ.id, o.id, type); return; }
    }
    if (fear > 1.8 && r.score > -20 && rng.chance(0.25) && !hasTreaty(civ.id, o.id, 'non_aggression')) {
      proposeTreaty(civ.id, o.id, 'non_aggression'); return;
    }
    if (myS > oS * 3 && r.score > 10 && rng.chance(0.12) && !o.overlord) {
      proposeTreaty(civ.id, o.id, 'vassal'); return;
    }
  }
}

// ─────────────────────────── 殖民 ───────────────────────────
function thinkColony(civ, mods) {
  const CC = CONFIG.colonyConfig;
  if (civ.colonyCooldown > 0 || civ.colonies.length >= CONFIG.maxColoniesPerCiv) return;
  if (civ.territory.length < CC.minTerritory) return;
  if (civStrength(civ) < CC.minStrength) return;
  const chance = raceTraits(civ.race).colonyChance * 4 * (mods.adaptability || 1) * state.dynamic.expansion;
  if (rng.chance(Math.min(0.5, chance))) foundColony(civ);
}

// ─────────────────────────── 政策 ───────────────────────────
function thinkPolicies(civ, mods) {
  if (state.gameTime - civ.ai.lastPolicyShift < 40) return;
  const P = civ.policies;
  const atWar = warsOf(civ.id).length > 0;
  const famine = civ.resources.food < civ.population * 0.5;
  let changed = false;
  const want = {
    military: atWar ? 0.6 : 0.3,
    research: (civ.economy.stability > 0.55 && !famine) ? 0.45 : 0.2,
    tax: famine ? 0.15 : (atWar ? 0.45 : (civ.economy.stability < 0.4 ? 0.15 : 0.3)),
  };
  for (const k of ['military', 'research', 'tax']) {
    if (Math.abs(P[k] - want[k]) > 0.12) {
      P[k] += Math.sign(want[k] - P[k]) * 0.06;
      changed = true;
    }
  }
  if (changed) civ.ai.lastPolicyShift = state.gameTime;
  P.military = U.clamp(P.military, 0.1, 0.8);
  P.research = U.clamp(P.research, 0.1, 0.7);
  P.tax = U.clamp(P.tax, 0.08, 0.55);
}

// ─────────────────────────── 改革 ───────────────────────────
function thinkReform(civ) {
  if (state.gameTime - civ.ai.lastReformTry < 80) return;
  civ.ai.lastReformTry = state.gameTime;
  if (civ.cohesion > 0.62 && civ.resources.materials > 240 && civ.resources.energy > 140 && civ.economy.stability > 0.55) {
    applyReform(civ);
  }
}

// ─────────────────────────── 种族政策 ───────────────────────────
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
