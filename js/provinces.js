// ═══════════════════════════════════════════════════════════
// provinces.js — 地方政府系统（州府制）v7「州府经纬」
//
// 中央之外的地方治理层：
//   · 州（Province）：领土连通分块，州府驻地 + 总督 + 自治度 + 税率 + 民兵
//   · 总督（Governor）：能力（民政）决定州产出加成；忠诚低 + 骚乱高 → 州叛乱
//   · 中央集权度（天机阁全局滑杆）：高集权 → 税+远州忠诚-；低集权 → 反之但州叛乱基率+
//   · 地方民兵：和平期治安（忠诚恢复 + 叛乱概率-）；战时给守方微弱防御加成
//   · 州级叛乱：整州独立成国（比单格 borderRebellion 结构化）
//
// 性能预算：重划错峰（每文明每 240 回合一次，BFS 分块 ≤ 增量维护成本）
// · grid.province: Int32Array 格→州 id（0 = 无州 / 军管 / 京畿）
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, rng, addEvent, chronicle, Bus } from './core.js';
import { setOwner, cellX, cellY, T_WATER } from './world.js';
import { createCiv } from './civs.js';
import { spawnEffect } from './render.js';

// 运行时参数（天机阁·经纬阁）
const PV = () => state.provinceSystem || (state.provinceSystem = {});
const P_CENTRAL = () => PV().centralization ?? 0.55;     // 中央集权度
const P_MIN_TERR = () => PV().minTerritory ?? 14;        // 建州最小领土
const P_MAX_STATES = () => PV().maxProvinces ?? 6;       // 每文明州数上限
const P_MILITIA = () => PV().militiaStrength ?? 1.0;     // 民兵强度倍率
const P_REBEL = () => PV().rebelBase ?? 1.0;             // 州叛乱基率倍率
const P_BLOCK_MIN = () => PV().minSize ?? 8;             // 州最小格数
const P_BLOCK_MAX = () => PV().maxSize ?? 20;            // 州最大格数

const STATE_WORDS = ['州', '郡', '道', '府', '路'];
let _nextProvId = 1;

// ─────────────────────────── 初始化 ───────────────────────────
export function initProvinces() {
  Bus.on('gameStarted', () => { state.provinces = []; _nextProvId = 1; });
  Bus.on('worldRebuilt', () => { /* 读档由 deserialize 恢复 */ });
  Bus.on('civDied', (civ) => dropCivProvinces(civ.id));
}

// ─────────────────────────── 建州（连通分块） ───────────────────────────
// 全量重划：京畿（首都周围连通块 ≤ P_BLOCK_MIN×2）中央直辖；其余从最远格 BFS 分块
function carveCiv(civ) {
  const g = state.grid;
  if (!g.province || g.province.length !== g.n) g.province = new Int32Array(g.n);
  const myCells = [];
  for (const i of civ.territory) {
    // 军管/过渡期格不入州（待归化后下次重划并入）
    if (g.occPhase[i] > 0) continue;
    myCells.push(i);
  }
  if (myCells.length < P_MIN_TERR()) { dropCivProvinces(civ.id); return; }

  // 1) 京畿：首都连通块（上限 minSize*2）→ 直辖（province=0）
  const capIdx = civ.capital.idx;
  const inCiv = new Set(myCells);
  const capBlock = bfsBlock(capIdx, inCiv, P_BLOCK_MIN() * 2, g);
  const capSet = new Set(capBlock);
  // 2) 剩余格按到首都距离降序，从最远点 BFS 分块
  const rest = myCells.filter(i => !capSet.has(i));
  rest.sort((a, b) => distC(b, capIdx, g) - distC(a, capIdx, g));
  const blocks = [];
  const assigned = new Set(capSet);
  const remaining = new Set(rest);   // 剩余可分配池（bfsBlock 从中连通扩展）
  let cur = 0;
  while (cur < rest.length && blocks.length < P_MAX_STATES() - 1) {
    // rest 按距首都降序 → 跳过已分配，取最远的未编配格为州府候选
    while (cur < rest.length && !remaining.has(rest[cur])) cur++;
    if (cur >= rest.length) break;
    const seed = rest[cur];
    const size = U.clamp(Math.ceil(remaining.size / Math.max(1, P_MAX_STATES() - 1 - blocks.length)), P_BLOCK_MIN(), P_BLOCK_MAX());
    const block = bfsBlock(seed, remaining, size, g);
    if (block.length < Math.max(4, P_BLOCK_MIN() * 0.5)) break;   // 残块太小 → 并入京畿（下次重划吸收）
    for (const i of block) { remaining.delete(i); assigned.add(i); }
    blocks.push(block);
  }
  // 未编配的散格并入京畿
  const leftover = rest.filter(i => !assigned.has(i));
  // 3) 落地：新建/更新州对象
  const old = state.provinces.filter(p => p.civ === civ.id);
  const oldById = new Map(old.map(p => [p._key, p]));
  const keep = [];
  const newProv = [];
  for (let k = 0; k < blocks.length; k++) {
    const cells = blocks[k];
    const seat = pickSeat(cells, g);
    // 尽量延续旧州（州府邻近 → 视为同一州，总督与民兵延续）
    let cont = null;
    for (const [key, p] of oldById) {
      if (p._used) continue;
      if (Math.abs(cellX(p.seat) - cellX(seat)) + Math.abs(cellY(p.seat) - cellY(seat)) <= 4) { cont = p; p._used = true; break; }
    }
    const prov = cont || makeProvince(civ, seat);
    prov.cells = cells;
    prov.seat = seat;
    // 自治度：距首都越远越自治；中央集权度压低
    const dc = distC(seat, capIdx, g);
    prov.autonomy = U.clamp(0.15 + dc / 90 - P_CENTRAL() * 0.35, 0.05, 0.9);
    prov.taxRate = 1 - prov.autonomy * 0.3;
    prov._key = `${civ.id}:${cellX(seat)},${cellY(seat)}`;
    for (const i of cells) g.province[i] = prov.id;
    newProv.push(prov);
    keep.push(prov);
  }
  // 旧州未延续 → 清总督（退场）
  for (const p of old) if (!p._used && !keep.includes(p)) retireGovernor(civ, p);
  // 散格与京畿 → province=0
  for (const i of leftover) g.province[i] = 0;
  for (const i of capSet) g.province[i] = 0;
  state.provinces = state.provinces.filter(p => p.civ !== civ.id).concat(keep);
}

