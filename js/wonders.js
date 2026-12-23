// ═══════════════════════════════════════════════════════════
// wonders.js — 伟业系统（v4「战争与伟业」）
//
// 大规模、可见于地图、跨数百回合的文明工程：
//   · 每种伟业全世界唯一：先建成者得之（在建 = 独占占用名额）
//   · 建设消耗粮/物料/能源，战争与动荡拖慢工期；国灭则伟业倾颓
//   · 落成后永久生效（collectMods 挂接），部分伟业影响全球
//   · 地图渲染：工地画进度弧，落成画大符号 + 光环
//
// AI 侧：ai.js thinkWonders 按国策/种族偏好启动；
// 玩家侧：天机阁「天启伟业 / 催化伟业」。
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, rng, addEvent, chronicle, Bus } from './core.js';
import { cellX, cellY, isBorderOf } from './world.js';
import { spawnEffect } from './render.js';

// ─────────────────────────── 伟业定义 ───────────────────────────
// mods      落成加成（字段对应 civs.collectMods 的修正包）
// globalFx  全局效果标记（worldtree: 全球粮产; gate: 模因毒力; beacon: 全邦贸易）
// need      建设总进度
// cost      每 5 回合工期投入
// minStage  最低时代
export const WONDER_DEFS = {
  beacon: {
    key: 'beacon', name: '世界灯塔', icon: '⌖', color: '#ffd166',
    desc: '光照四海商路：本国经济与贸易大涨，四邻通商者亦受其惠',
    mods: { economy: 0.22, trade: 0.3 }, globalFx: 'beacon',
    need: 320, cost: { materials: 9, energy: 7 }, minStage: 1,
  },
  obelisk: {
    key: 'obelisk', name: '千纪丰碑', icon: '✜', color: '#d4a843',
    desc: '镌刻国祚的石碑：文化凝聚力与同化之力大增',
    mods: { culture: 0.35, assimilation: 0.4, stability: 0.12 }, globalFx: null,
    need: 300, cost: { materials: 10, energy: 4 }, minStage: 0,
  },
  worldtree: {
    key: 'worldtree', name: '世界树', icon: '✹', color: '#8fbf7f',
    desc: '扎根四界的巨木：本国粮产大增，全球承载上限提升',
    mods: { growth: 0.18, economy: 0.1 }, globalFx: 'worldtree',
    need: 420, cost: { food: 8, materials: 8, energy: 5 }, minStage: 1,
  },
  gate: {
    key: 'gate', name: '虚空之门', icon: '⌾', color: '#c77dff',
    desc: '连通虚空的裂隙之门：科技激增、思潮汹涌，但全球压力暗涌',
    mods: { techRate: 0.3, culture: 0.1 }, globalFx: 'gate',
    need: 460, cost: { energy: 12, techRes: 5 }, minStage: 2,
  },
  forge: {
    key: 'forge', name: '熔炉要塞', icon: '⚒', color: '#e0856b',
    desc: '不熄的战争熔炉：军力增长与守备强化，军心稳固',
    mods: { military: 0.22, defense: 0.18, morale: 0.1 }, globalFx: null,
    need: 360, cost: { materials: 12, energy: 6 }, minStage: 1,
  },
  library: {
    key: 'library', name: '万象书库', icon: '≣', color: '#6ec6ff',
    desc: '收纳四界智慧的圣殿：科研大涨，伟人降临倍增',
    mods: { techRate: 0.28, economy: 0.08 }, globalFx: 'library',
    need: 380, cost: { materials: 7, energy: 6, techRes: 6 }, minStage: 1,
  },
  ark: {
    key: 'ark', name: '永恒方舟', icon: '☘', color: '#7bd88f',
    desc: '庇护文明的巨舟：稳定下限抬升，天灾兵祸皆难撼动',
    mods: { stability: 0.2, recovery: 0.25, growth: 0.1 }, globalFx: 'ark',
    need: 400, cost: { food: 10, materials: 8, energy: 8 }, minStage: 1,
  },
};

