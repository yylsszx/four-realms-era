// ═══════════════════════════════════════════════════════════
// tools.js — 天机阁 / 动态调节器 / 文明行动
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, rng, addEvent, chronicle, Bus, defaultDynamic } from './core.js';
import { createCiv, killCiv, spawnFigure, foundColony, applyReform, civStrength, borderCells } from './civs.js';
import { addTreaty, makePeace, relOf } from './diplomacy.js';
import { borderRebellion } from './loyalty.js';
import { causalityAction, triggerWave, triggerIssue } from './global.js';
import { randomEmptyCell, setOwner, nearestCivDist, cellX, cellY } from './world.js';
import { startWonder, boostWonders, pickWonderFor } from './wonders.js';
import { AI, AI_BACKEND_NAMES } from './ai.js';
import { Neural } from './ai_neural.js';
import { setArmySystem } from './armies.js';
import { NameNeural } from './name_neural.js';
import { refreshCivPanel } from './ui.js';

let $ = (id) => document.getElementById(id);

export function initTools() {
  initPanelToggles();
  initDevTools();
  initDynamicControls();
  initAIBackendControls();
  initPlayerActions();
  initExperimentToggles();
  initWorkshopEntry();
}

// ─────────────────────────── 面板开关 ───────────────────────────
function initPanelToggles() {
  const toggle = (btnId, panelId, onOpen) => {
    $(btnId).addEventListener('click', () => {
      const panel = $(panelId);
      const show = panel.style.display !== 'block';
      panel.style.display = show ? 'block' : 'none';
      if (show && onOpen) onOpen();
    });
  };
  toggle('devModeBtn', 'devTools', () => { refreshTargets(); buildCrisisMultiSelect(); });
  toggle('dynamicControlsBtn', 'dynamicControls');
  toggle('playerActionBtn', 'playerActionPanel', () => { refreshPlayerActionSelect(); });
  toggle('saveLoadBtn', 'saveLoadPanel', () => { Bus.emit('openSaveLoad'); });
  $('closeDevTools').addEventListener('click', () => $('devTools').style.display = 'none');
  $('closeDynamicControls').addEventListener('click', () => $('dynamicControls').style.display = 'none');
  $('closePlayerAction').addEventListener('click', () => $('playerActionPanel').style.display = 'none');
  $('closeSaveLoad').addEventListener('click', () => $('saveLoadPanel').style.display = 'none');

  // 文明增减时保持下拉列表新鲜（避免指向已消亡文明）
  Bus.on('civBorn', () => { if ($('devTools').style.display === 'block') refreshTargets(); if ($('playerActionPanel').style.display === 'block') refreshPlayerActionSelect(); });
  Bus.on('civDied', () => { if ($('devTools').style.display === 'block') refreshTargets(); if ($('playerActionPanel').style.display === 'block') refreshPlayerActionSelect(); });

  // 显像管开关
  $('scanlineBtn').classList.add('on');
  $('scanlineBtn').addEventListener('click', () => {
    $('crtEffect').classList.toggle('off');
    $('scanlineBtn').classList.toggle('on');
  });
}

// ─────────────────────────── 目标下拉 ───────────────────────────
function civOptions(selectedId = null) {
  return state.civs.filter(c => !c.isDeleted).map(c =>
    `<option value="${c.id}" ${c.id === selectedId ? 'selected' : ''}>${U.esc(c.name)}（${CONFIG.raceNames[c.race]}·${c.territory.length}格）</option>`).join('');
}

function refreshTargets() {
  const a = $('targetCivSelect'), b = $('targetCivSelect2');
  const selA = +a.value, selB = +b.value;
  a.innerHTML = civOptions(selA);
  b.innerHTML = civOptions(selB);
  if (!state.civs.length) return;
  if (!a.value) a.selectedIndex = 0;
  if (!b.value || +b.value === +a.value) b.selectedIndex = Math.min(1, b.options.length - 1);
}

