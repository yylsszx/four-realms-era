// ═══════════════════════════════════════════════════════════
// workshop.js — 创造工坊（v5）：文明 / 世界 mod 制作 · 管理 · 分享
//
// 三大板块：
//   · 文明工坊 —— 自制文明（神经掷名 / 种族 / 政体 / 颜色 / 特性配点），
//     开局自动注入世界（setup.js 调用 workshopEnabledCivMods）
//   · 世界工坊 —— 世界参数预设，一键回填开局设置
//   · 分享导入 —— mod 以 JSON 文件/文本互通（创意工坊社区协议）
//
// 存储：localStorage fourRealms_workshop（{mods:[...]}）
// 官方示例 mod 首次进入时预置（可删）。
// 面板为 body 级挂载：开局页与游戏内均可打开。
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, Bus, addEvent } from './core.js';
import { rollCivName, NameNeural } from './name_neural.js';

const STORE_KEY = 'fourRealms_workshop';
const MOD_KIND = 'fourrealms-mod';
const MAX_TRAIT = 0.15;       // 单特性上限
const BUDGET = 0.50;          // 正向配点总预算

const TRAITS = [
  { key: 'military',  name: '军事', desc: '军力与攻防' },
  { key: 'economy',  name: '经济', desc: '产出与商贸' },
  { key: 'techRate',  name: '科技', desc: '科研速率' },
  { key: 'growth',    name: '增长', desc: '人口与扩张' },
  { key: 'stability', name: '稳定', desc: '民心与秩序' },
  { key: 'diplomacy', name: '外交', desc: '邦交与威望' },
  { key: 'culture',   name: '文化', desc: '文化辐射' },
];

// ─────────────────────────── 存储 ───────────────────────────
function loadStore() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
    if (Array.isArray(raw.mods)) return raw;
  } catch (_) { /* 损坏则重建 */ }
  const store = { mods: officialMods() };
  saveStore(store);
  return store;
}
function saveStore(store) {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch (e) {
    addEvent('工坊存储失败：空间不足', '#e05252', 'civ');
  }
}
export function allMods() { return loadStore().mods; }
export function workshopEnabledCivMods() {
  return loadStore().mods.filter(m => m.enabled && m.type === 'civ').slice(0, 6);
}

function officialMods() {
  return [
    {
      id: 'official-1', official: true, type: 'civ', enabled: false, createdAt: Date.now(),
      name: '玄夜王庭', race: 'nether', ideology: 'shenquan', color: '#8458c8',
      desc: '幽冥深处延绵千年的祭司王朝，秩序如夜色般沉静而不可撼动。',
      traits: { stability: 0.10, diplomacy: 0.08, economy: -0.05 },
    },
    {
      id: 'official-2', official: true, type: 'civ', enabled: false, createdAt: Date.now(),
      name: '赤炎部族', race: 'calamity', ideology: 'buluo', color: '#e0522a',
      desc: '燎原之火中诞生的战族，生而为战，向死而燃。',
      traits: { military: 0.15, growth: 0.10, stability: -0.10 },
    },
    {
      id: 'official-3', official: true, type: 'civ', enabled: false, createdAt: Date.now(),
      name: '星穹圣邦', race: 'end', ideology: 'gonghe', color: '#3f7fd4',
      desc: '仰望星海的哲人共和之邦，以文明之光度量宇宙。',
      traits: { culture: 0.15, techRate: 0.10, military: -0.05 },
    },
    {
      id: 'official-w1', official: true, type: 'world', enabled: false, createdAt: Date.now(),
      name: '群雄割据', desc: '大地图十国并立，资源丰茂而烽烟四起——史诗乱世开局。',
      world: { width: 1600, height: 1000, civs: 10, richness: 1.1, freq: 1.4, terrain: 0.7 },
    },
  ];
}

// ─────────────────────────── 面板骨架 ───────────────────────────
let mounted = false, activeTab = 'civ';
const editing = { civ: blankCiv(), world: blankWorld() };

