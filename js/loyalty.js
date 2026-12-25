// ═══════════════════════════════════════════════════════════
// loyalty.js — 省份忠诚 / 分裂与内战 / 文化渗透 / 殖民地独立
// 修复原版：对数阈值负值问题 / O(n²) BFS / 未初始化字段
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, rng, addEvent, chronicle, Bus } from './core.js';
import { setOwner, cellX, cellY, T_WATER } from './world.js';
import { createCiv, borderCells } from './civs.js';
import { spawnEffect } from './render.js';
import { suppressCovered } from './armies.js';
import { governedDistance, provinceOf, centralization } from './provinces.js';

const L = CONFIG.loyalty;

// ─────────────────────────── 忠诚度更新（轮转分块） ───────────────────────────
export function loyaltyTick() {
  const g = state.grid;
  for (const civ of state.civs) {
    if (civ.isDeleted || !civ.territory.length) continue;
    // 每 tick 更新 1/updateChunk 的格子（游标轮转）
    const chunk = Math.max(1, Math.ceil(civ.territory.length / L.updateChunk));
    const n = civ.territory.length;
    let sum = 0, cnt = 0;
    for (let k = 0; k < n; k++) {
      const i = civ.territory[k];
      sum += g.loyalty[i]; cnt++;
      if (k >= (civ._loyaltyCursor || 0) && k < (civ._loyaltyCursor || 0) + chunk) {
        updateCellLoyalty(civ, i);
      }
    }
    civ._loyaltyCursor = ((civ._loyaltyCursor || 0) + chunk) % Math.max(1, n);
    civ._avgLoyalty = cnt ? sum / cnt : 0.5;
  }
}

function updateCellLoyalty(civ, i) {
  const g = state.grid;
  if (g.loyalty[i] === 0) g.loyalty[i] = 0.55;
  const cap = civ.capital;
  // v7 州府制：地方治理缓冲——州府就近牧民（governedDistance 取首都/州府较近者）
  const distance = Math.min(2.5, governedDistance(civ, i) / (g.cols * 0.12));
  const pressure = state.globalPressure / CONFIG.globalPressure.maxPressure;
  const occ = g.occPhase[i]; // 军管期忠诚度低
  let delta = 0.02 * (
    0.3 * (civ.economy.happiness - 0.5) +
    0.25 * (civ.economy.stability - 0.5) +
    0.1 * (civ.culture - 0.5) -
    0.25 * pressure -
    0.18 * distance -
    0.12 * (1 - civ.cohesion) -
    (occ === 1 ? 0.9 : occ === 2 ? 0.4 : 0)
  );
  if (civ.goldenAge > 60) delta += 0.004;
  if ((civ.darkAge || 0) > 60) delta -= 0.003;   // 黑暗时代：离心离德
  // v7 州民兵治安：组织度高的州 → 州内格忠诚微升
  const p = provinceOf(i);
  if (p && p.civ === civ.id) delta += 0.003 * p.militia;
  // v7 中央集权：高集权 → 远土离心（距离项二次惩罚，上限 0.008）
  if (distance > 1.4 && centralization() > 0.65) delta -= 0.004 * (centralization() - 0.65) / 0.35 * Math.min(1, distance - 1.4);
  g.loyalty[i] = U.clamp(g.loyalty[i] + delta, 0.05, 0.97);
}

// ─────────────────────────── 分裂检查 ───────────────────────────
// 阈值随领土规模放大（大帝国更难维持）—— 修复原版负对数问题
export function fragmentationCheck(civ) {
  if (civ.isDeleted) return;
  const size = civ.territory.length;
  if (size < 6) return;
  const scale = U.clamp(1 + 0.45 * Math.log(size / 50), 0.85, 2.2);
  const avg = civ._avgLoyalty;

  if (avg < L.collapseThresh * scale && size > 12) {
    addEvent(`${civ.name} 全境忠诚崩溃，帝国分崩离析！`, '#ff2222', 'war', true);
    chronicle(`「${civ.name}」忠诚崩溃，分裂为数国`, '#ff2222', 'war');
    collapseFragment(civ);
    return;
  }
  if (avg < L.civilThresh * scale && size > 10) {
    addEvent(`${civ.name} 爆发全面内战！`, '#ff4444', 'war', true);
    chronicle(`「${civ.name}」爆发内战`, '#ff4444', 'war');
    civilWar(civ);
    return;
  }
  if (avg < L.rebelThresh * scale && size > 5) {
    borderRebellion(civ);
    return;
  }
  if (avg < L.autoThresh * scale && rng.chance(0.03)) {
    addEvent(`${civ.name} 边省出现自治呼声`, '#ffaa00', 'civ');
  }
}