function bfsBlock(seed, pool, max, g) {
  const out = [seed];
  const seen = new Set([seed]);
  const queue = [seed];
  let head = 0;
  while (head < queue.length && out.length < max) {
    const cur = queue[head++];
    const cx = cellX(cur), cy = cellY(cur);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      const ni = ny * g.cols + nx;
      if (seen.has(ni) || !pool.has(ni)) continue;
      seen.add(ni); out.push(ni); queue.push(ni);
      if (out.length >= max) break;
    }
  }
  return out;
}

function pickSeat(cells, g) {
  let best = cells[0], bestV = -1;
  for (const i of cells) {
    let v = g.fertility[i] + rng.range(0, 0.3);
    if (g.resource[i] > 0) v += 0.4;
    if (v > bestV) { bestV = v; best = i; }
  }
  return best;
}

function makeProvince(civ, seat) {
  const g = state.grid;
  const name = genStateName(civ);
  const prov = {
    id: _nextProvId++,
    civ: civ.id,
    name,
    seat,
    cells: [],
    governor: makeGovernor(civ),
    autonomy: 0.3,
    taxRate: 0.9,
    militia: 0.2 + rng.range(0, 0.2),
    unrest: 0.05 + rng.range(0, 0.05),
    founded: state.gameTime,
    _key: '',
  };
  if (rng.chance(0.3)) addEvent(`${civ.name} 设「${name}」，牧民而治`, '#9fb8d4', 'civ');
  return prov;
}

function genStateName(civ) {
  // 神经国名引擎可用则用之；否则取文明名首 + 地理词
  const base = civ.name.length > 1 ? civ.name.slice(0, 1) : '疆';
  const word = STATE_WORDS[rng.int(0, STATE_WORDS.length - 1)];
  return `${base}${['安', '定', '朔', '云', '临', '平', '镇', '威', '宁', '开'][rng.int(0, 9)]}${word}`;
}

function makeGovernor(civ) {
  const pool = ['严', '韩', '陆', '裴', '崔', '顾', '沈', '秦', '薛', '傅', '柳', '邵'];
  return {
    name: pool[rng.int(0, pool.length - 1)] + ['之远', '元衡', '景略', '守拙', '文渊', '幼安', '道济', '秉德', '伯庸', '元爽'][rng.int(0, 9)],
    admin: U.clamp(rng.range(0.25, 0.95) * (0.85 + civ.culture * 0.3), 0.1, 1),   // 民政能力
    loyalty: U.clamp(rng.range(0.45, 0.9), 0.1, 1),
    born: state.gameTime,
  };
}

function retireGovernor(civ, prov) {
  if (prov.governor && state.provinces.includes(prov) === false && rng.chance(0.25)) {
    addEvent(`${civ.name} 总督 ${prov.governor.name} 卸任（${prov.name} 改制）`, '#7a828c', 'civ');
  }
}

function dropCivProvinces(civId) {
  const g = state.grid;
  for (const p of state.provinces) {
    if (p.civ !== civId) continue;
    if (g.province) for (const i of p.cells) if (g.province[i] === p.id) g.province[i] = 0;
  }
  state.provinces = state.provinces.filter(p => p.civ !== civId);
}