const targetA = () => state.civsMap.get(+$('targetCivSelect').value) || null;
const targetB = () => state.civsMap.get(+$('targetCivSelect2').value) || null;

function buildCrisisMultiSelect() {
  const box = $('crisisMultiSelect');
  box.innerHTML = state.civs.filter(c => !c.isDeleted).map(c =>
    `<label><input type="checkbox" value="${c.id}"> ${U.esc(c.name)}</label>`).join('') || '<span class="muted">无文明</span>';
}

// ─────────────────────────── 实验特性开关（v5） ───────────────────────────
const DEV_PREFS_KEY = 'fourRealms_devPrefs';

function loadDevPrefs() {
  try { return JSON.parse(localStorage.getItem(DEV_PREFS_KEY)) || {}; } catch { return {}; }
}
function saveDevPrefs(prefs) {
  try { localStorage.setItem(DEV_PREFS_KEY, JSON.stringify(prefs)); } catch { /* 隐私模式等 */ }
}

function refreshNamingStatus() {
  const el = $('nnNamingStatus');
  if (!el) return;
  if (NameNeural.ready) {
    el.textContent = `命名引擎：${NameNeural.info.version} 已就绪 · ${NameNeural.info.params.toLocaleString()} 参数 · 词表 ${NameNeural.vocab.length} 字`;
  } else if (NameNeural.status === 'failed') {
    el.textContent = `命名引擎：加载失败（${NameNeural.failReason}）→ 旧词池直取`;
  } else {
    el.textContent = '命名引擎：加载中…';
  }
}

function initExperimentToggles() {
  const prefs = loadDevPrefs();
  const armyTgl = $('armySystemToggle'), nnTgl = $('nnNamingToggle');

  // 可视军队系统
  armyTgl.checked = !!state.armySystem?.enabled || !!prefs.armySystem;
  armyTgl.addEventListener('change', () => {
    setArmySystem(armyTgl.checked);
    saveDevPrefs({ ...loadDevPrefs(), armySystem: armyTgl.checked });
  });
  // 新世界自动应用偏好（armies.js 监听 gameStarted）→ 双向同步勾选框
  Bus.on('armySystemToggled', (on) => { armyTgl.checked = on; try { refreshCivPanel(true); } catch (_) {} });

  // 神经国名引擎
  nnTgl.checked = prefs.nnNaming !== false;
  state.nnNaming = nnTgl.checked;
  nnTgl.addEventListener('change', () => {
    state.nnNaming = nnTgl.checked;
    saveDevPrefs({ ...loadDevPrefs(), nnNaming: nnTgl.checked });
    addEvent(nnTgl.checked ? '命名之道重归玄机（神经引擎）' : '命名之道复归古法（词池直取）', '#d4a843', 'civ');
  });
  refreshNamingStatus();
  Bus.on('nnNamingReady', refreshNamingStatus);
}

// ── 工坊入口（游戏内按钮；开局页按钮由 main.js boot 挂接） ──
function initWorkshopEntry() {
  $('workshopBtn')?.addEventListener('click', () => {
    import('./workshop.js').then(m => m.openWorkshop()).catch(e => {
      console.warn('工坊打开失败', e);
      addEvent('工坊暂不可用', '#e05252', 'civ');
    });
  });
}