// 种族风味偏好（AI 选型加权重）
const RACE_TASTE = {
  human: { beacon: 1.6, ark: 1.4, library: 1.3 },
  calamity: { forge: 1.8, gate: 1.3, obelisk: 1.2 },
  nether: { gate: 1.7, worldtree: 1.4, library: 1.2 },
  end: { library: 1.6, beacon: 1.4, ark: 1.5 },
};

// ─────────────────────────── 存取 ───────────────────────────
export function wondersOf(civId) { return (state.wonders || []).filter(w => w.owner === civId); }
export function wonderByIdx(idx) { return (state.wonders || [])[idx] || null; }
export function wonderByDef(key) { return (state.wonders || []).find(w => w.key === key) || null; }

// 该文明可启动的伟业（未被占用 / 未建成）
export function availableWonders(civ) {
  const out = [];
  for (const def of Object.values(WONDER_DEFS)) {
    const w = wonderByDef(def.key);
    if (w) continue;                        // 已被占用或建成
    if ((civ.stage || 0) < def.minStage) continue;
    out.push(def);
  }
  return out;
}

// 启动伟业：选址于本国腹地（远离边界、忠诚较高之地）
export function startWonder(civ, defKey, opts = {}) {
  if (!civ || civ.isDeleted) return null;
  const def = WONDER_DEFS[defKey] || null;
  if (!def) return null;
  if (wonderByDef(defKey)) return null;               // 名额已被占用
  if ((civ.stage || 0) < def.minStage && !opts.force) return null;
  if (civ.territory.length < 10) return null;

  // 选址：优先非边界、距首都 ≥2 格、忠诚 ≥0.4 的格子
  let site = -1, bestScore = -1;
  const samples = Math.min(civ.territory.length, 24);
  for (let k = 0; k < samples; k++) {
    const i = civ.territory[rng.int(0, civ.territory.length - 1)];
    if (i === civ.capital.idx) continue;
    const border = isBorderOf(i, civ.id);
    const dCap = Math.abs(cellX(i) - civ.capital.x) + Math.abs(cellY(i) - civ.capital.y);
    const score = (border ? 0 : 2) + U.clamp(dCap - 2, 0, 6) * 0.3 + (state.grid.loyalty[i] || 0.5) * 2;
    if (score > bestScore) { bestScore = score; site = i; }
  }
  if (site < 0) site = civ.territory[0];

  const w = {
    id: U.id('w'), key: defKey, owner: civ.id, cellIdx: site,
    progress: 0, need: def.need, done: false,
    since: state.gameTime, stalled: false,
  };
  state.wonders.push(w);
  addEvent(`${civ.name} 奠基伟业【${def.name}】，征发万民兴工`, def.color, 'gold', true);
  chronicle(`「${civ.name}」奠基伟业【${def.name}】`, def.color, 'gold');
  Bus.emit('wonderStart', { civ, wonder: w });
  return w;
}

// ─────────────────────────── 主循环（每 5 回合） ───────────────────────────
export function wondersTick() {
  const list = state.wonders || [];
  if (!list.length) return;
  for (const w of list) {
    if (w.done) continue;
    const def = WONDER_DEFS[w.key];
    const civ = state.civsMap.get(w.owner);
    if (!def || !civ || civ.isDeleted) continue;   // 清理由 civDied 监听负责
    // 工地被敌占据 → 停摆（夺回来即复工）
    if (state.grid.owner[w.cellIdx] !== civ.id) { w.stalled = true; continue; }
    w.stalled = false;
    // 资源投入（不足 → 停滞；长期停滞不废案，等资源恢复）
    let canPay = true;
    for (const [k, v] of Object.entries(def.cost)) {
      if ((civ.resources[k] || 0) < v) { canPay = false; break; }
    }
    if (!canPay) continue;
    for (const [k, v] of Object.entries(def.cost)) civ.resources[k] -= v;

    // 进度：基础 + 稳定/凝聚加成；战时与动荡拖慢
    const war = [...state.relations.values()].some(r => r.war && (r.a === civ.id || r.b === civ.id));
    let step = 6 + civ.economy.stability * 5 + civ.cohesion * 3 + civ.tech * 0.02;
    if (war) step *= 0.55;
    if (civ.economy.stability < 0.4) step *= 0.7;
    w.progress += step;

    // 过半播报（一次性）
    if (w.progress >= w.need * 0.5 && !w.halfAnnounced) {
      w.halfAnnounced = true;
      addEvent(`${civ.name} 的【${def.name}】工程过半`, def.color, 'gold');
    }
    if (w.progress >= w.need) completeWonder(w, def, civ);
  }
}

