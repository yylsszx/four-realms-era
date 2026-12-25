// ═══════════════════════════════════════════════════════════
// civs.js — 文明实体 / 经济 / 政府 / 伟人 / 殖民地
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, Rng, rng, addEvent, chronicle, Bus } from './core.js';
import { TERRAIN, RES, idx, cellX, cellY, cellCenter, setOwner, nearestCivDist, worldStats, Bus_setDirty } from './world.js';
import { allDefensive } from './warfare.js';
import { wonderModsFor, isGlobalWonderActive } from './wonders.js';
import { NAME_POOLS, IDEO_SUFFIX } from './name_data.js';
import { nnCivName } from './name_neural.js';

// ─────────────────────────── 命名 ───────────────────────────
const FIG_SURNAME = ['墨', '白', '玄', '洛', '凌', '萧', '叶', '云', '顾', '沈', '韩', '温', '苏', '殷', '闻', '商', '池', '晏', '苍', '商', '黎', '岑'];
const FIG_GIVEN = ['渊', '衡', '珩', '澈', '简', '昭', '野', '汀', '曜', '岚', '珣', '洵', '照', '迟', '觉', '鸣', '朔', '弦', '知', '和', '予', '章', '徽', '无咎', '青临', '子夜', '南烛', '观澜', '望舒'];

// 国名：神经引擎优先（NameNeural 异步加载完成后启用；旧词池直取作兜底）
export function genCivName(race, ideology) {
  const ideo = ideology || rng.pick(CONFIG.ideologies);
  if (state.nnNaming !== false) {
    const nn = nnCivName(race, ideo);
    if (nn) return nn;
  }
  const pool = NAME_POOLS[race] || NAME_POOLS.human;
  const base = rng.chance(0.35) ? rng.pick(pool) + rng.pick(pool) : rng.pick(pool);
  const suffix = rng.pick(IDEO_SUFFIX[ideo] || ['国']);
  return base + suffix;
}
export function genFigureName() { return rng.pick(FIG_SURNAME) + rng.pick(FIG_GIVEN); }

// 殖民地命名
export function genColonyName(parentName) {
  const head = parentName.length > 3 ? parentName.slice(0, 2) : parentName.slice(0, 1);
  return head + rng.pick(['疆', '屿', '原', '城', '港', '拓', '境', '洲']);
}

// ─────────────────────────── 属性数值（含玩家模组） ───────────────────────────
export function raceTraits(race) {
  const base = CONFIG.raceTraits[race];
  const mod = state.raceMods && state.raceMods[race];
  if (!mod) return base;
  return { ...base, ...mod };
}

// ─────────────────────────── 创建文明 ───────────────────────────
export function createCiv(opts) {
  const { x, y, race, name } = opts;
  if (state.civs.length >= Math.max(0, state.dynamic.civLimit)) return null;

  const r = race || rng.pick(CONFIG.races);
  const id = state.nextCivId++;
  const cellIdx = (typeof x === 'number' && typeof y === 'number') ? idx(x, y) : opts.cellIdx;
  if (cellIdx === undefined || cellIdx < 0) return null;
  const ideology = opts.ideology || rng.pick(CONFIG.ideologies);

  // 个性化配色：同族同色带、色相/亮度错开（同屏多文明可辨识）
  const colorSeq = state.raceColorSeq[r] = (state.raceColorSeq[r] || 0) + 1;

  const civ = {
    id, race: r,
    name: name || genCivName(r, ideology),
    ideology,
    born: state.gameTime,
    isDeleted: false, deathReason: null,
    color: opts.color || U.civColor(r, colorSeq),
    capital: { idx: cellIdx, x: cellX(cellIdx), y: cellY(cellIdx) },
    territory: [], territorySet: new Set(),
    borderDirty: true, centroidDirty: true, cacheDirty: true,
    _border: [], _centroid: { x: 0, y: 0 }, _fertSum: 0, _resCount: null, _avgLoyalty: 0.55, _popDensity: 1,

    population: 10, popCap: 30,
    tech: 6 + rng.range(0, 6), stage: 0,
    resources: { food: 60, materials: 60, energy: 40, techRes: 20 },
    prodCache: { food: 0, materials: 0, energy: 0, techRes: 0 },

    economy: { stability: 0.6, happiness: 0.55, gdpRate: 1 },
    military: { power: 22, morale: 0.7, fatigue: 0 },
    culture: 0.45, cohesion: 0.6, wisdom: 10,

    leader: makeLeader(),
    policies: { tax: 0.3, research: 0.35, military: 0.35 },
    racePolicy: { human: 'coexist', calamity: 'coexist', nether: 'coexist', end: 'coexist' },
    forcedAssimilation: false,
    reforms: 0, goldenAge: 0, darkAge: 0,
    colonies: [], colonyCooldown: CONFIG.colonyConfig.cooldown,
    ceHistory: [], ceAvg: 0,
    overlord: null,          // 宗主国 id（附庸条约）
    buffs: [],               // {kind, value, expires}
    // 分层决策系统运行时状态（ai.js）
    ai: { strat: -1, stratSince: 0, lastObs: -1, lastAct: -1, base: null, warLast: null, warBase: null, polLast: null, polBase: null, lastTreatyTry: 0, lastPolicyShift: 0, lastReformTry: 0 },
    stats: { wars: 0, battlesWon: 0, battlesLost: 0, cellsTaken: 0, cellsLost: 0 },
  };

  state.civs.push(civ);
  state.civsMap.set(id, civ);
  setOwner(cellIdx, id);
  state.stats.born++;
  Bus.emit('civBorn', civ);
  return civ;
}