// ─────────────────────────── 天机阁 ───────────────────────────
function initDevTools() {
  $('spawnCiv').addEventListener('click', () => {
    const cell = randomEmptyCell(4);
    if (cell < 0) { addEvent('四界已无立锥之地', '#888', 'civ'); return; }
    const civ = createCiv({ cellIdx: cell });
    if (civ) {
      addEvent(`天机阁降下新文明：${civ.name}`, '#d4a843', 'gold', true);
      chronicle(`天机创造「${civ.name}」`, '#d4a843', 'gold');
      refreshTargets();
    }
  });

  $('weakenCiv').addEventListener('click', () => {
    const civ = targetA();
    if (!civ) return;
    const pct = (+$('weakenPercent').value) / 100;
    civ.military.power *= 1 - pct;
    civ.population *= 1 - pct * 0.7;
    civ.resources.food *= 1 - pct; civ.resources.materials *= 1 - pct; civ.resources.energy *= 1 - pct;
    civ.economy.stability = Math.max(0.02, civ.economy.stability - pct * 0.3);
    addEvent(`天罚降临：${civ.name} 削弱 ${Math.round(pct * 100)}%`, '#e05252', 'disaster', true);
  });
  $('weakenPercent').addEventListener('input', (e) => $('weakenPercentValue').textContent = e.target.value + '%');

  $('triggerCrisis').addEventListener('click', () => {
    if (!state.civs.length) return;
    const civ = rng.pick(state.civs.filter(c => !c.isDeleted));
    if (civ) economyCrisis(civ, '遭遇天灾');
  });

  $('triggerRebellion').addEventListener('click', () => {
    const civ = targetA();
    if (!civ) return;
    addEvent(`天机阁煽动 ${civ.name} 的叛军`, '#ff8844', 'disaster', true);
    borderRebellion(civ);
    borderRebellion(civ);
  });

  $('wipeCiv').addEventListener('click', () => {
    const civ = targetA();
    if (!civ) return;
    addEvent(`天机阁抹除 ${civ.name}`, '#ff2222', 'disaster', true);
    killCiv(civ, '遭天罚抹除');
    refreshTargets();
  });

  $('boostCiv').addEventListener('click', () => {
    const civ = targetA();
    if (!civ) return;
    civ.resources.food += 120; civ.resources.materials += 120; civ.resources.energy += 90; civ.resources.techRes += 40;
    civ.economy.stability = Math.min(0.95, civ.economy.stability + 0.2);
    civ.military.power *= 1.25;
    civ.buffs.push({ kind: 'economy', value: 0.2, expires: state.gameTime + 200 });
    addEvent(`天机阁赐福 ${civ.name}，五谷丰登`, '#d4a843', 'gold', true);
  });

  $('forceExpansion').addEventListener('click', () => {
    const civ = targetA();
    if (!civ) return;
    let moved = 0;
    const border = borderCells(civ);
    for (let step = 0; step < 12 && border.length; step++) {
      const i = border[rng.int(0, border.length - 1)];
      const g = state.grid, cx = cellX(i), cy = cellY(i);
      const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]].sort(() => rng.next() - 0.5);
      for (const [dx, dy] of dirs) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
        const ni = ny * g.cols + nx;
        if (g.owner[ni] === 0 && g.terrain[ni] !== 4) { setOwner(ni, civ.id); moved++; break; }
      }
    }
    addEvent(`天机阁敕令 ${civ.name} 疆域拓张 ${moved} 格`, '#d4a843', 'gold', true);
  });

  $('forceColonization').addEventListener('click', () => {
    const civ = targetA();
    if (!civ) return;
    civ.colonyCooldown = 0;
    const col = foundColony(civ);
    if (!col) addEvent(`${civ.name} 无处可殖民`, '#888', 'civ');
  });

  $('forceMigration').addEventListener('click', () => {
    const civ = targetA();
    if (!civ) return;
    migrateCiv(civ);
  });

  $('forceUnification').addEventListener('click', () => {
    const civ = targetA();
    if (!civ) return;
    let count = 0;
    for (const o of state.civs) {
      if (o.id === civ.id || o.isDeleted) continue;
      o.overlord = civ.id;
      o.military.power *= 0.8;
      count++;
    }
    addEvent(`天下归一：${count} 国向 ${civ.name} 称臣`, '#d4a843', 'gold', true);
    chronicle(`${civ.name} 受万邦朝贺，一统四界`, '#d4a843', 'gold');
  });

  $('proposeTreatyBtn').addEventListener('click', () => {
    const a = targetA(), b = targetB();
    if (!a || !b || a.id === b.id) return;
    const type = $('treatyTypeSelect').value;
    const t = addTreaty(a.id, b.id, type, true);
    if (t) addEvent(`天机阁见证：${a.name} 与 ${b.name} 缔结【${CONFIG.treatyNames[type]}】`, '#5fa8d3', 'diplo', true);
  });

  $('triggerGenocideBtn').addEventListener('click', () => {
    const a = targetA(), b = targetB();
    if (!a || !b || a.race === b.race) { addEvent('需选择不同种族的两个文明', '#888', 'civ'); return; }
    Bus.emit('genocide', { aggressor: a, victimRace: b.race });
    a.racePolicy[b.race] = 'exterminate';
  });

  $('toggleAssimilationBtn').addEventListener('click', () => {
    const civ = targetA();
    if (!civ) return;
    civ.forcedAssimilation = !civ.forcedAssimilation;
    addEvent(`${civ.name} ${civ.forcedAssimilation ? '开启' : '关闭'}强制同化`, '#c8a2c8', 'civ', true);
  });

  $('spawnFigureBtn').addEventListener('click', () => {
    const civ = targetA();
    if (!civ) return;
    const f = spawnFigure(civ.id);
    if (!f) addEvent(`${civ.name} 贤才已足，伟人不再降临`, '#888', 'civ');
  });

  $('triggerWaveBtn').addEventListener('click', () => triggerWave());
  $('triggerIssueBtn').addEventListener('click', () => { if (!state.issue) triggerIssue(); });
  $('endAllWarsBtn').addEventListener('click', () => {
    let n = 0;
    for (const [, r] of [...state.relations]) {
      if (r.war) { makePeace(r.a, r.b); n++; }
    }
    addEvent(n ? `天机阁敕令止戈，${n} 场战争平息` : '四海本无战事', '#52b788', 'gold', true);
  });

  // ── v4：强制和谈（带条款） / 天启伟业 / 催化伟业 ──
  $('forcePeaceTermsBtn').addEventListener('click', () => {
    const a = targetA(), b = targetB();
    if (!a || !b) { addEvent('请先选定目标文明 A 与 B', '#888', 'civ'); return; }
    const r = relOf(a.id, b.id);
    if (!r.war) { addEvent(`${a.name} 与 ${b.name} 并未交战`, '#888', 'civ'); return; }
    makePeace(a.id, b.id, 'auto');
  });
  $('startWonderBtn').addEventListener('click', () => {
    const civ = targetA();
    if (!civ) return;
    if ((state.wonders || []).some(w => w.owner === civ.id)) { addEvent(`${civ.name} 已有伟业在身`, '#888', 'civ'); return; }
    const def = pickWonderFor(civ);
    const w = def ? startWonder(civ, def.key, { force: true }) : null;
    if (!w) addEvent(`${civ.name} 暂无适宜启动的伟业（名额被占或时代不足）`, '#888', 'civ');
  });
  $('boostWonderBtn').addEventListener('click', () => {
    if (state.causality.points < 8) { addEvent('因果点不足（需 8✦）', '#888', 'civ'); return; }
    const civ = targetA();
    if (!civ) return;
    const n = boostWonders(civ, 90);
    if (n > 0) {
      state.causality.points -= 8;
      addEvent(`天机阁神力灌注：${civ.name} 的 ${n} 项伟业工程突飞猛进`, '#d4a843', 'gold', true);
    } else addEvent(`${civ.name} 没有在建的伟业`, '#888', 'civ');
  });
  $('paradoxPurgeBtn').addEventListener('click', () => causalityAction('purge'));
  $('causalityRevertBtn').addEventListener('click', () => causalityAction('revert'));
  $('causalityEraseBtn').addEventListener('click', () => causalityAction('erase', targetA()?.id));
  $('causalityReformBtn').addEventListener('click', () => {
    const civ = targetA();
    if (!civ) return;
    if (state.causality.points >= CONFIG.causality.reformCost) causalityAction('reform', civ.id);
    else applyReform(civ, false);
  });
  $('causalityTechBtn').addEventListener('click', () => causalityAction('tech', targetA()?.id));

  $('expansionRate').addEventListener('input', (e) => {
    state.devRates.expansion = +e.target.value;
    $('expansionRateValue').textContent = e.target.value;
  });
  $('attackFrequency').addEventListener('input', (e) => {
    state.devRates.attackFrequency = +e.target.value;
    $('attackFrequencyValue').textContent = e.target.value;
  });

  $('applyCrisisBtn').addEventListener('click', () => {
    const ids = [...$('crisisMultiSelect').querySelectorAll('input:checked')].map(i => +i.value);
    if (!ids.length) { addEvent('请先勾选目标文明', '#888', 'civ'); return; }
    for (const id of ids) {
      const civ = state.civsMap.get(id);
      if (civ) economyCrisis(civ, '被定向施以经济危机');
    }
    addEvent(`定向经济危机降临 ${ids.length} 国`, '#e0a052', 'disaster', true);
  });
}

