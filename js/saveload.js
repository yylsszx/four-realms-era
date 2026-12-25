// ═══════════════════════════════════════════════════════════
// saveload.js — 版本化存档 / 读档 / 自动存档
// TypedArray ↔ base64，全状态快照
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, Bus, addEvent } from './core.js';
import { buildWorld } from './world.js';
import { aiBrainSerialize, aiBrainDeserialize } from './ai.js';
import { serializeArmies, deserializeArmies } from './armies.js';
import { serializeProvinces, deserializeProvinces } from './provinces.js';

const SAVE_VERSION = 6;
const SLOTS = 6; // 0 = 自动，1-5 手动

let $ = (id) => document.getElementById(id);

// ─────────────────────────── 编码工具 ───────────────────────────
function b64(arr) {
  const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(bin);
}
function unb64(str, Type) {
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Type(bytes.buffer);
}

// ─────────────────────────── 序列化 ───────────────────────────
function serializeCiv(c) {
  return {
    id: c.id, name: c.name, race: c.race, ideology: c.ideology, born: c.born,
    capital: { ...c.capital }, territory: c.territory,
    population: c.population, popCap: c.popCap, tech: c.tech, stage: c.stage,
    resources: { ...c.resources }, prodCache: { ...c.prodCache },
    economy: { ...c.economy }, military: { ...c.military },
    culture: c.culture, cohesion: c.cohesion, wisdom: c.wisdom,
    leader: { ...c.leader }, policies: { ...c.policies },
    racePolicy: { ...c.racePolicy }, forcedAssimilation: c.forcedAssimilation,
    reforms: c.reforms, goldenAge: c.goldenAge, darkAge: c.darkAge || 0,
    colonies: c.colonies.map(col => ({ ...col })),
    overlord: c.overlord, buffs: c.buffs.map(b => ({ ...b })),
    ceHistory: c.ceHistory.slice(-30), ceAvg: c.ceAvg,
    ai: JSON.parse(JSON.stringify(c.ai || {})),
    stats: { ...c.stats }, color: c.color,
  };
}

export function serialize() {
  const g = state.grid;
  const topCiv = [...state.civs].sort((a, b) => b.territory.length - a.territory.length)[0];
  return {
    version: SAVE_VERSION,
    savedAt: Date.now(),
    meta: {
      turn: state.gameTime, civs: state.civs.length,
      top: topCiv ? topCiv.name : '—',
      wave: state.wave.index >= 0 ? CONFIG.techWaveConfig.waveNames[state.wave.index] : '前夜',
    },
    gameTime: state.gameTime, seed: state.seed,
    mods: { ...state.mods }, raceMods: state.raceMods ? JSON.parse(JSON.stringify(state.raceMods)) : null,
    dynamic: JSON.parse(JSON.stringify(state.dynamic)),
    devRates: { ...state.devRates },
    nextCivId: state.nextCivId, selectedCivId: state.selectedCivId,
    grid: {
      cols: g.cols, rows: g.rows,
      owner: b64(g.owner), terrain: b64(g.terrain), resource: b64(g.resource),
      loyalty: b64(g.loyalty), occPhase: b64(g.occPhase), occTimer: b64(g.occTimer),
      penetration: b64(g.penetration), penTarget: b64(g.penTarget),
    },
    civs: state.civs.map(serializeCiv),
    relations: [...state.relations.entries()].map(([k, r]) => ({ k, a: r.a, b: r.b, score: r.score, war: r.war, warSince: r.warSince, warScoreA: r.warScoreA, warScoreB: r.warScoreB, contact: r.contact, docA: r.docA ?? -1, docB: r.docB ?? -1, goal: r.goal || null, goalBy: r.goalBy || null, docASince: r.docASince || 0, docBSince: r.docBSince || 0 })),
    wonders: (state.wonders || []).map(w => ({ ...w })),
    treaties: state.treaties.map(t => ({ ...t })),
    memes: state.memes.map(m => ({ ...m, hosts: [...m.hosts] })),
    figures: state.figures.map(f => ({ ...f })),
    wave: { index: state.wave.index, timer: state.wave.timer, active: state.wave.active },
    cycle: { ...state.cycle },
    issue: state.issue ? { ...state.issue } : null, issueTimer: state.issueTimer,
    globalPressure: state.globalPressure, pressurePhase: state.pressurePhase,
    causality: { points: state.causality.points, rifts: state.causality.rifts.map(r => ({ ...r })), lastSnap: state.causality.lastSnap },
    harmony: { ...state.harmony },
    pressureEverHigh: state.pressureEverHigh,
    lastApocalypse: state.lastApocalypse,
    unified: state.unified, unifiedCivId: state.unifiedCivId,
    victory: state.victory,
    events: state.events.slice(0, CONFIG.performance.maxEvents),
    chronicle: state.chronicle.slice(-900),
    history: state.history.slice(-400),
    stats: { ...state.stats },
    aiBrain: aiBrainSerialize(),
    armies: serializeArmies(),
    provinces: serializeProvinces(),
    // v6：结局纪元 / 参数覆盖表 / AI 运行时
    endings: JSON.parse(JSON.stringify(state.endings || { enabled: true, transcend: true, era: 1, achieved: [] })),
    aiRuntime: { ...(state.aiRuntime || {}) },
  };
}

