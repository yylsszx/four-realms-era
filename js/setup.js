// ═══════════════════════════════════════════════════════════
// setup.js — 开局设置 / 种族模组校验 / 世界预设 / 启动
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, Bus, addEvent } from './core.js';
import { buildWorld, nearestCivDist } from './world.js';
import { createCiv, spawnRandomCiv } from './civs.js';
import { renderSaveSlots, saveToSlot } from './saveload.js';
import { workshopEnabledCivMods } from './workshop.js';

let $ = (id) => document.getElementById(id);

export const DEFAULT_MOD_JSON = JSON.stringify({
  human: { stability: 1.2, growthRate: 1.1, military: 1.0, diplomacy: 1.2, assimilationPower: 0.9, mobility: 1.0, tradeBonus: 1.1, colonyChance: 0.015, aggression: 0.5, resilience: 1.2, adaptability: 1.1 },
  calamity: { stability: 0.8, growthRate: 1.3, military: 1.4, diplomacy: 0.7, assimilationPower: 0.7, mobility: 1.1, tradeBonus: 0.8, colonyChance: 0.008, aggression: 1.0, resilience: 1.0, adaptability: 0.9 },
  nether: { stability: 0.9, growthRate: 1.2, military: 1.1, diplomacy: 0.8, assimilationPower: 1.1, mobility: 1.2, tradeBonus: 0.9, colonyChance: 0.01, aggression: 0.8, resilience: 0.9, adaptability: 1.4 },
  end: { stability: 1.3, growthRate: 0.9, military: 1.0, diplomacy: 1.3, assimilationPower: 0.8, mobility: 0.8, tradeBonus: 1.3, colonyChance: 0.012, aggression: 0.3, resilience: 1.4, adaptability: 1.3 },
}, null, 1);

export function initSetup(onStart) {
  $('modText').value = DEFAULT_MOD_JSON;
  $('setupSeed').value = String(Math.floor(Math.random() * 999999));
  $('randomSeedBtn').addEventListener('click', () => {
    $('setupSeed').value = String(Math.floor(Math.random() * 999999));
  });

  // 数值显示
  const bindRange = (id, valId) => {
    $(id).addEventListener('input', (e) => { $(valId).textContent = (+e.target.value).toFixed(1); });
  };
  bindRange('setupResourceRichness', 'setupResourceRichnessVal');
  bindRange('setupEventFrequency', 'setupEventFrequencyVal');
  bindRange('setupTerrain', 'setupTerrainVal');

  // 世界预设
  const PRESETS = {
    classic: { width: 1200, height: 800, civs: 5, richness: 1.0, freq: 1.0, terrain: 0.6 },
    chaos: { width: 1600, height: 1000, civs: 12, richness: 1.3, freq: 1.6, terrain: 0.8 },
    peace: { width: 1200, height: 800, civs: 4, richness: 1.6, freq: 0.6, terrain: 0.4 },
    darkforest: { width: 1400, height: 900, civs: 8, richness: 0.7, freq: 1.2, terrain: 0.95 },
  };
  document.querySelectorAll('.preset-chip, .preset-card').forEach(chip => {
    chip.addEventListener('click', () => {
      const p = PRESETS[chip.dataset.preset];
      $('setupWorldWidth').value = p.width;
      $('setupWorldHeight').value = p.height;
      $('setupInitialCivs').value = p.civs;
      $('setupResourceRichness').value = p.richness;
      $('setupResourceRichnessVal').textContent = p.richness.toFixed(1);
      $('setupEventFrequency').value = p.freq;
      $('setupEventFrequencyVal').textContent = p.freq.toFixed(1);
      $('setupTerrain').value = p.terrain;
      $('setupTerrainVal').textContent = p.terrain.toFixed(2);
      $('setupSeed').value = String(Math.floor(Math.random() * 999999));
    });
  });

  // 模组实时校验
  $('modText').addEventListener('input', () => validateMods(false));

  $('startGameBtn').addEventListener('click', () => {
    const result = validateMods(true);
    if (!result.ok) {
      $('setupError').style.display = 'block';
      $('setupError').textContent = result.error;
      return;
    }
    const opts = {
      width: U.clamp(+$('setupWorldWidth').value || 1200, 600, 2400),
      height: U.clamp(+$('setupWorldHeight').value || 800, 400, 1600),
      initialCivs: U.clamp(Math.floor(+$('setupInitialCivs').value || 5), 1, 20),
      richness: U.clamp(+$('setupResourceRichness').value || 1, 0.5, 2),
      eventFrequency: U.clamp(+$('setupEventFrequency').value || 1, 0.5, 2),
      terrain: U.clamp(+$('setupTerrain').value || 0.6, 0.3, 1),
      seed: parseSeed($('setupSeed').value),
      raceMods: result.mods,
    };
    onStart(opts);
  });
}

function parseSeed(s) {
  s = String(s || '').trim();
  if (!s) return Math.floor(Math.random() * 999999);
  if (/^\d+$/.test(s)) return +s;
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h;
}