function economyCrisis(civ, reason) {
  civ.resources.food *= 0.5; civ.resources.materials *= 0.4; civ.resources.energy *= 0.5;
  civ.economy.stability = Math.max(0.02, civ.economy.stability - 0.18);
  civ.economy.happiness = Math.max(0.05, civ.economy.happiness - 0.15);
  addEvent(`${civ.name} ${reason}，经济重创`, '#e0a052', 'disaster');
}

// 强制迁移：寻找沃土，举国搬迁
function migrateCiv(civ) {
  const g = state.grid;
  if (civ.territory.length < 2) return;
  let best = -1, bestScore = -1;
  for (let t = 0; t < 120; t++) {
    const i = randomEmptyCell(5);
    if (i < 0) break;
    let score = g.fertility[i] * 2 - nearestCivDist(i) * 0.1;
    if (score > bestScore) { bestScore = score; best = i; }
  }
  if (best < 0) { addEvent('无处可迁', '#888', 'civ'); return; }
  // 释放旧土，在新地重建
  const size = civ.territory.length;
  const oldCells = [...civ.territory];
  for (const i of oldCells) setOwner(i, 0);
  setOwner(best, civ.id);
  // 围绕新点扩张
  let placed = 1;
  const queue = [best];
  while (queue.length && placed < size) {
    const cur = queue.shift();
    const cx = cellX(cur), cy = cellY(cur);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      const ni = ny * g.cols + nx;
      if (g.owner[ni] === 0 && g.terrain[ni] !== 4) {
        setOwner(ni, civ.id);
        queue.push(ni);
        placed++;
        if (placed >= size) break;
      }
    }
  }
  civ.capital = { idx: best, x: cellX(best), y: cellY(best) };
  civ.borderDirty = true; civ.centroidDirty = true; civ.cacheDirty = true;
  civ.economy.stability = Math.max(0.05, civ.economy.stability - 0.12);
  addEvent(`${civ.name} 举国迁徙至新家园`, '#ff9800', 'civ', true);
  chronicle(`「${civ.name}」举国大迁徙`, '#ff9800', 'civ');
}