function makeLeader() {
  return { name: genFigureName(), age: rng.int(22, 50), quality: rng.range(0.4, 0.85), since: state.gameTime, term: 0 };
}

export function spawnRandomCiv() {
  const tries = 30;
  for (let t = 0; t < tries; t++) {
    const cx = rng.int(2, state.grid.cols - 3), cy = rng.int(2, state.grid.rows - 3);
    const i = idx(cx, cy);
    if (state.grid.terrain[i] === 4 || state.grid.owner[i] !== 0) continue;
    if (nearestCivDist(i) < 6) continue;
    const civ = createCiv({ cellIdx: i });
    if (civ) {
      addEvent(`${civ.name} 在四界之地建立邦国`, CONFIG.raceColors[civ.race], 'civ', true);
      chronicle(`「${civ.name}」立国（${CONFIG.raceNames[civ.race]}）`, CONFIG.raceColors[civ.race], 'civ');
      return civ;
    }
  }
  return null;
}

// ─────────────────────────── 消亡 ───────────────────────────
export function killCiv(civ, reason = '消亡') {
  if (!civ || civ.isDeleted) return;
  civ.isDeleted = true;
  civ.deathReason = reason;
  const g = state.grid;
  for (const i of civ.territory) { g.owner[i] = 0; g.loyalty[i] = 0; g.occPhase[i] = 0; g.occTimer[i] = 0; g.penetration[i] = 0; g.penTarget[i] = 0; Bus_setDirty(i); }
  civ.territory = []; civ.territorySet.clear();
  state.stats.dead++;
  addEvent(`${civ.name} ${reason}，湮灭于历史长河`, '#888888', 'civ', true);
  chronicle(`「${civ.name}」${reason}`, '#888888', 'civ');
  Bus.emit('civDied', civ);
  state.selectedCivId = state.selectedCivId === civ.id ? null : state.selectedCivId;
  // 由 main 的清理阶段真正移除
}

export function purgeDeleted() {
  for (let k = state.civs.length - 1; k >= 0; k--) {
    const c = state.civs[k];
    if (c.isDeleted) {
      state.civs.splice(k, 1);
      state.civsMap.delete(c.id);
      // 清理关系
      for (const [key, rel] of state.relations) {
        if (rel.a === c.id || rel.b === c.id) state.relations.delete(key);
      }
      state.treaties = state.treaties.filter(t => t.a !== c.id && t.b !== c.id);
      // 伟人随国灭
      state.figures = state.figures.filter(f => f.civId !== c.id);
      // 模因宿主清理
      for (let m = state.memes.length - 1; m >= 0; m--) {
        const meme = state.memes[m];
        meme.hosts.delete(c.id);
        if (meme.hosts.size === 0) state.memes.splice(m, 1);
      }
      // 殖民地清理在 civ 对象内，随之消失
    }
  }
}