// 种族模组校验：缺字段自动补全（修复原版“必须包含所有字段”的硬性失败）
function validateMods(showError) {
  const hint = $('modHint');
  try {
    const raw = $('modText').value.trim();
    if (!raw) {
      hint.textContent = '提示：留空则使用默认种族数值。缺失字段将自动以默认值补全。';
      hint.className = 'mod-hint';
      return { ok: true, mods: null };
    }
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('顶层必须是对象 {}');
    const merged = {};
    let missing = [];
    for (const race of CONFIG.races) {
      const src = parsed[race];
      merged[race] = { ...CONFIG.raceTraits[race] };
      if (!src) { missing.push(race); continue; }
      if (typeof src !== 'object') throw new Error(`${race} 的值必须是对象`);
      for (const [k, v] of Object.entries(src)) {
        if (typeof v === 'number' && isFinite(v)) {
          merged[race][k] = v;
        } else if (typeof v === 'object' && !Array.isArray(v)) {
          // defense: { base, recovery } 之类的嵌套
          for (const [k2, v2] of Object.entries(v)) if (typeof v2 === 'number') merged[race][k + '.' + k2 === 'defense.base' ? 'defenseBase' : k2 === 'recovery' && k === 'defense' ? 'defenseRecovery' : k2] = v2;
        }
      }
    }
    // 数值安全裁剪
    for (const race of CONFIG.races) {
      const m = merged[race];
      m.stability = U.clamp(m.stability, 0.1, 3);
      m.growthRate = U.clamp(m.growthRate, 0.1, 3);
      m.military = U.clamp(m.military, 0.1, 3);
      m.aggression = U.clamp(m.aggression, 0, 2);
      m.colonyChance = U.clamp(m.colonyChance, 0, 0.1);
    }
    hint.textContent = missing.length ? `已补全未提供的种族：${missing.map(r => CONFIG.raceNames[r]).join('、')}` : '模组校验通过 ✓';
    hint.className = 'mod-hint ok';
    return { ok: true, mods: merged };
  } catch (e) {
    hint.textContent = 'JSON 解析错误：' + e.message;
    hint.className = 'mod-hint err';
    return { ok: false, error: '种族模组 JSON 无效：' + e.message };
  }
}

// ─────────────────────────── 启动新世界 ───────────────────────────
export function startNewGame(opts) {
  // 重置状态
  resetState();
  state.seed = opts.seed;
  state.mods.resourceRichness = opts.richness;
  state.mods.eventFrequency = opts.eventFrequency;
  state.raceMods = opts.raceMods;

  buildWorld(opts.width, opts.height, opts.seed, opts.terrain, opts.richness);

  // 初始文明
  for (let i = 0; i < opts.initialCivs; i++) spawnRandomCiv();
  // ── 创造工坊（v5）：启用的文明 mod 注入开局 ──
  if (typeof workshopEnabledCivMods === 'function') {
    for (const mod of workshopEnabledCivMods()) {
      spawnWorkshopCiv(mod);
    }
  }
  if (!state.civs.length) { // 兜底
    createCiv({ cellIdx: findAnyFree() });
  }

  state.phase = 'running';
  Bus.emit('gameStarted', opts);
  return true;
}

function findAnyFree() {
  const g = state.grid;
  for (let i = 0; i < g.n; i++) if (g.terrain[i] !== 4 && g.owner[i] === 0) return i;
  return 0;
}

// 工坊文明落地：随机空地 + 自定义名/种族/政体/颜色/特性（v5）
function spawnWorkshopCiv(mod) {
  const tries = 40;
  let spot = -1;
  for (let t = 0; t < tries; t++) {
    const cx = 2 + Math.floor(Math.random() * (state.grid.cols - 4));
    const cy = 2 + Math.floor(Math.random() * (state.grid.rows - 4));
    const i = cy * state.grid.cols + cx;
    if (state.grid.terrain[i] === 4 || state.grid.owner[i] !== 0) continue;
    if (nearestCivDist(i) < 5) continue;
    spot = i; break;
  }
  if (spot < 0) spot = findAnyFree();
  const civ = createCiv({
    cellIdx: spot,
    race: mod.race,
    ideology: mod.ideology,
    name: mod.name,
    color: mod.color,
  });
  if (civ) {
    civ.workshopMods = { ...(mod.traits || {}) };
    civ._fromWorkshop = mod.id;
    Bus.emit('civBorn', civ);
    addEvent(`工坊文明「${civ.name}」降临四界`, mod.color || '#d4a843', 'gold', true);
  }
  return civ;
}

export function resetState() {
  const dyn = state.dynamic;
  state.gameTime = 0;
  state.armies = [];                                   // v5 集团军随世界重置
  state.armySystem = { enabled: false, nextId: 1 };
  state.commandMode = null;
  state.civs = [];
  state.civsMap.clear();
  state.nextCivId = 1;
  state.raceColorSeq = {};          // 种族配色序列（每局重新展开）
  state.relations = new Map();
  state.treaties = [];
  state.events = [];
  state.chronicle = [];
  state.chronicleFilter = 'all';
  state.history = [];
  state.globalPressure = 1800;
  state.pressurePhase = 'stable';
  state.causality = { points: 12, snapshots: [], rifts: [], lastSnap: 0 };
  state.memes = [];
  state.figures = [];
  state.wonders = [];           // 伟业工程（v4）
  state.wave = { index: -1, timer: CONFIG.techWaveConfig.waveInterval, active: false };
  state.cycle = { phase: 'prosperity', timer: 0, bubble: 0 };
  state.issue = null;
  state.issueTimer = CONFIG.globalIssueConfig.issueInterval;
  state.victory = null;
  state.unified = false;
  state.unifiedCivId = null;
  state.harmony = { counter: 0, achieved: false };
  state.pressureEverHigh = false;
  state.lastApocalypse = -9999;
  state.dominant = { civId: null, boost: 1.0, lastCheck: 0 };
  state.selectedCivId = null;
  state.stats = { born: 0, dead: 0, wars: 0, treaties: 0, battles: 0, fragmented: 0, figures: 0, wonders: 0 };
  state.lastAutosave = 0;
  state.toastQueue.length = 0;
  state.tradeRoutes = [];
  document.getElementById('eventEntries').innerHTML = '';
}