// ─────────────────────────── 反序列化 ───────────────────────────
export function deserialize(data) {
  if (!data || (data.version !== SAVE_VERSION && data.version !== 5 && data.version !== 4 && data.version !== 3)) throw new Error('存档版本不兼容');
  const gd = data.grid;
  const cellSize = CONFIG.cellSize;
  const grid = {
    cols: gd.cols, rows: gd.rows, cellSize, n: gd.cols * gd.rows,
    w: gd.cols * cellSize, h: gd.rows * cellSize,
    owner: unb64(gd.owner, Int16Array),
    terrain: unb64(gd.terrain, Uint8Array),
    resource: unb64(gd.resource, Uint8Array),
    loyalty: unb64(gd.loyalty, Float32Array),
    occPhase: unb64(gd.occPhase, Uint8Array),
    occTimer: unb64(gd.occTimer, Uint16Array),
    penetration: unb64(gd.penetration, Float32Array),
    penTarget: unb64(gd.penTarget, Int16Array),
    fertility: null, claimable: 0,
  };
  // 高程不在存档内（纯渲染用途）→ 依地形类型合成 + 平滑，保证旧档兼容
  grid.elevation = new Float32Array(grid.n);
  const TERRAIN_E = [0.36, 0.50, 0.64, 0.86, 0.18, 0.74];
  for (let i = 0; i < grid.n; i++) grid.elevation[i] = TERRAIN_E[grid.terrain[i]] + (U.hash(i) - 0.5) * 0.04;
  // 重算肥力
  const TERRAIN_F = [1.0, 0.7, 0.5, 0.2, 0.0, 0.15];
  const RES_F = [0, 0.8, 0.3, 0.25, 0.2];
  grid.fertility = new Float32Array(grid.n);
  for (let i = 0; i < grid.n; i++) {
    grid.fertility[i] = TERRAIN_F[grid.terrain[i]] + RES_F[grid.resource[i] || 0];
    if (grid.terrain[i] !== 4) grid.claimable++;
  }

  // 恢复基础状态
  state.grid = grid;
  state.gameTime = data.gameTime;
  state.seed = data.seed;
  state.mods = data.mods;
  state.raceMods = data.raceMods;
  state.dynamic = data.dynamic;
  state.devRates = data.devRates || { expansion: 5, attackFrequency: 8 };
  state.nextCivId = data.nextCivId;
  state.selectedCivId = data.selectedCivId;
  state.globalPressure = data.globalPressure;
  state.pressurePhase = data.pressurePhase;
  state.causality = {
    points: data.causality.points, snapshots: [],
    rifts: data.causality.rifts.map(r => ({ ...r })), lastSnap: data.causality.lastSnap || 0,
  };
  state.memes = data.memes.map(m => ({ ...m, hosts: new Set(m.hosts) }));
  state.figures = data.figures;
  state.wave = { ...data.wave };
  state.cycle = { ...data.cycle };
  state.issue = data.issue;
  state.issueTimer = data.issueTimer;
  state.harmony = { ...data.harmony };
  state.pressureEverHigh = data.pressureEverHigh ?? false;
  // v6：结局纪元（旧档无此字段 → 默认新纪元状态）
  state.endings = data.endings || { enabled: true, transcend: true, era: 1, achieved: [], lastApocalypse: state.lastApocalypse, lastTranscend: -9999 };
  state.endings.lastApocalypse = state.endings.lastApocalypse ?? data.lastApocalypse ?? -9999;
  state.aiRuntime = data.aiRuntime || {};
  state.unified = data.unified;
  state.unifiedCivId = data.unifiedCivId;
  state.victory = data.victory || null;
  state.events = data.events || [];
  state.chronicle = data.chronicle || [];
  state.history = data.history || [];
  state.stats = data.stats || { born: 0, dead: 0, wars: 0, treaties: 0, battles: 0, fragmented: 0, figures: 0 };

  // 恢复文明
  state.civs = [];
  state.civsMap.clear();
  for (const sc of data.civs) {
    const civ = {
      ...sc,
      territory: [], territorySet: new Set(),
      borderDirty: true, centroidDirty: true, cacheDirty: true, isDeleted: false,
      _border: [], _centroid: { x: 0, y: 0 }, _mods: null, _occPenalty: 1, _avgLoyalty: 0.55,
      ai: { strat: -1, stratSince: 0, lastObs: -1, lastAct: -1, base: null, warLast: null, warBase: null, polLast: null, polBase: null, lastTreatyTry: 0, lastPolicyShift: 0, lastReformTry: 0, lastWonderTry: 0, docLast: null, ...(sc.ai || {}) },
      colonies: sc.colonies || [],
    };
    state.civs.push(civ);
    state.civsMap.set(civ.id, civ);
  }
  for (let i = 0; i < grid.n; i++) {
    const o = grid.owner[i];
    if (o) {
      const c = state.civsMap.get(o);
      if (c) { c.territory.push(i); c.territorySet.add(i); }
      else grid.owner[i] = 0;
    }
  }
  for (const c of state.civs) {
    if (!c.territory.length) c.isDeleted = true;
  }
  state.relations = new Map(data.relations.map(r => [r.k, {
    a: r.a, b: r.b, score: r.score, war: r.war, warSince: r.warSince, warScoreA: r.warScoreA, warScoreB: r.warScoreB, contact: r.contact, lastBattle: -999,
    docA: r.docA ?? -1, docB: r.docB ?? -1, goal: r.goal || null, goalBy: r.goalBy || null, docASince: r.docASince || 0, docBSince: r.docBSince || 0,
  }]));
  state.treaties = data.treaties || [];
  // 伟业（v4；旧档 v3 无此字段 → 空）
  state.wonders = (data.wonders || []).map(w => ({ ...w }));

  // 分层决策系统：恢复 Q 表（旧档无此字段 → 保留启发式先验）
  try { if (data.aiBrain) aiBrainDeserialize(data.aiBrain); } catch (_) { /* 保留先验 */ }
  // v5 集团军：旧档（≤v4）无此字段 → 默认关闭、无军队
  try { deserializeArmies(data.armies || null); } catch (e) { console.warn('军队恢复失败（忽略）：', e); }
  try { deserializeProvinces(data.provinces || null); } catch (e) { console.warn('州府恢复失败（重建）：', e); }

  Bus.emit('worldRebuilt');
  Bus.emit('selectCiv', state.selectedCivId);
  return true;
}