// ─────────────────────────── 属性修正（集中计算） ───────────────────────────
export function collectMods(civ) {
  const t = raceTraits(civ.race);
  const ideo = CONFIG.ideologyEffects[civ.ideology];
  const m = {
    stability: t.stability * ideo.stability,
    growth: t.growthRate * ideo.growthRate,
    military: t.military * ideo.military,
    diplomacy: t.diplomacy * ideo.diplomacy,
    trade: t.tradeBonus * ideo.trade,
    techRate: 1, economy: 1, culture: 1, assimilation: t.assimilationPower,
    aggression: t.aggression, defense: t.defenseBase, recovery: t.defenseRecovery,
    colonyChance: t.colonyChance, adaptability: t.adaptability,
    morale: 1,
  };
  // 技术浪潮
  if (state.wave.active) m.economy *= (1 + (CONFIG.techWaveConfig.waveBonuses[state.wave.index] - 1) * 0.5);
  // 伟人
  for (const f of state.figures) {
    if (f.civId !== civ.id) continue;
    if (f.effects.techRate) m.techRate += f.effects.techRate;
    if (f.effects.military) m.military += f.effects.military;
    if (f.effects.morale) m.morale += f.effects.morale;
    if (f.effects.stability) m.stability += f.effects.stability;
    if (f.effects.diplomacy) m.diplomacy += f.effects.diplomacy;
    if (f.effects.economy) m.economy += f.effects.economy;
    if (f.effects.trade) m.trade += f.effects.trade;
    if (f.effects.culture) m.culture += f.effects.culture;
  }
  // 模因
  for (const meme of state.memes) {
    if (!meme.hosts.has(civ.id)) continue;
    const k = meme.kind;
    if (k === 'ark') { m.stability += 0.12; m.culture += 0.18; }
    else if (k === 'predator') { m.aggression += 0.25; m.military += 0.15; m.diplomacy -= 0.15; }
    else if (k === 'transcend') { m.techRate += 0.25; m.growth -= 0.08; }
    else if (k === 'hybrid') { m.techRate += 0.18; m.stability += 0.06; m.culture += 0.08; }
  }
  // 临时增益
  for (const b of civ.buffs) {
    if (b.kind === 'economy') m.economy += b.value;
    else if (b.kind === 'stability') m.stability += b.value;
    else if (b.kind === 'military') m.military += b.value;
    else if (b.kind === 'tech') m.techRate += b.value;
    else if (b.kind === 'expand') m.growth += b.value;
  }
  // 黑暗时代（v4）：长夜之下百业调敝
  if ((civ.darkAge || 0) > 60) {
    m.economy *= 0.85; m.growth *= 0.88; m.culture *= 0.9;
  }
  // 黄金时代加成
  if (civ.goldenAge > 60) { m.economy += 0.12; m.culture += 0.1; }
  // 创造工坊特性（v5）：文明 mod 的永久乘/加成
  if (civ.workshopMods) {
    const w = civ.workshopMods;
    if (w.military) m.military += w.military;
    if (w.economy) m.economy += w.economy;
    if (w.techRate) m.techRate += w.techRate;
    if (w.growth) m.growth += w.growth;
    if (w.stability) m.stability += w.stability;
    if (w.diplomacy) m.diplomacy += w.diplomacy;
    if (w.culture) m.culture += w.culture;
  }
  // 伟业奇观（v4）：已建成的伟业给予永久加成
  wonderModsFor(civ, m);
  // 战争疲劳惩罚
  const fatigue = civ.military.fatigue;
  if (fatigue > CONFIG.warFatigue.thresholdHigh) { m.military *= (1 - (fatigue - CONFIG.warFatigue.thresholdHigh) / 160); }
  // 领袖
  m.stability *= (0.8 + civ.leader.quality * 0.4);
  // 附庸关系
  if (civ.overlord) m.military *= 0.85;
  return m;
}

// ─────────────────────────── 领土缓存 ───────────────────────────
export function ensureCache(civ) {
  if (!civ.cacheDirty) return;
  const g = state.grid;
  let fert = 0, food = 0, mat = 0, energy = 0, tech = 0;
  for (const i of civ.territory) {
    fert += g.fertility[i];
    const r = g.resource[i];
    if (r === RES.FOOD) food++; else if (r === RES.MATERIALS) mat++; else if (r === RES.ENERGY) energy++; else if (r === RES.TECH) tech++;
  }
  civ._fertSum = fert; civ._resCount = { food, mat, energy, tech };
  civ.cacheDirty = false;
}

export function borderCells(civ) {
  if (civ.borderDirty || civ._borderStale !== undefined && state.gameTime - civ._borderStale > 45) civ.borderDirty = true;
  if (civ.borderDirty) {
    const g = state.grid, out = [];
    for (const i of civ.territory) {
      const cx = cellX(i), cy = cellY(i);
      if ((cx > 0 && g.owner[i - 1] !== civ.id) || (cx < g.cols - 1 && g.owner[i + 1] !== civ.id) ||
          (cy > 0 && g.owner[i - g.cols] !== civ.id) || (cy < g.rows - 1 && g.owner[i + g.cols] !== civ.id)) out.push(i);
    }
    civ._border = out;
    civ.borderDirty = false;
    civ._borderStale = state.gameTime;
  }
  return civ._border;
}

export function centroid(civ) {
  if (civ.centroidDirty || !civ._centroidAt || state.gameTime - civ._centroidAt > 60) {
    let sx = 0, sy = 0;
    for (const i of civ.territory) { sx += cellX(i); sy += cellY(i); }
    const n = Math.max(1, civ.territory.length);
    civ._centroid = { x: sx / n, y: sy / n };
    civ.centroidDirty = false;
    civ._centroidAt = state.gameTime;
  }
  return civ._centroid;
}

// ─────────────────────────── 综合国力 ───────────────────────────
export function civStrength(civ) {
  ensureCache(civ);
  return civ.military.power * 1.6 + civ.population * 0.35 + civ.tech * 1.2 + civ.territory.length * 1.5 +
    (civ.resources.food + civ.resources.materials + civ.resources.energy) * 0.02 + civ.culture * 30;
}