function blankCiv() {
  return { name: '', race: 'human', ideology: 'shanrang', color: '', traits: {}, desc: '' };
}
function blankWorld() {
  return { name: '', desc: '', width: 1200, height: 800, civs: 6, richness: 1.0, freq: 1.0, terrain: 0.6 };
}

function esc(s) { return U.esc(String(s ?? '')); }

export function openWorkshop() {
  mount();
  const el = document.getElementById('workshopPanel');
  el.style.display = 'flex';
  renderPanel();
}
function closeWorkshop() {
  document.getElementById('workshopPanel').style.display = 'none';
}

function mount() {
  if (mounted) return;
  mounted = true;
  const panel = document.createElement('div');
  panel.id = 'workshopPanel';
  panel.style.display = 'none';
  panel.innerHTML = `
    <div class="ws-box">
      <div class="panel-header">
        <span>✦ 创造工坊 <span class="panel-sub">· 文明与世界的造物台</span></span>
        <button class="icon-btn" id="wsClose" title="关闭">✕</button>
      </div>
      <div class="ws-tabs">
        <div class="ws-tab active" data-tab="civ">文明工坊</div>
        <div class="ws-tab" data-tab="world">世界工坊</div>
        <div class="ws-tab" data-tab="share">分享 · 导入</div>
      </div>
      <div class="ws-body" id="wsBody"></div>
    </div>`;
  document.body.appendChild(panel);
  panel.addEventListener('click', onPanelClick);
  panel.addEventListener('input', onPanelInput);
  panel.addEventListener('change', onPanelChange);
  document.getElementById('wsClose').addEventListener('click', closeWorkshop);
}