// ─────────────────────────── 槽位管理 ───────────────────────────
function slotKey(n) { return `fourRealms_save_${n}`; }

export function saveToSlot(n) {
  try {
    const data = serialize();
    localStorage.setItem(slotKey(n), JSON.stringify(data));
    return data.meta;
  } catch (e) {
    console.error('存档失败', e);
    addEvent('存档失败：' + (e.name === 'QuotaExceededError' ? '存储空间不足' : '未知错误'), '#e05252', 'disaster', true);
    return null;
  }
}

export function loadFromSlot(n) {
  try {
    const raw = localStorage.getItem(slotKey(n));
    if (!raw) return false;
    const data = JSON.parse(raw);
    deserialize(data);
    return true;
  } catch (e) {
    console.error('读档失败', e);
    addEvent('读档失败：存档损坏或版本不兼容', '#e05252', 'disaster', true);
    return false;
  }
}

export function slotMeta(n) {
  try {
    const raw = localStorage.getItem(slotKey(n));
    if (!raw) return null;
    const data = JSON.parse(raw);
    return { ...data.meta, savedAt: data.savedAt };
  } catch { return null; }
}

export function renderSaveSlots() {
  const box = $('saveSlotsContainer');
  let html = '';
  for (let n = 0; n < SLOTS; n++) {
    const meta = slotMeta(n);
    const title = n === 0 ? '自动存档' : `存档位 ${n}`;
    html += `<div class="save-slot">
      <div class="slot-info">
        <div class="slot-title">${title}${meta ? '' : ' <span class="muted">（空）</span>'}</div>
        ${meta ? `<div class="slot-meta">纪元 ${meta.turn} · 文明 ${meta.civs} · ${meta.top} · ${new Date(meta.savedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</div>` : ''}
      </div>
      <button data-save="${n}">${meta ? '覆盖' : '保存'}</button>
      ${meta ? `<button data-load="${n}" class="accent">读取</button>` : ''}
    </div>`;
  }
  box.innerHTML = html;
}

export function initSaveLoad() {
  Bus.on('openSaveLoad', () => renderSaveSlots());
  $('saveSlotsContainer').addEventListener('click', (e) => {
    const saveBtn = e.target.closest('[data-save]');
    const loadBtn = e.target.closest('[data-load]');
    if (saveBtn) {
      const meta = saveToSlot(+saveBtn.dataset.save);
      if (meta) { addEvent(`已保存至存档位 ${saveBtn.dataset.save}（纪元 ${meta.turn}）`, '#52b788', 'gold', true); renderSaveSlots(); }
    } else if (loadBtn) {
      if (loadFromSlot(+loadBtn.dataset.load)) {
        addEvent('时间线恢复——纪元 ' + state.gameTime, '#52b788', 'gold', true);
        $('saveLoadPanel').style.display = 'none';
      }
    }
  });
}

export function autosaveTick() {
  if (state.gameTime - state.lastAutosave >= CONFIG.autosaveInterval && state.gameTime > 0) {
    state.lastAutosave = state.gameTime;
    const meta = saveToSlot(0);
    if (meta) addEvent(`自动存档（纪元 ${meta.turn}）`, '#7a828c', 'civ');
  }
}