export function warPowerFactors(civ, mods) {
  const wf = state.dynamic.warFactors;
  return {
    economy: Math.min(1, civ.resources.food / 200 + civ.resources.materials / 300 + civ.resources.energy / 300),
    military: Math.min(1, civ.military.power / 150 * mods.military),
    stability: civ.economy.stability,
    culture: civ.culture,
    cohesion: civ.cohesion,
    technology: Math.min(1, civ.tech / 500),
    _sum: wf.economy + wf.military + wf.stability + wf.culture + wf.cohesion + wf.technology,
  };
}

// ─────────────────────────── 经济主循环 ───────────────────────────
const CYCLE_G = { prosperity: 1.2, recession: 0.7, depression: 0.4, recovery: 0.95 };

export function civsEconomyTick() {
  const cycleG = CYCLE_G[state.cycle.phase] || 1;
  const carrying = computeCarryingCapacity();

  for (const civ of state.civs) {
    if (civ.isDeleted) continue;
    const mods = collectMods(civ);
    ensureCache(civ);
    civ._mods = mods; // 供本回合其他系统复用

    const terr = civ.territory.length;
    if (terr === 0) { killCiv(civ, '失尽疆土'); continue; }

    // ── 僵尸文明衰亡（v6）：微弱文明长期挂账 → 湮灭于历史长河 ──
    // 判定：人口≤5 且 疆域≤6 且 军力≤300，持续 200 回合 → 安乐死（不触发战争播报）
    if (civ.population <= 5 && terr <= 6 && civ.military.power <= 300) {
      civ._zombieSince = (civ._zombieSince ?? 0) + 1;
      if (civ._zombieSince >= 200) { killCiv(civ, '湮灭于历史长河'); continue; }
    } else civ._zombieSince = 0;
    const rc = civ._resCount;

    // ── 生产 ──
    const occP = civ._occPenalty === undefined ? 1 : civ._occPenalty; // 军管/过渡领土产出折损
    const eco = mods.economy * cycleG * state.dynamic.economyGrowth * occP;
    const waveBoost = state.wave.active ? Math.pow(CONFIG.techWaveConfig.waveBonuses[state.wave.index], 0.45) : 1;
    const stageEff = 0.75 + civ.stage * 0.09;
    const pFood = (civ._fertSum * 0.052 + rc.food * 0.16) * eco * waveBoost;
    const pMat = (terr * 0.016 + rc.mat * 0.11) * eco * waveBoost * (1 + civ.stage * 0.1);
    const pEnergy = (rc.energy * 0.1 + civ.tech * 0.004) * eco * waveBoost * (1 + civ.stage * 0.12);
    const pTechRes = (0.05 + rc.tech * 0.05) * (0.55 + civ.policies.research) * mods.techRate * stageEff * state.dynamic.wisdomGrowth;
    civ.prodCache = { food: pFood, materials: pMat, energy: pEnergy, techRes: pTechRes };

    civ.resources.food += pFood - civ.population * 0.0032 * (1 + civ.policies.military * 0.25);
    civ.resources.materials += pMat;
    civ.resources.energy += pEnergy - civ.military.power * 0.0045 * (0.5 + civ.policies.military);
    civ.resources.techRes += pTechRes;
    if (!isFinite(civ.resources.food)) civ.resources.food = 0;
    if (!isFinite(civ.resources.materials)) civ.resources.materials = 0;
    if (!isFinite(civ.resources.energy)) civ.resources.energy = 0;
    if (!isFinite(civ.resources.techRes)) civ.resources.techRes = 0;

    // 殖民地资源回流
    for (const col of civ.colonies) {
      if (col.health > 0.4) {
        civ.resources.food += 0.05 * col.health;
        civ.resources.materials += 0.04 * col.health;
      }
    }

    // 首都安全：若首都失守则迁都
    if (state.grid.owner[civ.capital.idx] !== civ.id) {
      relocateCapitalInternal(civ);
    }

    // 仓储上限
    const cap = 300 + civ.tech * 2.2 + civ.reforms * 40;
    for (const k of ['food', 'materials', 'energy', 'techRes']) {
      if (civ.resources[k] > cap) civ.resources[k] = cap + (civ.resources[k] - cap) * 0.5;
      if (civ.resources[k] < 0) civ.resources[k] = 0;
    }

    // ── 科技 ──
    civ.tech += civ.resources.techRes * 0.0085 * stageEff * (1 + civ.policies.research * 0.5);
    if (!isFinite(civ.tech)) civ.tech = 0;
    updateStage(civ);

    // ── 人口 ──
    const foodRatio = civ.population === 0 ? 1 : Math.min(2, civ.resources.food / Math.max(1, civ.population * 0.06));
    civ.popCap = Math.min(carrying, 12 + civ._fertSum * 9 * (1 + civ.tech * 0.004) * (1 + civ.reforms * 0.1));
    let growth = 0;
    if (foodRatio < 0.5) { // 饥荒
      growth = -civ.population * 0.012;
      civ.economy.happiness = U.clamp(civ.economy.happiness - 0.02, 0.05, 1);
      if (rng.chance(0.012 * state.mods.eventFrequency)) addEvent(`${civ.name} 粮食歉收，饥荒蔓延`, '#e0a052', 'disaster');
    } else {
      const room = (civ.popCap - civ.population) / Math.max(8, civ.popCap);
      growth = civ.population * 0.006 * Math.min(1.5, foodRatio) * mods.growth * Math.max(0, Math.min(1, room)) * state.dynamic.strengthGrowth;
      growth += (state.grid.claimable > 0 && terr < civ.popCap * 0.5 ? 0.02 : 0) * mods.growth * 0.5;
    }
    civ.population = Math.max(0.5, civ.population + growth);

    // ── 民心 / 稳定 / 凝聚 ──
    const taxP = civ.policies.tax;
    civ.economy.happiness = U.clamp(
      civ.economy.happiness + 0.01 * (0.45 + (foodRatio > 1 ? 0.25 : -0.2) - taxP * 0.5 + civ.culture * 0.2 - state.globalPressure / CONFIG.globalPressure.maxPressure * 0.35 - civ.military.fatigue / 400),
      0.05, 0.98);

    const adminCap = 18 + civ.tech * 0.35 + civ.reforms * 9 + civ.stage * 8;
    const overext = terr > adminCap ? (terr - adminCap) / (adminCap * 2) : 0;
    let stab = 0.52 * mods.stability
      + (civ.economy.happiness - 0.5) * 0.5
      + (civ.goldenAge > 0 ? 0.15 : 0)
      - overext * 0.5
      - civ.military.fatigue / 400
      - (state.pressurePhase === 'crisis' || state.pressurePhase === 'critical' ? 0.12 : state.pressurePhase === 'warning' ? 0.05 : 0)
      + (civ.reforms * 0.03);
    civ.economy.stability = U.clamp(stab, state.dynamic.stabilityMin, state.dynamic.stabilityMax);

    civ.cohesion = U.clamp(civ.cohesion + 0.008 * ((civ.economy.stability - 0.5) + (civ.culture - 0.45) * 0.6 + (civ.leader.quality - 0.55) * 0.5 - overext * 0.4), 0.05, 0.98);
    civ.culture = U.clamp(civ.culture + 0.00045 * mods.culture * (civ.economy.stability > 0.55 ? 1.2 : 0.7), 0.05, 1.6);
    civ.wisdom += 0.015 * mods.techRate * state.dynamic.wisdomGrowth;

    // ── 军事 ──
    const war = isAtWar(civ);
    const milTarget = (5 + civ.population * 0.45 + civ.tech * 0.16 + terr * 0.22) * mods.military * state.dynamic.militaryGrowth * (war ? 1.35 : 1);
    civ.military.power += (milTarget - civ.military.power) * 0.012;
    civ.military.power = Math.max(2, civ.military.power);
    civ.military.morale = U.clamp(civ.military.morale + 0.01 * ((civ.economy.happiness - 0.5) + (war ? -0.12 : 0.06)) * mods.morale, 0.15, 1);
    // 疲劳衰减（战略防御全守势 → 恢复加成）
    const defBonus = allDefensive(civ.id) ? 0.6 : 0;
    civ.military.fatigue = Math.max(0, civ.military.fatigue - CONFIG.warFatigue.decayPerTurn - defBonus);

    // ── 黄金时代累积 ──
    if (civ.economy.stability >= 0.78 && civ.economy.happiness >= 0.6 && !war) {
      civ.goldenAge++;
      if (civ.goldenAge === 100) {
        state.causality.points = Math.min(CONFIG.causality.maxPoints, state.causality.points + CONFIG.causality.pointsPerGoldenAge);
        chronicle(`「${civ.name}」进入黄金时代（+${CONFIG.causality.pointsPerGoldenAge}✦）`, '#d4a843', 'gold');
        addEvent(`${civ.name} 迎来百年黄金时代`, '#d4a843', 'civ', true);
      }
    } else civ.goldenAge = Math.max(0, civ.goldenAge - 2);

    // ── 黑暗时代累积（v4）：长治久乱、民心涣散 → 国运沉入长夜 ──
    if (civ.economy.stability < 0.32 && civ.economy.happiness < 0.4) {
      civ.darkAge++;
      if (civ.darkAge === 120) {
        chronicle(`「${civ.name}」坠入黑暗时代`, '#7a5a3a', 'disaster');
        addEvent(`${civ.name} 坠入黑暗时代：百业凋敝、人心惶惶`, '#a8743c', 'disaster', true);
      }
    } else if (civ.darkAge > 0) {
      if (civ.darkAge >= 120 && civ.darkAge - 2 < 120) addEvent(`${civ.name} 的漫漫长夜终于破晓`, '#d4a843', 'civ', true);
      civ.darkAge = Math.max(0, civ.darkAge - 2);
    }

    // ── CE 熵贡献（30 回合移动平均 —— 历史惯性；人口项饱和） ──
    const industry = (pMat + pEnergy) / Math.max(0.1, eco);
    const ce = Math.min(civ.population, 600) * CONFIG.globalPressure.ecoFootprintPerCapita * 10
      + Math.min(industry, 6) * CONFIG.globalPressure.ecoFootprintPerIndustry * 10
      + (war ? 0.8 : 0);
    civ.ceHistory.push(ce);
    if (civ.ceHistory.length > 30) civ.ceHistory.shift();
    civ.ceAvg = civ.ceHistory.reduce((a, b) => a + b, 0) / civ.ceHistory.length;

    // ── 临时增益过期 ──
    if (civ.buffs.length) civ.buffs = civ.buffs.filter(b => b.expires > state.gameTime);

    // ── 领袖 ──
    leaderTick(civ);
  }
}