function distC(a, b, g) {
  return Math.abs(cellX(a) - cellX(b)) + Math.abs(cellY(a) - cellY(b));
}

// ─────────────────────────── 主循环（每 10 回合） ───────────────────────────
export function provincesTick() {
  const g = state.grid;
  if (!state.provinces) state.provinces = [];
  if (!g.province || g.province.length !== g.n) g.province = new Int32Array(g.n);

  // 错峰全量重划：每文明每 240 回合一次（建州阈值变化时触发即时重划）
  for (const civ of state.civs) {
    if (civ.isDeleted) continue;
    const last = civ._provCarveAt || 0;
    const terr = civ.territory.length;
    const due = state.gameTime - last >= 240;
    const trigger = Math.abs(terr - (civ._provTerrAt || 0)) > Math.max(6, terr * 0.18);  // 领土剧变
    if (due || trigger) {
      carveCiv(civ);
      civ._provCarveAt = state.gameTime;
      civ._provTerrAt = terr;
    }
  }

  // 州治理演化
  for (const p of [...state.provinces]) {
    const civ = state.civsMap.get(p.civ);
    if (!civ || civ.isDeleted) { dropCivProvinces(p.civ); continue; }
    // 格子有效性维护（领土可能已易手）
    p.cells = p.cells.filter(i => g.owner[i] === p.civ && g.province[i] === p.id);
    if (p.cells.length < 4) { dissolveProvince(civ, p, '辖境萎缩'); continue; }

    // ── 民兵组织度：和平期练民、战时衰减 ──
    const atWar = state.relations && [...state.relations.values()].some(r => r.war && (r.a === p.civ || r.b === p.civ));
    const militiaTarget = atWar ? 0.35 : 0.75;
    p.militia += (militiaTarget * P_MILITIA() - p.militia) * 0.04;

    // ── 骚乱：自治度低 + 远离首都 + 民兵弱 → 升 ──
    const dc = distC(p.seat, civ.capital.idx, g);
    let unrestPush = (1 - p.autonomy) * 0.012 + Math.min(0.02, dc / 9000) - p.militia * 0.012;
    unrestPush += (civ.economy.stability < 0.35 ? 0.012 : -0.004);
    unrestPush += (g.occPhase[p.seat] > 0 ? 0.02 : 0);
    p.unrest = U.clamp(p.unrest + unrestPush, 0, 1);

    // ── 总督演化：任期越长越得心应手（admin+），但忠诚随骚乱下坠 ──
    const gov = p.governor;
    gov.admin = U.clamp(gov.admin + 0.0015, 0.1, 1);
    gov.loyalty = U.clamp(gov.loyalty - p.unrest * 0.004 + 0.002, 0.05, 1);
    // 总督更替（任期/亡故）
    if (state.gameTime - gov.born > 600 || rng.chance(0.004)) {
      const old = gov.name;
      p.governor = makeGovernor(civ);
      if (rng.chance(0.35)) addEvent(`${p.name} 迎来新总督 ${p.governor.name}（${old} 离任）`, '#9fb8d4', 'civ');
    }

    // ── 州叛乱判定（权责对内：维稳失败 → 整州独立） ──
    const avgLoy = avgLoyaltyOf(p, g);
    const rebelP = P_REBEL() * (avgLoy < 0.30 ? 0.010 : 0) * (gov.loyalty < 0.35 ? 2.2 : 1) * (p.unrest > 0.6 ? 1.8 : 1);
    if (rebelP > 0 && rng.chance(rebelP)) {
      provinceRebel(civ, p, gov.loyalty < 0.35);
      continue;
    }
  }
}

function dissolveProvince(civ, p, why) {
  const g = state.grid;
  for (const i of p.cells) if (g.province[i] === p.id) g.province[i] = 0;
  state.provinces = state.provinces.filter(x => x !== p);
  if (rng.chance(0.4)) addEvent(`${civ.name}「${p.name}」废置（${why}）`, '#7a828c', 'civ');
}

function avgLoyaltyOf(p, g) {
  let s = 0;
  for (const i of p.cells) s += g.loyalty[i];
  return s / Math.max(1, p.cells.length);
}