// ─────────────────────────── 动态调节器 ───────────────────────────
const DYN_BINDINGS = [
  ['expansionControl', 'expansion', 'expansionValue', 2],
  ['expansionFreqControl', 'expansionFrequency', 'expansionFreqValue', 2],
  ['expansionSpeedControl', 'expansionSpeed', 'expansionSpeedValue', 2],
  ['militaryResponseControl', 'militaryResponse', 'militaryResponseValue', 2],
  ['militaryGrowthControl', 'militaryGrowth', 'militaryGrowthValue', 2],
  ['economyGrowthControl', 'economyGrowth', 'economyGrowthValue', 2],
  ['strengthGrowthControl', 'strengthGrowth', 'strengthGrowthValue', 2],
  ['wisdomGrowthControl', 'wisdomGrowth', 'wisdomGrowthValue', 2],
  ['civLimitControl', 'civLimit', 'civLimitValue', 0],
  ['spawnRateControl', 'spawnRate', 'spawnRateValue', 2],
  ['stabilityMinControl', 'stabilityMin', 'stabilityMinValue', 2],
  ['stabilityMaxControl', 'stabilityMax', 'stabilityMaxValue', 2],
  ['economyWeightControl', 'warFactors.economy', 'economyWeightValue', 2],
  ['militaryWeightControl', 'warFactors.military', 'militaryWeightValue', 2],
  ['stabilityWeightControl', 'warFactors.stability', 'stabilityWeightValue', 2],
  ['cultureWeightControl', 'warFactors.culture', 'cultureWeightValue', 2],
  ['cohesionWeightControl', 'warFactors.cohesion', 'cohesionWeightValue', 2],
  ['techWeightControl', 'warFactors.technology', 'techWeightValue', 2],
];