export function isAtWar(civ) {
  for (const [, rel] of state.relations) {
    if ((rel.a === civ.id || rel.b === civ.id) && rel.war) return true;
  }
  return false;
}

// 内部迁都（避免与 diplomacy.js 循环引用）
function relocateCapitalInternal(civ) {
  if (!civ.territory.length) return;
  let best = civ.territory[0], bestLoyal = -1;
  for (const i of civ.territory) {
    const l = state.grid.loyalty[i];
    if (l > bestLoyal) { bestLoyal = l; best = i; }
  }
  civ.capital = { idx: best, x: cellX(best), y: cellY(best) };
  civ.economy.stability = U.clamp(civ.economy.stability - 0.1, 0.02, 1);
  addEvent(`${civ.name} 迁都`, '#ff9800', 'civ');
}

function updateStage(civ) {
  let s = 0;
  for (let k = 0; k < CONFIG.stages.length; k++) if (civ.tech >= CONFIG.stages[k].tech) s = k;
  if (s !== civ.stage) {
    const was = civ.stage;
    civ.stage = s;
    const st = CONFIG.stages[s];
    addEvent(`${civ.name} 迈入【${st.name}】`, '#90caf9', 'tech', s >= 2);
    if (s > was) chronicle(`「${civ.name}」进入${st.name}`, '#90caf9', 'tech');
    Bus.emit('stageUp', { civ, stage: s });
  }
}