// ── 州级叛乱：整州独立成国（忠诚崩溃 / 总督携州自立） ──
function provinceRebel(civ, p, byGovernor) {
  const g = state.grid;
  const valid = p.cells.filter(i => g.owner[i] === p.civ);
  if (valid.length < 4) return;
  const rebel = createCiv({ cellIdx: valid[0], race: civ.race, ideology: rng.chance(0.6) ? rng.pick(CONFIG.ideologies.filter(x => x !== civ.ideology)) : civ.ideology });
  if (!rebel) return;
  for (const i of valid.slice(1)) setOwner(i, rebel.id);
  for (const i of valid) if (g.province[i] === p.id) g.province[i] = 0;
  const share = valid.length / Math.max(1, civ.territory.length);
  rebel.population = Math.max(3, civ.population * share * 0.9);
  rebel.tech = civ.tech * rng.range(0.75, 0.95);
  rebel.military.power = Math.max(4, civ.military.power * share * 0.8 + p.militia * 15);
  rebel.resources.food = civ.resources.food * share * 0.6;
  rebel.resources.materials = civ.resources.materials * share * 0.6;
  rebel.economy.stability = 0.5;
  // 独立州民兵转为常备军力
  state.provinces = state.provinces.filter(x => x !== p);
  spawnEffect('rebel', valid[0], { color: '#ff8844' });
  if (byGovernor) {
    addEvent(`${p.name} 总督 ${p.governor.name} 举州自立，建立 ${rebel.name}！`, '#ff8844', 'war', true);
    chronicle(`总督 ${p.governor.name} 携「${p.name}」自立为「${rebel.name}」`, '#ff8844', 'war');
  } else {
    addEvent(`「${p.name}」全境倒戈，脱离 ${civ.name} 建立 ${rebel.name}`, '#ff8844', 'war', true);
    chronicle(`「${p.name}」独立为「${rebel.name}」`, '#ff8844', 'war');
  }
  Bus.emit('provinceRebel', { civ, rebel, prov: p });
}

// ─────────────────────────── 查询接口（loyalty / military 消费） ───────────────────────────
// 格所属州（无州/军管/京畿 → null）
export function provinceOf(cellIdx) {
  const g = state.grid;
  const id = g.province ? g.province[cellIdx] : 0;
  if (!id) return null;
  const p = state.provinces.find(x => x.id === id);
  return p && p.cells.includes(cellIdx) ? p : null;
}

// 州府距离（州府制的忠诚缓冲：格子距治理中心的有效距离）
export function governedDistance(civ, cellIdx) {
  const g = state.grid;
  const p = provinceOf(cellIdx);
  const capD = Math.abs(cellX(cellIdx) - civ.capital.x) + Math.abs(cellY(cellIdx) - civ.capital.y);
  if (!p) return capD;   // 京畿/军管 → 纯首都距离
  const seatD = Math.abs(cellX(cellIdx) - cellX(p.seat)) + Math.abs(cellY(cellIdx) - cellY(p.seat));
  return Math.min(capD, seatD * 0.6 + 2);   // 州府治理更近，但州府仍需听命中央
}

// 州民兵守备加成（military.js 防御算式消费）：州内格守方防御小加成
export function militiaDefenseBonus(defenderId, cellIdx) {
  const p = provinceOf(cellIdx);
  if (!p || p.civ !== defenderId) return 1;
  return 1 + p.militia * 0.10;   // 最高 +10%（弱于军团）
}

// 全文明州列表（UI 消费）
export function provincesOf(civId) {
  return state.provinces.filter(p => p.civ === civId);
}

// 中央集权度快照（UI 显示）
export function centralization() { return P_CENTRAL(); }

// ─────────────────────────── 序列化 ───────────────────────────
export function serializeProvinces() {
  if (!state.provinces) state.provinces = [];
  return {
    nextId: _nextProvId,
    sys: { ...PV() },
    list: state.provinces.map(p => ({
      id: p.id, civ: p.civ, name: p.name, seat: p.seat,
      cells: Array.from(p.cells),
      governor: { ...p.governor },
      autonomy: Math.round(p.autonomy * 100) / 100,
      taxRate: Math.round(p.taxRate * 100) / 100,
      militia: Math.round(p.militia * 100) / 100,
      unrest: Math.round(p.unrest * 100) / 100,
      founded: p.founded,
    })),
  };
}

export function deserializeProvinces(data) {
  if (!data || !Array.isArray(data.list)) { state.provinces = []; _nextProvId = 1; return; }
  _nextProvId = data.nextId || 1;
  const sys = data.sys || {};
  for (const k of ['centralization', 'minTerritory', 'maxProvinces', 'militiaStrength', 'rebelBase', 'minSize', 'maxSize']) {
    if (sys[k] !== undefined) PV()[k] = sys[k];
  }
  state.provinces = data.list
    .filter(p => state.civsMap.has(p.civ))
    .map(p => ({ ...p, cells: p.cells || [], governor: p.governor || makeGovernor(state.civsMap.get(p.civ)), _key: `${p.civ}:${cellX(p.seat)},${cellY(p.seat)}` }));
  // 重建 grid.province
  const g = state.grid;
  if (!g.province || g.province.length !== g.n) g.province = new Int32Array(g.n);
  else g.province.fill(0);
  for (const p of state.provinces) for (const i of p.cells) if (i >= 0 && i < g.n && g.owner[i] === p.civ) g.province[i] = p.id;
}