function setDyn(path, value) {
  const parts = path.split('.');
  let obj = state.dynamic;
  for (let k = 0; k < parts.length - 1; k++) obj = obj[parts[k]];
  obj[parts[parts.length - 1]] = value;
}

function initDynamicControls() {
  for (const [inputId, path, valueId, digits] of DYN_BINDINGS) {
    const input = $(inputId), valueEl = $(valueId);
    if (!input) continue;
    input.addEventListener('input', () => {
      const v = +input.value;
      setDyn(path, v);
      valueEl.textContent = v.toFixed(digits);
    });
  }
  // 预设
  const PRESETS = {
    presetBalanced: () => defaultDynamic(),
    presetAggressive: () => ({ ...defaultDynamic(), expansion: 2.2, expansionFrequency: 2.0, militaryResponse: 2.2, militaryGrowth: 2.0, spawnRate: 1.5, warFactors: { ...defaultDynamic().warFactors, military: 0.4, stability: 0.05, technology: 0.15 } }),
    presetDefensive: () => ({ ...defaultDynamic(), expansion: 0.6, militaryResponse: 0.5, militaryGrowth: 1.6, economyGrowth: 1.3, stabilityMin: 0.25, stabilityMax: 0.98, warFactors: { ...defaultDynamic().warFactors, military: 0.15, stability: 0.3, economy: 0.25 } }),
    presetUnification: () => ({ ...defaultDynamic(), expansion: 2.5, expansionFrequency: 2.2, expansionSpeed: 2.5, militaryResponse: 2.0, civLimit: 5, spawnRate: 0.2, stabilityMin: 0.3 }),
    presetChaos: () => ({ ...defaultDynamic(), expansion: 2.8, militaryResponse: 3.0, stabilityMin: 0.03, stabilityMax: 0.6, civLimit: 30, spawnRate: 3.5, warFactors: { ...defaultDynamic().warFactors, military: 0.45, cohesion: 0.03, culture: 0.03 } }),
    presetStagnation: () => ({ ...defaultDynamic(), expansion: 0.2, expansionFrequency: 0.3, economyGrowth: 0.4, strengthGrowth: 0.4, wisdomGrowth: 0.4, militaryResponse: 0.3, spawnRate: 0 }),
    presetReset: () => defaultDynamic(),
  };
  for (const [btn, fn] of Object.entries(PRESETS)) {
    $(btn).addEventListener('click', () => {
      state.dynamic = fn();
      syncDynSliders();
      addEvent('四界法则已被改写', '#d4a843', 'gold');
    });
  }
  syncDynSliders();
}

function syncDynSliders() {
  for (const [inputId, path, valueId, digits] of DYN_BINDINGS) {
    const input = $(inputId), valueEl = $(valueId);
    if (!input) continue;
    const parts = path.split('.');
    let v = state.dynamic;
    for (const p of parts) v = v[p];
    input.value = v;
    valueEl.textContent = (+v).toFixed(digits);
  }
}