// ─────────────────────────── 领袖与继承 ───────────────────────────
function leaderTick(civ) {
  const L = civ.leader;
  if (state.gameTime % 12 === 0) L.age += 1;
  const deathAge = 58 + civ.leader.quality * 20 + (civ.race === 'end' ? 30 : 0);
  let needSuccession = L.age > deathAge;
  // 政体影响任期
  if (civ.ideology === 'gonghe' && state.gameTime - L.since > 140) needSuccession = true;
  if (civ.ideology === 'shanrang' && state.gameTime - L.since > 110) needSuccession = true;
  if (!needSuccession) return;

  const old = L.name;
  let q;
  if (civ.ideology === 'shanrang') q = rng.range(0.62, 0.95);            // 选贤与能
  else if (civ.ideology === 'shixi') {                                    // 世袭：质量波动大
    q = rng.chance(0.22) ? rng.range(0.15, 0.4) : rng.range(0.4, 0.9);
  }
  else if (civ.ideology === 'shenquan') q = rng.range(0.5, 0.8);          // 神权：稳定
  else if (civ.ideology === 'buluo') q = rng.range(0.3, 0.75);
  else q = rng.range(0.55, 0.88);                                          // 共和：选举

  civ.leader = { name: genFigureName(), age: rng.int(20, 40), quality: U.clamp(q, 0.1, 0.99), since: state.gameTime, term: 0 };
  const how = civ.ideology === 'gonghe' ? '大选易主' : civ.ideology === 'shenquan' ? '神谕加冕' : civ.ideology === 'shanrang' ? '禅让新贤' : '继承大统';
  addEvent(`${civ.name} ${how}：${old} → ${civ.leader.name}`, '#c8a2c8', 'civ');
  if (q < 0.35 && civ.ideology === 'shixi') {
    civ.economy.stability -= 0.12;
    addEvent(`${civ.name} 新主昏聩，朝野震荡`, '#e05252', 'civ');
  }
}