function completeWonder(w, def, civ) {
  w.done = true;
  w.completed = state.gameTime;
  state.stats.wonders = (state.stats.wonders || 0) + 1;
  addEvent(`✦ ${civ.name} 的伟业【${def.name}】落成，四界震动！`, def.color, 'gold', true);
  chronicle(`「${civ.name}」建成伟业【${def.name}】`, def.color, 'gold');
  state.causality.points = Math.min(CONFIG.causality.maxPoints, state.causality.points + 6);
  spawnEffect('ripple', w.cellIdx, { color: def.color });
  Bus.emit('wonderDone', { civ, wonder: w, def });
}

// ─────────────────────────── 效果挂接（collectMods 调用） ───────────────────────────
export function wonderModsFor(civ, m) {
  const list = state.wonders;
  if (!list || !list.length) return;
  for (const w of list) {
    if (!w.done || w.owner !== civ.id) continue;
    const def = WONDER_DEFS[w.key];
    if (!def || !def.mods) continue;
    for (const [k, v] of Object.entries(def.mods)) {
      if (k in m) m[k] += v;
    }
  }
}

// 全局效果查询（world.js / global.js / memetics 消费）
export function isGlobalWonderActive(fx, byCivId = null) {
  const list = state.wonders;
  if (!list) return false;
  for (const w of list) {
    if (!w.done) continue;
    const def = WONDER_DEFS[w.key];
    if (def && def.globalFx === fx && (byCivId == null || w.owner === byCivId)) return true;
  }
  return false;
}

// ─────────────────────────── 国灭清理 ───────────────────────────
Bus.on('civDied', (civ) => {
  const list = state.wonders;
  if (!list || !list.length) return;
  for (let i = list.length - 1; i >= 0; i--) {
    const w = list[i];
    if (w.owner !== civ.id) continue;
    const def = WONDER_DEFS[w.key];
    if (w.done) {
      addEvent(`【${def?.name || '伟业'}】随 ${civ.name} 的倾覆而崩塌`, '#888888', 'disaster', true);
      chronicle(`伟业【${def?.name}】崩塌`, '#888888', 'disaster');
    } else {
      addEvent(`${civ.name} 的【${def?.name || '伟业'}】工程随国灭而荒废`, '#888888', 'disaster');
    }
    list.splice(i, 1);
  }
});

// 催化（天机阁）：指定文明所有在建伟业 +进度
export function boostWonders(civ, amount = 80) {
  let boosted = 0;
  for (const w of state.wonders || []) {
    if (w.owner !== civ.id || w.done) continue;
    w.progress += amount;
    boosted++;
    const def = WONDER_DEFS[w.key];
    if (w.progress >= w.need) completeWonder(w, def, civ);
  }
  return boosted;
}

// AI 选型：国策 × 种族偏好评分
export function pickWonderFor(civ) {
  const avail = availableWonders(civ);
  if (!avail.length) return null;
  const strat = civ.ai?.strat ?? -1;
  const taste = RACE_TASTE[civ.race] || {};
  let best = null, bestScore = -Infinity;
  for (const def of avail) {
    let score = rng.range(0, 0.6) + (taste[def.key] || 1);
    if (strat === 1) score += (def.mods.techRate || 0) * 2;           // 内政 → 科技向
    if (strat === 3) score += (def.mods.stability || 0) * 2 + (def.mods.growth || 0);   // 守成 → 稳定向
    if (strat === 2) score += (def.mods.military || 0) * 2;           // 征伐 → 军事向
    if (strat === 0) score += (def.mods.growth || 0) * 2;             // 开拓 → 生长向
    if (def.need < 340) score += 0.3;                                 // 小文明倾向小工程
    if (score > bestScore) { bestScore = score; best = def; }
  }
  return best;
}