// ─────────────────────────── 渲染 ───────────────────────────
function renderPanel() {
  document.querySelectorAll('.ws-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === activeTab));
  const body = document.getElementById('wsBody');
  if (activeTab === 'civ') body.innerHTML = renderCivTab();
  else if (activeTab === 'world') body.innerHTML = renderWorldTab();
  else body.innerHTML = renderShareTab();
}

function renderCivTab() {
  const mods = allMods().filter(m => m.type === 'civ');
  const e = editing.civ;
  const nnReady = NameNeural.ready;
  return `
    <div class="ws-cols">
      <div class="ws-col">
        <div class="ws-title">◈ 我的文明 mod</div>
        ${mods.map(m => `
          <div class="ws-item ${m.enabled ? 'on' : ''}" data-modid="${m.id}">
            <label class="ws-switch"><input type="checkbox" data-enable="${m.id}" ${m.enabled ? 'checked' : ''}></label>
            <div class="ws-item-main">
              <div class="ws-item-name" style="color:${m.color || '#d4a843'}">${esc(m.name)}
                ${m.official ? '<span class="ws-badge">官方</span>' : ''}</div>
              <div class="small muted">${CONFIG.raceNames[m.race]} · ${CONFIG.ideologyNames[m.ideology]} · ${traitSummary(m.traits)}</div>
            </div>
            <div class="ws-item-ops">
              <button class="mini-btn" data-edit="${m.id}">编辑</button>
              ${m.official ? '' : `<button class="mini-btn" data-del="${m.id}">删除</button>`}
            </div>
          </div>`).join('') || '<div class="empty-hint">尚无文明 mod —— 右侧亲手缔造一个</div>'}
        <div class="small muted" style="margin-top:6px">勾选的文明将在「点燃新纪元」时降临四界（至多 6 个）。</div>
      </div>
      <div class="ws-col">
        <div class="ws-title">◈ 缔造文明</div>
        <div class="ws-field"><span>国名</span>
          <input id="wsCivName" maxlength="8" value="${esc(e.name)}" placeholder="掷名或手书">
          <button class="mini-btn" id="wsRollName" title="${nnReady ? '神经引擎掷名' : '旧词池掷名'}">掷名${nnReady ? ' ✦' : ''}</button>
        </div>
        <div class="ws-field"><span>种族</span>
          <select id="wsCivRace">${CONFIG.races.map(r => `<option value="${r}" ${e.race === r ? 'selected' : ''}>${CONFIG.raceNames[r]}</option>`).join('')}</select>
        </div>
        <div class="ws-field"><span>政体</span>
          <select id="wsCivIdeo">${CONFIG.ideologies.map(i => `<option value="${i}" ${e.ideology === i ? 'selected' : ''}>${CONFIG.ideologyNames[i]}</option>`).join('')}</select>
        </div>
        <div class="ws-field"><span>旗帜色</span>
          <div class="ws-swatches">${swatchHtml(e.color)}</div>
          <label class="small muted">或</label>
          <input type="range" id="wsCivHue" min="0" max="360" value="${hueOf(e.color)}" style="width:70px">
          <span class="ws-preview" id="wsCivPreview" style="background:${e.color || '#4caf50'}">${e.name ? esc(e.name.slice(0, 2)) : '预览'}</span>
        </div>
        <div class="ws-title" style="margin-top:8px">特性配点（正向合计 ≤ ${Math.round(BUDGET * 100)}）</div>
        ${TRAITS.map(t => `
          <div class="ws-trait">
            <span title="${t.desc}">${t.name}</span>
            <input type="range" data-trait="${t.key}" min="${-MAX_TRAIT}" max="${MAX_TRAIT}" step="0.05" value="${e.traits[t.key] ?? 0}">
            <span class="ws-trait-val" data-traitval="${t.key}">${fmtTrait(e.traits[t.key] ?? 0)}</span>
          </div>`).join('')}
        <div class="small muted" id="wsBudgetLine">${budgetLine(e.traits)}</div>
        <div class="ws-field" style="align-items:flex-start"><span>小传</span>
          <textarea id="wsCivDesc" rows="2" maxlength="60" placeholder="这个文明的传说…（可选）">${esc(e.desc)}</textarea>
        </div>
        <div class="ws-actions">
          <button class="preset-button" id="wsCivSave">存入工坊</button>
          <button class="preset-button" id="wsCivReset">清空重来</button>
        </div>
      </div>
    </div>`;
}

function swatchHtml(selected) {
  const presets = [];
  for (const race of CONFIG.races) {
    for (let k = 0; k < 3; k++) presets.push(U.civColor(race, k));
  }
  presets.push('#d4a843', '#c8cdd4');
  return presets.map(c =>
    `<button class="ws-swatch ${c === selected ? 'sel' : ''}" data-color="${c}" style="background:${c}" title="${c}"></button>`).join('');
}
function hueOf(color) {
  if (!color) return 210;
  const [r, g, b] = U.hexToRgb(color);
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  if (!d) return 0;
  let h = 0;
  if (mx === r) h = ((g - b) / d) % 6;
  else if (mx === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return Math.round(h * 60 + 360) % 360;
}
function fmtTrait(v) { return (v >= 0 ? '+' : '') + Math.round(v * 100) + '%'; }
function budgetLine(traits) {
  const used = TRAITS.reduce((s, t) => s + Math.max(0, traits[t.key] ?? 0), 0);
  const over = used > BUDGET + 1e-9;
  return `正向配点：${Math.round(used * 100)}% / ${Math.round(BUDGET * 100)}%${over ? ' —— 已超限，请削减' : ''}`;
}
function traitSummary(traits) {
  const parts = [];
  for (const t of TRAITS) {
    const v = traits?.[t.key] ?? 0;
    if (v) parts.push(`${t.name}${fmtTrait(v)}`);
  }
  return parts.join(' · ') || '无特性';
}

function renderWorldTab() {
  const mods = allMods().filter(m => m.type === 'world');
  const e = editing.world;
  return `
    <div class="ws-cols">
      <div class="ws-col">
        <div class="ws-title">◈ 世界预设库</div>
        ${mods.map(m => `
          <div class="ws-item" data-modid="${m.id}">
            <div class="ws-item-main">
              <div class="ws-item-name">${esc(m.name)} ${m.official ? '<span class="ws-badge">官方</span>' : ''}</div>
              <div class="small muted">${esc(m.desc || '')}</div>
            </div>
            <div class="ws-item-ops">
              <button class="mini-btn" data-applyworld="${m.id}">回填开局</button>
              ${m.official ? '' : `<button class="mini-btn" data-del="${m.id}">删除</button>`}
            </div>
          </div>`).join('') || '<div class="empty-hint">尚无世界预设</div>'}
      </div>
      <div class="ws-col">
        <div class="ws-title">◈ 定制世界预设</div>
        <div class="ws-field"><span>名称</span><input id="wsWorldName" maxlength="10" value="${esc(e.name)}" placeholder="如：冰河世纪"></div>
        <div class="ws-field"><span>简介</span><input id="wsWorldDesc" maxlength="30" value="${esc(e.desc)}" placeholder="一句话传说"></div>
        <div class="ws-field"><span>地图宽</span><input type="number" id="wsWorldW" min="600" max="2400" step="100" value="${e.width}"></div>
        <div class="ws-field"><span>地图高</span><input type="number" id="wsWorldH" min="400" max="1600" step="100" value="${e.height}"></div>
        <div class="ws-field"><span>文明数</span><input type="number" id="wsWorldCivs" min="1" max="20" value="${e.civs}"></div>
        <div class="ws-field"><span>资源丰度</span><input type="range" id="wsWorldRich" min="0.5" max="2" step="0.1" value="${e.richness}"><span class="small">${e.richness.toFixed(1)}</span></div>
        <div class="ws-field"><span>事件频率</span><input type="range" id="wsWorldFreq" min="0.5" max="2" step="0.1" value="${e.freq}"><span class="small">${e.freq.toFixed(1)}</span></div>
        <div class="ws-field"><span>地形起伏</span><input type="range" id="wsWorldTerrain" min="0.3" max="1" step="0.05" value="${e.terrain}"><span class="small">${e.terrain.toFixed(2)}</span></div>
        <div class="ws-actions">
          <button class="preset-button" id="wsWorldSave">存入预设库</button>
          <button class="preset-button" id="wsWorldReset">清空重来</button>
        </div>
        <div class="small muted" style="margin-top:6px">「回填开局」会把参数写入左侧开局设置表单，随后点燃新纪元即可。</div>
      </div>
    </div>`;
}

function renderShareTab() {
  const mods = allMods();
  return `
    <div class="ws-title">◈ 分享我的造物</div>
    <div class="ws-share-list">
      ${mods.map(m => `
        <div class="ws-item">
          <div class="ws-item-main">
            <div class="ws-item-name">${esc(m.name)}
              <span class="ws-badge">${m.type === 'civ' ? '文明' : '世界'}</span>${m.official ? '<span class="ws-badge">官方</span>' : ''}</div>
          </div>
          <div class="ws-item-ops">
            <button class="mini-btn" data-export="${m.id}">导出</button>
          </div>
        </div>`).join('') || '<div class="empty-hint">工坊空空如也</div>'}
    </div>
    <div class="ws-title" style="margin-top:12px">◈ 导入 mod（JSON）</div>
    <textarea id="wsImportText" rows="4" placeholder='把他人分享的 mod JSON 粘贴到这里，或选择文件'></textarea>
    <div class="ws-actions" style="margin-top:6px">
      <button class="preset-button" id="wsImportBtn">导入</button>
      <label class="preset-button" style="cursor:pointer">选文件<input type="file" id="wsImportFile" accept=".json" style="display:none"></label>
    </div>
    <div class="small muted" id="wsImportMsg" style="margin-top:4px">mod 文件即一段 JSON——通过任何渠道互传即可（聊天、邮件、社区帖）。</div>`;
}

// ─────────────────────────── 事件（委托） ───────────────────────────
function onPanelClick(ev) {
  const t = ev.target;
  const tab = t.closest('.ws-tab');
  if (tab) { activeTab = tab.dataset.tab; renderPanel(); return; }
  if (t.id === 'wsClose' || t.closest('#wsClose')) return;

  const rollBtn = t.closest('#wsRollName');
  if (rollBtn) {
    editing.civ.name = rollCivName(editing.civ.race, editing.civ.ideology);
    const inp = document.getElementById('wsCivName');
    if (inp) inp.value = editing.civ.name;
    const pv = document.getElementById('wsCivPreview');
    if (pv) pv.textContent = editing.civ.name.slice(0, 2);
    return;
  }
  const sw = t.closest('.ws-swatch');
  if (sw) { editing.civ.color = sw.dataset.color; renderPanel(); return; }
  if (t.id === 'wsCivSave') { saveCivMod(); return; }
  if (t.id === 'wsCivReset') { editing.civ = blankCiv(); renderPanel(); return; }
  if (t.id === 'wsWorldSave') { saveWorldMod(); return; }
  if (t.id === 'wsWorldReset') { editing.world = blankWorld(); renderPanel(); return; }
  if (t.id === 'wsImportBtn') { doImportText(); return; }

  const editBtn = t.closest('[data-edit]');
  if (editBtn) { loadIntoEditor(editBtn.dataset.edit); return; }
  const delBtn = t.closest('[data-del]');
  if (delBtn) { deleteMod(delBtn.dataset.del); return; }
  const applyBtn = t.closest('[data-applyworld]');
  if (applyBtn) { applyWorldMod(applyBtn.dataset.applyworld); return; }
  const expBtn = t.closest('[data-export]');
  if (expBtn) { exportMod(expBtn.dataset.export); return; }
}

function onPanelInput(ev) {
  const t = ev.target;
  if (t.id === 'wsCivName') {
    editing.civ.name = t.value.trim();
    const pv = document.getElementById('wsCivPreview');
    if (pv) pv.textContent = editing.civ.name ? editing.civ.name.slice(0, 2) : '预览';
    return;
  }
  if (t.id === 'wsCivHue') {
    editing.civ.color = U.hsl(+t.value, 0.58, 0.52);
    const pv = document.getElementById('wsCivPreview');
    if (pv) pv.style.background = editing.civ.color;
    return;
  }
  if (t.id === 'wsCivDesc') { editing.civ.desc = t.value; return; }
  const trait = t.dataset?.trait;
  if (trait) {
    editing.civ.traits[trait] = +t.value;
    const val = document.querySelector(`[data-traitval="${trait}"]`);
    if (val) val.textContent = fmtTrait(+t.value);
    const bl = document.getElementById('wsBudgetLine');
    if (bl) bl.textContent = budgetLine(editing.civ.traits);
    return;
  }
  // 世界表单 → editing.world
  const map = {
    wsWorldName: 'name', wsWorldDesc: 'desc', wsWorldW: 'width', wsWorldH: 'height', wsWorldCivs: 'civs',
    wsWorldRich: 'richness', wsWorldFreq: 'freq', wsWorldTerrain: 'terrain',
  };
  if (map[t.id]) {
    const k = map[t.id];
    editing.world[k] = t.type === 'range' || t.type === 'number' ? +t.value : t.value;
  }
}

function onPanelChange(ev) {
  const t = ev.target;
  if (t.id === 'wsCivRace') {
    editing.civ.race = t.value;
    if (!editing.civ.color) renderPanel();
    return;
  }
  if (t.id === 'wsCivIdeo') { editing.civ.ideology = t.value; return; }
  const en = t.dataset?.enable;
  if (en) {
    const store = loadStore();
    const m = store.mods.find(x => x.id === en);
    if (m) {
      m.enabled = t.checked;
      saveStore(store);
      const item = t.closest('.ws-item');
      if (item) item.classList.toggle('on', m.enabled);
      updateEntryHint();
    }
  }
  if (t.id === 'wsImportFile' && t.files?.[0]) {
    const reader = new FileReader();
    reader.onload = () => importFromText(String(reader.result));
    reader.readAsText(t.files[0]);
  }
}

// ─────────────────────────── 保存 / 删除 / 应用 ───────────────────────────
function saveCivMod() {
  const e = editing.civ;
  if (!e.name || e.name.length < 2) { addEvent('国名至少两字', '#888', 'civ'); return; }
  const used = TRAITS.reduce((s, t) => s + Math.max(0, e.traits[t.key] ?? 0), 0);
  if (used > BUDGET + 1e-9) { addEvent(`特性正向配点超限（${Math.round(used * 100)}% > ${Math.round(BUDGET * 100)}%）`, '#e0a052', 'civ'); return; }
  for (const t of TRAITS) e.traits[t.key] = U.clamp(+(e.traits[t.key] ?? 0), -MAX_TRAIT, MAX_TRAIT);
  const store = loadStore();
  const existing = store.mods.find(m => m.id === e._editId);
  const mod = {
    id: existing ? existing.id : 'mod-' + Date.now().toString(36),
    type: 'civ', enabled: existing ? existing.enabled : true, createdAt: Date.now(),
    name: e.name, race: e.race, ideology: e.ideology, color: e.color || U.civColor(e.race, 0),
    traits: { ...e.traits }, desc: e.desc.slice(0, 60),
  };
  if (existing) Object.assign(existing, mod, { enabled: existing.enabled, id: existing.id });
  else store.mods.push(mod);
  saveStore(store);
  addEvent(`工坊藏品 +1：「${mod.name}」${existing ? '已更新' : '已入藏'}`, mod.color, 'gold', true);
  updateEntryHint();
  renderPanel();
}

function saveWorldMod() {
  const e = editing.world;
  if (!e.name) { addEvent('预设需要名字', '#888', 'civ'); return; }
  const mod = {
    id: e._editId || 'world-' + Date.now().toString(36),
    type: 'world', enabled: true, createdAt: Date.now(),
    name: e.name, desc: e.desc.slice(0, 30),
    world: {
      width: U.clamp(+e.width || 1200, 600, 2400), height: U.clamp(+e.height || 800, 400, 1600),
      civs: U.clamp(Math.round(+e.civs || 5), 1, 20), richness: U.clamp(+e.richness || 1, 0.5, 2),
      freq: U.clamp(+e.freq || 1, 0.5, 2), terrain: U.clamp(+e.terrain || 0.6, 0.3, 1),
    },
  };
  const store = loadStore();
  const existing = store.mods.find(m => m.id === mod.id);
  if (existing) Object.assign(existing, mod);
  else store.mods.push(mod);
  saveStore(store);
  addEvent(`世界预设「${mod.name}」已入藏`, '#d4a843', 'gold');
  renderPanel();
}

function loadIntoEditor(id) {
  const m = allMods().find(x => x.id === id);
  if (!m) return;
  if (m.type === 'civ') {
    editing.civ = { name: m.name, race: m.race, ideology: m.ideology, color: m.color, traits: { ...(m.traits || {}) }, desc: m.desc || '', _editId: m.id };
    activeTab = 'civ';
  } else {
    editing.world = { ...m.world, name: m.name, desc: m.desc || '', _editId: m.id };
    activeTab = 'world';
  }
  renderPanel();
}

function deleteMod(id) {
  const store = loadStore();
  store.mods = store.mods.filter(m => m.id !== id);
  saveStore(store);
  updateEntryHint();
  renderPanel();
}

function applyWorldMod(id) {
  const m = allMods().find(x => x.id === id);
  if (!m || m.type !== 'world') return;
  const w = m.world;
  const set = (elId, val) => { const el = document.getElementById(elId); if (el) el.value = val; };
  set('setupWorldWidth', w.width); set('setupWorldHeight', w.height); set('setupInitialCivs', w.civs);
  set('setupResourceRichness', w.richness); set('setupResourceRichnessVal', w.richness.toFixed(1));
  set('setupEventFrequency', w.freq); set('setupEventFrequencyVal', w.freq.toFixed(1));
  set('setupTerrain', w.terrain); set('setupTerrainVal', w.terrain.toFixed(2));
  addEvent(`世界预设「${m.name}」已回填开局设置`, '#d4a843', 'gold', true);
}

// ─────────────────────────── 分享 / 导入 ───────────────────────────
function exportMod(id) {
  const m = allMods().find(x => x.id === id);
  if (!m) return;
  const payload = { kind: MOD_KIND, version: 1, mod: { ...m, enabled: false } };
  const text = JSON.stringify(payload, null, 1);
  try {
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `四界纪元-mod-${m.name}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    addEvent(`mod「${m.name}」已导出为 JSON`, '#d4a843', 'gold');
  } catch (e) {
    // 下载不可用（如隐私环境）→ 复制到剪贴板
    navigator.clipboard?.writeText(text);
    addEvent('已复制 mod JSON 到剪贴板', '#d4a843', 'gold');
  }
}

function importFromText(text) {
  // 注意：renderPanel 会重建 #wsImportMsg → say 必须每次现取（不能捕获旧节点）
  const say = (ok, text) => { const el = document.getElementById('wsImportMsg'); if (el) { el.textContent = text; el.className = 'small ' + (ok ? 'ok-text' : 'err-text'); } };
  try {
    const data = JSON.parse(text);
    const mod = data.kind === MOD_KIND ? data.mod : data;
    if (!mod || typeof mod !== 'object' || !mod.name) throw new Error('不是合法的 mod');
    if (mod.type === 'civ') {
      const RACES = CONFIG.races, IDEOS = CONFIG.ideologies;
      if (!RACES.includes(mod.race)) mod.race = 'human';
      if (!IDEOS.includes(mod.ideology)) mod.ideology = 'shanrang';
      const incoming = { ...(mod.traits || {}) };   // 先存副本（清洗前）
      mod.traits = {};
      for (const t of TRAITS) mod.traits[t.key] = U.clamp(+(incoming[t.key] ?? 0), -MAX_TRAIT, MAX_TRAIT);
      mod.color = /^#[0-9a-fA-F]{6}$/.test(mod.color || '') ? mod.color : U.civColor(mod.race, 0);
      mod.name = String(mod.name).slice(0, 8);
    } else if (mod.type === 'world') {
      const w = mod.world || {};
      mod.world = {
        width: U.clamp(+w.width || 1200, 600, 2400), height: U.clamp(+w.height || 800, 400, 1600),
        civs: U.clamp(Math.round(+w.civs || 5), 1, 20), richness: U.clamp(+w.richness || 1, 0.5, 2),
        freq: U.clamp(+w.freq || 1, 0.5, 2), terrain: U.clamp(+w.terrain || 0.6, 0.3, 1),
      };
    } else throw new Error('未知的 mod 类型（须为 civ / world）');
    const store = loadStore();
    // 同名覆盖
    const dup = store.mods.findIndex(x => x.name === mod.name && x.type === mod.type);
    mod.id = 'imp-' + Date.now().toString(36);
    mod.enabled = false;
    mod.official = false;
    if (dup >= 0) store.mods[dup] = mod; else store.mods.push(mod);
    saveStore(store);
    addEvent(`工坊新藏：「${mod.name}」`, '#d4a843', 'gold', true);
    updateEntryHint();
    renderPanel();
    say(true, `✓ 已导入「${mod.name}」（${mod.type === 'civ' ? '文明' : '世界'}${dup >= 0 ? '，同名覆盖' : ''}）`);
  } catch (e) {
    say(false, '✗ 导入失败：' + e.message);
  }
}
function doImportText() {
  const ta = document.getElementById('wsImportText');
  if (ta?.value.trim()) importFromText(ta.value);
}

// 开局页提示行刷新
function updateEntryHint() {
  const el = document.getElementById('workshopEntryHint');
  if (!el) return;
  const n = workshopEnabledCivMods().length;
  el.textContent = n ? `已启用 ${n} 个工坊文明，将随新世界降临` : '自制文明与世界设定将加入开局';
}

// 首次挂载时同步一次
Bus.on('gameStarted', () => { if (mounted) updateEntryHint(); });