// ─────────────────────────── 制度改革 ───────────────────────────
export function applyReform(civ, free = false) {
  if (!free) {
    if (civ.resources.materials < 180 || civ.resources.energy < 100) return false;
    civ.resources.materials -= 180; civ.resources.energy -= 100;
  }
  civ.reforms++;
  civ.buffs.push({ kind: 'stability', value: 0.15, expires: state.gameTime + 200 });
  civ.cohesion = U.clamp(civ.cohesion + 0.1, 0, 1);
  addEvent(`${civ.name} 推行第${civ.reforms}次制度改革，气象一新`, '#d4a843', 'civ', true);
  chronicle(`「${civ.name}」制度改革（第${civ.reforms}次）`, '#d4a843', 'gold');
  return true;
}

// ─────────────────────────── 承载力 ───────────────────────────
export function computeCarryingCapacity() {
  const c = CONFIG.globalPressure;
  let techSum = 0, reformSum = 0;
  for (const civ of state.civs) { techSum += civ.tech; reformSum += civ.reforms; }
  let cap = c.carryingCapacityBase + techSum * c.carryingCapacityPerTech + reformSum * c.carryingCapacityPerReform;
  // 世界树（伟业全局效果）：四界承载上限提升
  if (isGlobalWonderActive('worldtree')) cap *= 1.12;
  return cap;
}

// ─────────────────────────── 伟人系统 ───────────────────────────
export function spawnFigure(civId, typeKey = null) {
  const civ = state.civsMap.get(civId);
  if (!civ || civ.isDeleted) return null;
  if (state.figures.filter(f => f.civId === civId).length >= 2) return null;
  let type;
  if (typeKey) type = CONFIG.figures.types.find(t => t.key === typeKey);
  else {
    const pool = [...CONFIG.figures.types];
    if (isAtWar(civ)) pool.push(CONFIG.figures.types[1], CONFIG.figures.types[1]); // 战时多出名将
    type = rng.pick(pool);
  }
  const fig = {
    id: U.id('fig'), civId, name: genFigureName(), type: type.key, typeName: type.name, color: type.color,
    effects: type.effect, born: state.gameTime, lifespan: rng.int(CONFIG.figures.lifespanMin, CONFIG.figures.lifespanMax),
  };
  state.figures.push(fig);
  if (state.figures.length > CONFIG.performance.maxFigures) state.figures.shift();
  state.stats.figures++;
  addEvent(`${type.name}【${fig.name}】降临 ${civ.name}`, type.color, 'gold', true);
  chronicle(`${type.name}「${fig.name}」降临于${civ.name}`, type.color, 'gold');
  Bus.emit('figure', fig);
  return fig;
}

export function figuresTick() {
  for (let k = state.figures.length - 1; k >= 0; k--) {
    const f = state.figures[k];
    const civ = state.civsMap.get(f.civId);
    if (!civ || civ.isDeleted || state.gameTime - f.born > f.lifespan) {
      state.figures.splice(k, 1);
      if (civ && !civ.isDeleted) addEvent(`${civ.name} 的${f.typeName}【${f.name}】陨落`, '#888', 'gold');
      continue;
    }
  }
  // 自然降临（万象书库：伟人降临倍增）
  let figChance = CONFIG.figures.spawnBaseChance * state.mods.eventFrequency * state.civs.length;
  if (isGlobalWonderActive('library')) figChance *= 2;
  if (state.figures.length < CONFIG.performance.maxFigures && rng.chance(figChance)) {
    const civ = rng.pick(state.civs.filter(c => !c.isDeleted));
    if (civ && rng.chance(0.35 + Math.min(0.4, civ.wisdom / 260))) spawnFigure(civ.id);
  }
}

export function figuresOf(civId) { return state.figures.filter(f => f.civId === civId); }

// ─────────────────────────── 殖民地 ───────────────────────────
export function findColonySpot(civ) {
  const g = state.grid;
  const cap = civ.capital;
  let best = -1, bestScore = -1;
  for (let tries = 0; tries < 90; tries++) {
    const i = Math.floor(rng.next() * g.n);
    if (g.terrain[i] === 4 || g.owner[i] !== 0) continue;
    const d = Math.hypot(cellX(i) - cap.x, cellY(i) - cap.y);
    if (d < CONFIG.colonyConfig.minDistanceFactor || d > 70) continue;
    // 远离其他文明
    if (nearestCivDist(i) < 7) continue;
    const score = g.fertility[i] * 2 + (d > 25 ? 0.8 : 0.3) + rng.range(0, 0.5);
    if (score > bestScore) { bestScore = score; best = i; }
  }
  return best;
}

export function foundColony(civ) {
  if (civ.colonies.length >= CONFIG.maxColoniesPerCiv || civ.colonyCooldown > 0) return null;
  const spot = findColonySpot(civ);
  if (spot < 0) return null;
  const col = {
    id: U.id('col'), idx: spot, name: genColonyName(civ.name),
    founded: state.gameTime, health: 1, supply: 1, garrison: 6 + civ.tech * 0.04, cells: [spot],
  };
  civ.colonies.push(col);
  civ.colonyCooldown = CONFIG.colonyConfig.cooldown;
  setOwner(spot, civ.id);
  addEvent(`${civ.name} 于远疆建立殖民地「${col.name}」`, '#ff9800', 'civ', true);
  chronicle(`${civ.name} 建立殖民地「${col.name}」`, '#ff9800', 'diplo');
  Bus.emit('colony', { civ, col });
  return col;
}