// ─────────────────────────── 分裂原语 ───────────────────────────
function spawnCivFrom(cells, parent, ideologyShift = true) {
  if (!cells.length) return null;
  const valid = cells.filter(i => state.grid.owner[i] === parent.id);
  if (!valid.length) return null;
  const ideologies = CONFIG.ideologies.filter(x => x !== parent.ideology);
  const civ = createCiv({
    cellIdx: valid[0],
    race: parent.race,
    ideology: ideologyShift && rng.chance(0.55) ? rng.pick(ideologies) : parent.ideology,
  });
  if (!civ) return null;
  for (const i of valid.slice(1)) setOwner(i, civ.id);
  const share = valid.length / Math.max(1, parent.territory.length);
  civ.population = Math.max(2, parent.population * share * 0.9);
  civ.tech = parent.tech * rng.range(0.7, 1.0);
  civ.military.power = Math.max(3, parent.military.power * share * 0.7);
  civ.resources.food = parent.resources.food * share * 0.6;
  civ.resources.materials = parent.resources.materials * share * 0.6;
  civ.resources.energy = parent.resources.energy * share * 0.6;
  civ.culture = parent.culture * 0.9;
  civ.economy.stability = 0.45;
  return civ;
}

// 边境叛乱：单个边缘格独立
export function borderRebellion(civ) {
  const border = borderCells(civ);
  if (!border.length) return;
  const far = border.reduce((best, i) => dist2(i, civ.capital) > dist2(best, civ.capital) ? i : best, border[0]);
  // v6 维稳权责：叛乱策源地被维稳军覆盖 → 概率减半
  if (suppressCovered(far) && !rng.chance(0.5)) {
    addEvent(`${civ.name} 边陲骚乱被驻军弹压于萌芽`, '#7a828c', 'war');
    return;
  }
  const rebel = spawnCivFrom([far], civ);
  if (rebel) {
    spawnEffect('rebel', far, { color: '#ff8844' });
    addEvent(`「${rebel.name}」在 ${civ.name} 边陲揭竿而起`, '#ff8844', 'war', true);
  }
}

// 内战：对半分
export function civilWar(civ) {
  if (civ.territory.length < 10) return;
  const cells = [...civ.territory];
  // 按到首都距离排序：远端叛乱
  cells.sort((a, b) => dist2(b, civ.capital) - dist2(a, civ.capital));
  const half = Math.floor(cells.length / 2);
  const rebelCells = cells.slice(0, half);
  const rebel = spawnCivFrom(rebelCells, civ);
  if (rebel) {
    for (const i of rebelCells) spawnEffect('rebel', i, { color: '#ff4444' });
    addEvent(`「${rebel.name}」在内战中立国，与 ${civ.name} 分庭抗礼`, '#ff4444', 'war', true);
  }
}

// 崩溃：分裂为 3 块
export function collapseFragment(civ) {
  const cells = [...civ.territory];
  if (cells.length < 9) return;
  const size = Math.floor(cells.length / 3);
  const set = new Set(cells);
  let spawned = 0;
  for (let k = 0; k < 3 && set.size > size; k++) {
    // BFS 取连通块
    let start = null;
    for (const i of set) { start = i; break; }
    const chunk = [];
    const queue = [start];
    const seen = new Set([start]);
    while (queue.length && chunk.length < size) {
      const cur = queue.shift();
      chunk.push(cur);
      const cx = cellX(cur), cy = cellY(cur);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= state.grid.cols || ny >= state.grid.rows) continue;
        const ni = ny * state.grid.cols + nx;
        if (set.has(ni) && !seen.has(ni)) { seen.add(ni); queue.push(ni); }
      }
    }
    if (chunk.length > 2) {
      const c = spawnCivFrom(chunk, civ);
      if (c) { spawned++; spawnEffect('rebel', chunk[0], { color: '#ff8800' }); }
      for (const i of chunk) set.delete(i);
    } else break;
  }
  state.stats.fragmented += spawned;
  if (set.size === 0) civ.isDeleted = true; // 原国消失
}

function dist2(i, cap) {
  return (cellX(i) - cap.x) ** 2 + (cellY(i) - cap.y) ** 2;
}