// ─────────────────────────── 文明行动 ───────────────────────────
const ACTIONS = [
  { key: 'aid', name: '经济援助', cost: 4, cd: 60, desc: '粮秣物料大增（+20% 产出，200回）' },
  { key: 'gift', name: '科技赠礼', cost: 5, cd: 60, desc: '科技 +12，科研 +30%（120回）' },
  { key: 'calm', name: '稳定民心', cost: 4, cd: 60, desc: '忠诚与稳定大幅回升' },
  { key: 'deter', name: '军事威慑', cost: 5, cd: 60, desc: '军力 +30%，敌国忌惮' },
  { key: 'mediate', name: '外交斡旋', cost: 6, cd: 80, desc: '与所有文明邦交 +15' },
  { key: 'summon', name: '天降伟人', cost: 8, cd: 120, desc: '召唤一位伟人辅佐' },
  { key: 'incite', name: '煽动叛乱', cost: 6, cd: 80, desc: '压低目标忠诚，动荡滋生' },
  { key: 'peace', name: '呼吁和平', cost: 6, cd: 60, desc: '终结目标的所有战争' },
  { key: 'blaze', name: '星火燎原', cost: 3, cd: 90, desc: '扩张欲望高涨（150回）' },
];
const actionCooldowns = {};

// ─────────────────────────── 决策 AI 后端选择 ───────────────────────────
function refreshAIBackendUI() {
  const nameEl = $('aiBackendName'), statusEl = $('aiBackendStatus'), infoEl = $('aiBackendInfo');
  if (!nameEl) return;
  const active = AI.active;
  nameEl.textContent = AI_BACKEND_NAMES[AI.backend] || AI.backend;
  statusEl.textContent = active === AI.backend ? '生效中' : '已回落 Q 表';
  const btns = { qtable: $('aiBackendQtable'), neural: $('aiBackendNeural'), hybrid: $('aiBackendHybrid') };
  for (const [k, b] of Object.entries(btns)) if (b) b.classList.toggle('active', AI.backend === k);
  if (infoEl) {
    if (Neural.ready) {
      const agree = Neural.manifest?.valAgreement || {};
      infoEl.textContent = `神经网络：${Neural.info.version} 已加载 · ${Neural.info.params.toLocaleString()} 参数 · ` +
        `JS↔PyTorch 校验通过（宏观一致率 ${Math.round((agree.macro || 0) * 100)}%）`;
    } else if (Neural.status === 'failed') {
      infoEl.textContent = `神经网络：加载失败（${Neural.failReason}），Q 表后端兜底`;
    } else {
      infoEl.textContent = '神经网络：加载中…';
    }
  }
}

function initAIBackendControls() {
  const pick = (btnId, backend) => {
    $(btnId).addEventListener('click', () => {
      AI.setBackend(backend);
      addEvent(`决策 AI 切换为【${AI_BACKEND_NAMES[backend]}】`, '#d4a843', 'civ', true);
      refreshAIBackendUI();
    });
  };
  pick('aiBackendQtable', 'qtable');
  pick('aiBackendNeural', 'neural');
  pick('aiBackendHybrid', 'hybrid');
  refreshAIBackendUI();
  // 模型异步加载完成 / 用户切换后端 → 刷新显示
  Bus.on('aiBackend', refreshAIBackendUI);
}

function refreshPlayerActionSelect() {
  const sel = $('playerActionSelect');
  sel.innerHTML = civOptions(state.playerActionCiv);
  if (!state.playerActionCiv) state.playerActionCiv = +sel.value || null;
  renderPlayerActions();
}

function initPlayerActions() {
  $('playerActionSelect').addEventListener('change', (e) => {
    state.playerActionCiv = +e.target.value;
    renderPlayerActions();
  });
  $('playerActionContent').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    doPlayerAction(btn.dataset.action);
  });
}