export function coloniesTick() {
  for (const civ of state.civs) {
    if (civ.colonyCooldown > 0) civ.colonyCooldown--;
    if (!civ.colonies.length) continue;
    // v7 性能：每文明每 checkInterval 只跑一次首都 BFS，全部殖民地共享 dist
    // （v6：每殖民地各自 BFS，34 处 × 90 层 Set+数组 → 占全回合 80% 耗时）
    let shared = null;
    for (let k = civ.colonies.length - 1; k >= 0; k--) {
      const col = civ.colonies[k];
      // 补给线检查：与首都连通（穿过己方/无主/友邦领土）
      if (state.gameTime % CONFIG.supplyConfig.checkInterval === 0) {
        if (!shared) shared = capitalDistCache(civ);
        const dist = shared[col.idx];
        const connected = dist >= 0;
        const target = connected ? 1 : 0;
        col.supply += (target - col.supply) * 0.2;
      }
      // 健康度演化
      const supplyDrift = (col.supply - 0.5) * 0.01;
      const unrest = state.globalPressure / CONFIG.globalPressure.maxPressure * -0.002;
      col.health = U.clamp(col.health + supplyDrift + unrest + civ.economy.stability * 0.003, 0, 1);
      // 殖民地缓慢拓张
      if (state.gameTime % 12 === 0 && col.health > 0.55 && col.cells.length < 8 && rng.chance(0.3)) {
        const g = state.grid;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]].sort(() => rng.next() - 0.5)) {
          const nx = cellX(col.idx) + dx, ny = cellY(col.idx) + dy;
          if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
          const ni = ny * g.cols + nx;
          if (g.owner[ni] === 0 && g.terrain[ni] !== 4) {
            setOwner(ni, civ.id);
            col.cells.push(ni);
            break;
          }
        }
      }
      // 极低健康 → 独立 / 脱离
      if (col.health < CONFIG.supplyConfig.rebellionThreshold * 0.7 && rng.chance(0.02)) {
        col.independence = true;
        civ.colonies.splice(k, 1);
        Bus.emit('colonyRebel', { civ, col });
      }
    }
  }
}

// ── 首都 BFS（typed array 环形队列，结果按回合缓存共享）──
// 与旧 require_bfs 语义一致：只穿 己方/无主 陆地；上界 90 步
const _bfsWork = { dist: null, queue: null, stamp: -1, civId: 0 };
function capitalDistCache(civ) {
  const g = state.grid;
  if (_bfsWork.stamp === state.gameTime && _bfsWork.civId === civ.id && _bfsWork.dist) return _bfsWork.dist;
  const n = g.n;
  if (!_bfsWork.dist || _bfsWork.dist.length !== n) {
    _bfsWork.dist = new Int32Array(n);
    _bfsWork.queue = new Int32Array(n);
  }
  const dist = _bfsWork.dist, queue = _bfsWork.queue;
  dist.fill(-1);
  const start = civ.capital.idx;
  dist[start] = 0; queue[0] = start;
  let head = 0, tail = 1;
  const cols = g.cols;
  while (head < tail) {
    const cur = queue[head++];
    const cd = dist[cur];
    if (cd >= 90) continue;
    const cx = cur % cols, cy = (cur - cx) / cols;
    // 四邻展开（无数组分配）
    // 左
    if (cx > 0) { const ni = cur - 1; const o = g.owner[ni]; if (dist[ni] === -1 && g.terrain[ni] !== 4 && (o === civ.id || o === 0)) { dist[ni] = cd + 1; queue[tail++] = ni; } }
    // 右
    if (cx < cols - 1) { const ni = cur + 1; const o = g.owner[ni]; if (dist[ni] === -1 && g.terrain[ni] !== 4 && (o === civ.id || o === 0)) { dist[ni] = cd + 1; queue[tail++] = ni; } }
    // 上
    if (cy > 0) { const ni = cur - cols; const o = g.owner[ni]; if (dist[ni] === -1 && g.terrain[ni] !== 4 && (o === civ.id || o === 0)) { dist[ni] = cd + 1; queue[tail++] = ni; } }
    // 下
    if (cy < g.rows - 1) { const ni = cur + cols; const o = g.owner[ni]; if (dist[ni] === -1 && g.terrain[ni] !== 4 && (o === civ.id || o === 0)) { dist[ni] = cd + 1; queue[tail++] = ni; } }
  }
  _bfsWork.stamp = state.gameTime;
  _bfsWork.civId = civ.id;
  return dist;
}