// ─────────────────────────── 文化渗透（渐进同化） ───────────────────────────
// 边界格对邻国文化的累积倾慕，满溢即和平易帜
export function cultureTick() {
  const g = state.grid;
  const CP = CONFIG.culturalPenetration;
  for (const civ of state.civs) {
    if (civ.isDeleted) continue;
    const border = borderCells(civ);
    const mods = civ._mods || {};
    // 抗性 = 自身文明向心力（文化 × 凝聚 × 稳定）；与自身"同化力"无关——那是进攻属性
    const resistance = 1 / (1 + civ.cohesion * 0.9) * (1 + civ.culture * 0.8) * (1 + civ.economy.stability * 0.7);
    for (let k = (civ._cultureCursor || 0); k < Math.min(border.length, (civ._cultureCursor || 0) + 6); k++) {
      const i = border[k];
      // 找出最强的异文化邻国
      let target = 0, bestCulture = 0;
      const cx = cellX(i), cy = cellY(i);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
        const o = g.owner[ny * g.cols + nx];
        if (o && o !== civ.id) {
          const oc = state.civsMap.get(o);
          if (oc && !oc.isDeleted) {
            const strength = oc.culture * (oc._mods?.assimilation || 1) * (oc.forcedAssimilation ? 1.8 : 1) *
              (oc.racePolicy[civ.race] === 'assimilate' ? 1.6 : oc.racePolicy[civ.race] === 'exterminate' ? 0.4 : 1);
            if (strength > bestCulture) { bestCulture = strength; target = o; }
          }
        }
      }
      if (!target) {
        // 无邻国文化 → 渗透衰减
        g.penetration[i] = Math.max(0, g.penetration[i] - CP.decay);
        continue;
      }
      if (g.penTarget[i] !== target) { g.penTarget[i] = target; g.penetration[i] = 0; }
      g.penetration[i] += CP.baseRate * bestCulture * resistance * (state.gameTime % 2 === 0 ? 1.2 : 0.9);
      if (g.penetration[i] >= CP.threshold) {
        const tc = state.civsMap.get(target);
        setOwner(i, target);
        g.penetration[i] = 0; g.penTarget[i] = 0;
        spawnEffect('defect', i, { color: tc.color });
        if (rng.chance(0.1)) addEvent(`${civ.name} 的边境省份心慕 ${tc.name} 文化，和平归附`, tc.color, 'diplo');
      }
    }
    civ._cultureCursor = border.length ? ((civ._cultureCursor || 0) + 6) % border.length : 0;
  }
}

// ─────────────────────────── 殖民地独立 ───────────────────────────
Bus.on('colonyRebel', ({ civ, col }) => {
  const g = state.grid;
  const cells = [col.idx];
  const cx = cellX(col.idx), cy = cellY(col.idx);
  for (const i of civ.territory) {
    if (i === col.idx) continue;
    if (Math.hypot(cellX(i) - cx, cellY(i) - cy) <= 3 && g.owner[i] === civ.id) cells.push(i);
  }
  const rebel = spawnCivFrom(cells, civ);
  if (rebel) {
    addEvent(`殖民地「${col.name}」宣布脱离 ${civ.name} 独立，建立 ${rebel.name}`, '#ff9800', 'war', true);
    chronicle(`殖民地「${col.name}」独立为「${rebel.name}」`, '#ff9800', 'diplo');
  } else {
    addEvent(`殖民地「${col.name}」脱离 ${civ.name}（无主之地）`, '#ff9800', 'civ');
    for (const i of cells) if (g.owner[i] === civ.id) setOwner(i, 0);
  }
});

// 种族灭绝事件处理（天机阁 / 种族政策触发）
Bus.on('genocide', ({ aggressor, victimRace }) => {
  // 受害种族各国：人口锐减、忠诚下降、国际关系恶化
  for (const c of state.civs) {
    if (c.race !== victimRace || c.isDeleted) continue;
    c.population = Math.max(1, c.population * 0.65);
    c.economy.stability = U.clamp(c.economy.stability - 0.2, 0.02, 1);
    for (const i of c.territory) gLoyaltyShock(i);
    if (rng.chance(0.25)) addEvent(`${c.name} 在种族屠杀中失去大量人口`, '#ff2222', 'disaster', true);
  }
  state.globalPressure = Math.min(CONFIG.globalPressure.maxPressure, state.globalPressure + 260);
  spawnRiftNear(aggressor);
  addEvent(`${aggressor.name} 对${CONFIG.raceNames[victimRace]}种族展开大屠杀，四界震动`, '#ff2222', 'disaster', true);
  chronicle(`「${aggressor.name}」对${CONFIG.raceNames[victimRace]}实行种族灭绝`, '#ff2222', 'disaster');
});

function gLoyaltyShock(i) { state.grid.loyalty[i] = Math.max(0.05, state.grid.loyalty[i] - 0.2); }

function spawnRiftNear(civ) {
  if (!civ.territory.length) return;
  const i = rng.pick(civ.territory);
  state.causality.rifts.push({ idx: i, x: cellX(i), y: cellY(i), strength: 1, born: state.gameTime });
  addEvent(`悖论裂隙在 ${civ.name} 上空撕开`, '#ff00ff', 'disaster', true);
}