function renderPlayerActions() {
  const civ = state.playerActionCiv ? state.civsMap.get(state.playerActionCiv) : null;
  $('playerActionCivName').textContent = civ ? civ.name : '—';
  if (!civ) { $('playerActionContent').innerHTML = '<div class="empty-hint">请选择文明</div>'; return; }
  $('playerActionContent').innerHTML = ACTIONS.map(a => {
    const cd = Math.max(0, (actionCooldowns[a.key] || 0) - state.gameTime);
    const can = state.causality.points >= a.cost && cd === 0;
    return `<button class="action-btn ${can ? 'accent' : ''}" data-action="${a.key}" ${can ? '' : 'disabled'}>
      <span>${a.name}<div class="muted small" style="display:inline;margin-left:6px">${a.desc}</div></span>
      <span class="act-cost">${cd > 0 ? `冷却${cd}回` : a.cost + '✦'}</span>
    </button>`;
  }).join('');
}

function doPlayerAction(key) {
  const civ = state.playerActionCiv ? state.civsMap.get(state.playerActionCiv) : null;
  if (!civ || civ.isDeleted) return;
  const act = ACTIONS.find(a => a.key === key);
  if (!act) return;
  if ((actionCooldowns[key] || 0) > state.gameTime) return;
  if (state.causality.points < act.cost) { addEvent('因果点不足', '#888', 'gold'); return; }
  const g = state.grid;
  switch (key) {
    case 'aid':
      civ.buffs.push({ kind: 'economy', value: 0.2, expires: state.gameTime + 200 });
      civ.resources.food += 60; civ.resources.materials += 50;
      addEvent(`因果律恩泽 ${civ.name} 的经济`, '#d4a843', 'gold', true);
      break;
    case 'gift':
      civ.tech += 12;
      civ.buffs.push({ kind: 'tech', value: 0.3, expires: state.gameTime + 120 });
      addEvent(`${civ.name} 获得因果律的灵光`, '#90caf9', 'gold', true);
      break;
    case 'calm':
      civ.economy.stability = Math.min(0.95, civ.economy.stability + 0.2);
      civ.economy.happiness = Math.min(0.98, civ.economy.happiness + 0.15);
      for (const i of civ.territory) g.loyalty[i] = Math.min(0.95, g.loyalty[i] + 0.1);
      addEvent(`${civ.name} 万民归心`, '#52b788', 'gold', true);
      break;
    case 'deter':
      civ.buffs.push({ kind: 'military', value: 0.3, expires: state.gameTime + 150 });
      civ.military.power *= 1.3;
      addEvent(`${civ.name} 军威大振，四邻忌惮`, '#e05252', 'gold', true);
      break;
    case 'mediate':
      for (const o of state.civs) {
        if (o.id === civ.id) continue;
        const r = state.relations.get(Math.min(civ.id, o.id) + '_' + Math.max(civ.id, o.id));
        if (r) r.score = U.clamp(r.score + 15, -100, 100);
      }
      addEvent(`${civ.name} 邦交大进`, '#5fa8d3', 'gold', true);
      break;
    case 'summon': {
      const f = spawnFigure(civ.id);
      if (!f) { addEvent('贤才已足', '#888', 'civ'); return; }
      break;
    }
    case 'incite':
      for (const i of civ.territory) g.loyalty[i] = Math.max(0.06, g.loyalty[i] - 0.12);
      civ.economy.stability = Math.max(0.03, civ.economy.stability - 0.12);
      addEvent(`暗流涌动：${civ.name} 民心动摇`, '#ff8844', 'gold', true);
      break;
    case 'peace': {
      let n = 0;
      for (const [, r] of [...state.relations]) {
        if (r.war && (r.a === civ.id || r.b === civ.id)) { makePeace(r.a, r.b); n++; }
      }
      addEvent(n ? `${civ.name} 在因果律见证下止战息兵` : `${civ.name} 本无战事`, '#52b788', 'gold', true);
      break;
    }
    case 'blaze':
      civ.buffs.push({ kind: 'expand', value: 0.4, expires: state.gameTime + 150 });
      addEvent(`${civ.name} 开疆拓土之志如烈火燎原`, '#ff9800', 'gold', true);
      break;
  }
  state.causality.points -= act.cost;
  actionCooldowns[key] = state.gameTime + act.cd;
  chronicle(`文明行动·${act.name} → ${civ.name}`, '#d4a843', 'gold');
  renderPlayerActions();
}
