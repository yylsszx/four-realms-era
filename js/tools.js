// ═══════════════════════════════════════════════════════════
// tools.js — 天机阁 2.0「万象中枢」（v6 重铸）+ 文明行动
//
// 四页签右侧抽屉：
//   神令 — 声明式动作向导：目标置顶（下拉 + 🎯地图点选 + 交换）→
//          赐福/灾厄/干预/因果 四色分组卡 → 参数面板 → 确认执行
//   法则 — 参数注册表（params.js）：全参数横向分组 + 纵深控制
//          （滑杆 + 数值输入 + 单项重置 + 修改标记 + 预设 + 导入导出）
//   单位 — 文明 / 军团 / 伟业实体检视：全属性可编辑 + 定位 / 操作
//   中枢 — AI 后端 / 军团系统 / 命名引擎 / 性能模式 / 遥测
//
// 原 v5「动态调节器」18 滑杆 + 7 预设全部并入法则页签；
// 原 25 神明工具全部保留并参数化升级。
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
import { setArmySystem, armyById, ARMY_CFG, DUTIES } from './armies.js';
import { NameNeural } from './name_neural.js';
import { refreshCivPanel, syncSelectionUI } from './ui.js';
import { P } from './params.js';
import { cam, centerOn, centerOnCell } from './camera.js';

let $ = (id) => document.getElementById(id);

export function initTools() {
  initDrawer();
  initDecree();
  initLaw();
  initUnits();
  initCore();
  initPlayerActions();
  initWorkshopEntry();
}

// ═══════════════════════════════════════════════════════════
// 抽屉骨架：开关 · 页签 · Esc
// ═══════════════════════════════════════════════════════════
function initDrawer() {
  const drawer = $('tianjiDrawer');
  const syncToast = (open) => {
    document.getElementById('toastContainer').classList.toggle('aside-drawer', open);
  };
  $('devModeBtn').addEventListener('click', () => {
    const open = drawer.style.display !== 'flex';
    drawer.style.display = open ? 'flex' : 'none';
    syncToast(open);
    if (open) { refreshTargets(); renderUnits(); }
  });
  $('closeTianji').addEventListener('click', () => { drawer.style.display = 'none'; syncToast(false); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && drawer.style.display === 'flex') { drawer.style.display = 'none'; syncToast(false); }
  });
  // 页签切换
  drawer.querySelectorAll('.tj-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      drawer.querySelectorAll('.tj-tab').forEach(t => t.classList.remove('active'));
      drawer.querySelectorAll('.tj-panel').forEach(p => p.classList.remove('active'));
      tab.classList.add('active');
      const id = { decree: 'tjDecree', law: 'tjLaw', units: 'tjUnits', core: 'tjCore' }[tab.dataset.tj];
      $(id).classList.add('active');
      if (tab.dataset.tj === 'units') renderUnits();
      if (tab.dataset.tj === 'core') refreshCorePanel();
    });
  });
  // 文明增减时保持目标下拉新鲜
  Bus.on('civBorn', () => { refreshTargets(); renderUnits(); });
  Bus.on('civDied', () => { refreshTargets(); renderUnits(); });
  Bus.on('armySystemToggled', () => { refreshCorePanel(); try { refreshCivPanel(true); } catch (_) {} });
}

// ═══════════════════════════════════════════════════════════
// 神令页：目标栏 + 动作向导
// ═══════════════════════════════════════════════════════════
function civOptions(selectedId = null) {
  return state.civs.filter(c => !c.isDeleted).map(c =>
    `<option value="${c.id}" ${c.id === selectedId ? 'selected' : ''}>${U.esc(c.name)}（${CONFIG.raceNames[c.race]}·${c.territory.length}格）</option>`).join('');
}

let pickMode = null;   // 'A' | 'B' | null —— 地图点选目标模式

function refreshTargets() {
  const a = $('targetCivSelect'), b = $('targetCivSelect2');
  if (!a) return;
  const selA = +a.value, selB = +b.value;
  a.innerHTML = civOptions(selA);
  b.innerHTML = civOptions(selB);
  if (!state.civs.length) return;
  if (!a.value) a.selectedIndex = 0;
  if (!b.value || +b.value === +a.value) b.selectedIndex = Math.min(1, b.options.length - 1);
}

const targetA = () => state.civsMap.get(+$('targetCivSelect').value) || null;
const targetB = () => state.civsMap.get(+$('targetCivSelect2').value) || null;

function initDecree() {
  refreshTargets();
  $('swapTargets').addEventListener('click', () => {
    const a = $('targetCivSelect'), b = $('targetCivSelect2');
    [a.value, b.value] = [b.value, a.value];
  });
  // 🎯 地图点选：进入点选模式，下一次点击地图上的文明即为目标
  const enterPick = (slot) => {
    pickMode = slot;
    addEvent(`点选模式：点击地图上的文明将其设为目标 ${slot}`, '#d4a843', 'gold');
  };
  $('pickTargetA').addEventListener('click', () => enterPick('A'));
  $('pickTargetB').addEventListener('click', () => enterPick('B'));
  Bus.on('mapClick', ({ sx, sy }) => {
    if (!pickMode) return;
    const civ = civAtScreenProxy(sx, sy);
    if (civ) {
      $(pickMode === 'A' ? 'targetCivSelect' : 'targetCivSelect2').value = civ.id;
      refreshTargets();
      $(pickMode === 'A' ? 'targetCivSelect' : 'targetCivSelect2').value = civ.id;
      addEvent(`目标 ${pickMode} 已锁定：${civ.name}`, civ.color, 'gold');
    } else {
      addEvent('未点中任何文明', '#888', 'gold');
    }
    pickMode = null;
  });
  renderDecrees();
}

// civAtScreen 在 camera.js 内部未导出——直接用导出的 cam 变换计算
function civAtScreenProxy(sx, sy) {
  const g = state.grid;
  if (!g) return null;
  const cs = g.cellSize;
  const wx = cam.x + (sx - cam.vw / 2) / cam.zoom;
  const wy = cam.y + (sy - cam.vh / 2) / cam.zoom;
  const cx = Math.floor(wx / cs), cy = Math.floor(wy / cs);
  if (cx < 0 || cy < 0 || cx >= g.cols || cy >= g.rows) return null;
  const o = g.owner[cy * g.cols + cx];
  return o ? state.civsMap.get(o) || null : null;
}

// ── 声明式动作清单（神令四组） ──
const DECREE_GROUPS = [
  {
    id: 'bless', name: '赐福', cls: 'dg-bless', acts: [
      {
        id: 'boostCiv', name: '赐福文明', desc: '五谷丰登 · 军威提振 · 国运隆昌（+20% 产出 200 回合）',
        run() {
          const civ = targetA(); if (!civ) return fail('请先选定目标 A');
          civ.resources.food += 120; civ.resources.materials += 120; civ.resources.energy += 90; civ.resources.techRes += 40;
          civ.economy.stability = Math.min(0.95, civ.economy.stability + 0.2);
          civ.military.power *= 1.25;
          civ.buffs.push({ kind: 'economy', value: 0.2, expires: state.gameTime + 200 });
          addEvent(`天机阁赐福 ${civ.name}，五谷丰登`, '#d4a843', 'gold', true);
        },
      },
      {
        id: 'forceExpansion', name: '敕令拓疆', desc: '神谕指引疆域扩张（可指定格数）',
        params: [{ key: 'cells', label: '拓张格数', min: 2, max: 48, step: 1, def: 12 }],
        run(p) {
          const civ = targetA(); if (!civ) return fail('请先选定目标 A');
          let moved = 0;
          const border = borderCells(civ);
          for (let step = 0; step < p.cells && border.length; step++) {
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
        },
      },
      { id: 'forceColonization', name: '敕令殖民', desc: '指引远疆拓殖（即刻成行）', run() { const c = targetA(); if (!c) return fail('请先选定目标 A'); c.colonyCooldown = 0; const col = foundColony(c); if (!col) addEvent(`${c.name} 无处可殖民`, '#888', 'civ'); } },
      { id: 'spawnFigureBtn', name: '天降伟人', desc: '贤者/名将/政治家降临辅佐', run() { const c = targetA(); if (!c) return fail('请先选定目标 A'); const f = spawnFigure(c.id); if (!f) addEvent(`${c.name} 贤才已足`, '#888', 'civ'); } },
      {
        id: 'boostWonder', name: '催化伟业', cost: 8, desc: '神力灌注在建伟业（进度 +90）',
        run() {
          if (state.causality.points < 8) return fail('因果点不足（需 8✦）');
          const civ = targetA(); if (!civ) return fail('请先选定目标 A');
          const n = boostWonders(civ, 90);
          if (n > 0) { state.causality.points -= 8; addEvent(`天机阁神力灌注：${civ.name} 的 ${n} 项伟业突飞猛进`, '#d4a843', 'gold', true); }
          else addEvent(`${civ.name} 没有在建的伟业`, '#888', 'civ');
        },
      },
      {
        id: 'startWonder', name: '天启伟业', desc: '敕令目标文明启建伟业',
        params: [{ key: 'wonder', label: '伟业', type: 'enum', options: ['auto', '世界灯塔', '千纪丰碑', '世界树', '虚空之门', '熔炉要塞', '万象书库', '永恒方舟'], def: 'auto' }],
        run(p) {
          const civ = targetA(); if (!civ) return fail('请先选定目标 A');
          if ((state.wonders || []).some(w => w.owner === civ.id)) return addEvent(`${civ.name} 已有伟业在身`, '#888', 'civ');
          const def = pickWonderFor(civ);
          const w = def ? startWonder(civ, def.key, { force: true }) : null;
          if (!w) addEvent(`${civ.name} 暂无适宜启动的伟业（名额被占或时代不足）`, '#888', 'civ');
        },
      },
      {
        id: 'summonArmy', name: '天降军团', desc: '敕令一支军团即刻成军（点击地图指定落点）',
        params: [{ key: 'size', label: '兵力', min: 20, max: 190, step: 5, def: 90 }],
        run(p) {
          const civ = targetA(); if (!civ) return fail('请先选定目标 A');
          if (!state.armySystem?.enabled) return fail('需先在中枢开启军团系统');
          if (state.armies.filter(a => a.civ === civ.id).length >= (state.armySystem.maxPerCiv ?? 4)) return fail('该文明军团已达上限');
          // 落点 = 目标文明首都（简洁；军令可再调整）
          const { createArmyInternal } = ARMY_FACTORY;
          createArmyInternal(civ, { size: p.size, mission: 'drill', standing: true });
          addEvent(`天机阁敕令：${civ.name} 新军成建制戍守都门`, '#d4a843', 'gold', true);
        },
      },
    ],
  },
  {
    id: 'disaster', name: '灾厄', cls: 'dg-disaster', acts: [
      {
        id: 'weakenCiv', name: '削弱文明', desc: '神罚削减国力（可定强度）',
        params: [{ key: 'pct', label: '削弱强度 %', min: 5, max: 100, step: 5, def: 50 }],
        run(p) {
          const civ = targetA(); if (!civ) return fail('请先选定目标 A');
          const pct = p.pct / 100;
          civ.military.power *= 1 - pct;
          civ.population *= 1 - pct * 0.7;
          civ.resources.food *= 1 - pct; civ.resources.materials *= 1 - pct; civ.resources.energy *= 1 - pct;
          civ.economy.stability = Math.max(0.02, civ.economy.stability - pct * 0.3);
          addEvent(`天罚降临：${civ.name} 削弱 ${Math.round(pct * 100)}%`, '#e05252', 'disaster', true);
        },
      },
      {
        id: 'triggerCrisis', name: '经济天灾', desc: '定向或随机降下经济危机',
        params: [{ key: 'scope', label: '目标', type: 'enum', options: ['目标 A', '随机文明'], def: '目标 A' }],
        run(p) {
          let civ;
          if (p.scope === '随机文明' || !targetA()) civ = rng.pick(state.civs.filter(c => !c.isDeleted));
          else civ = targetA();
          if (!civ) return fail('无文明可选');
          economyCrisis(civ, p.scope === '随机文明' ? '遭遇天灾' : '被定向施以经济天罚');
        },
      },
      {
        id: 'triggerRebellion', name: '煽动叛乱', desc: '边陲烽烟骤起',
        params: [{ key: 'n', label: '叛乱次数', min: 1, max: 3, step: 1, def: 1 }],
        run(p) {
          const civ = targetA(); if (!civ) return fail('请先选定目标 A');
          addEvent(`天机阁煽动 ${civ.name} 的叛军`, '#ff8844', 'disaster', true);
          for (let i = 0; i < p.n; i++) borderRebellion(civ);
        },
      },
      { id: 'wipeCiv', name: '抹除文明', desc: '自四界彻底抹除此文明', danger: true, run() { const c = targetA(); if (!c) return fail('请先选定目标 A'); addEvent(`天机阁抹除 ${c.name}`, '#ff2222', 'disaster', true); killCiv(c, '遭天罚抹除'); refreshTargets(); } },
      {
        id: 'genocide', name: '种族屠戮令', desc: '敕令 A 对 B 的种族行灭绝政策', danger: true,
        run() {
          const a = targetA(), b = targetB();
          if (!a || !b || a.race === b.race) return fail('需选择不同种族的 A 与 B');
          Bus.emit('genocide', { aggressor: a, victimRace: b.race });
          a.racePolicy[b.race] = 'exterminate';
        },
      },
    ],
  },
  {
    id: 'intervene', name: '干预', cls: 'dg-intervene', acts: [
      {
        id: 'proposeTreaty', name: '见证条约', desc: '促成 A 与 B 缔约',
        params: [{ key: 'type', label: '条约类型', type: 'enum', options: Object.keys(CONFIG.treatyNames), def: 'alliance' }],
        run(p) {
          const a = targetA(), b = targetB();
          if (!a || !b || a.id === b.id) return fail('需选定两个不同目标');
          const t = addTreaty(a.id, b.id, p.type, true);
          if (t) addEvent(`天机阁见证：${a.name} 与 ${b.name} 缔结【${CONFIG.treatyNames[p.type]}】`, '#5fa8d3', 'diplo', true);
        },
      },
      { id: 'forceMigration', name: '敕令迁徙', desc: '举国搬迁至沃土', run() { const c = targetA(); if (!c) return fail('请先选定目标 A'); migrateCiv(c); } },
      { id: 'forceUnification', name: '天下归一', desc: '万邦向 A 称臣（极度危险）', danger: true, run() { const c = targetA(); if (!c) return fail('请先选定目标 A'); let n = 0; for (const o of state.civs) { if (o.id === c.id || o.isDeleted) continue; o.overlord = c.id; o.military.power *= 0.8; n++; } addEvent(`天下归一：${n} 国向 ${c.name} 称臣`, '#d4a843', 'gold', true); chronicle(`${c.name} 受万邦朝贺，一统四界`, '#d4a843', 'gold'); } },
      { id: 'toggleAssimilation', name: '强制同化', desc: '开/关 A 的强制同化政策', run() { const c = targetA(); if (!c) return fail('请先选定目标 A'); c.forcedAssimilation = !c.forcedAssimilation; addEvent(`${c.name} ${c.forcedAssimilation ? '开启' : '关闭'}强制同化`, '#c8a2c8', 'civ', true); } },
      { id: 'triggerWave', name: '引发浪潮', desc: '下一次技术革命即刻到来', run() { triggerWave(); } },
      { id: 'triggerIssue', name: '召开议题', desc: '全球议题即刻上桌', run() { if (!state.issue) triggerIssue(); else addEvent('已有议题在议', '#888', 'civ'); } },
      { id: 'endAllWars', name: '天下止戈', desc: '平息四界所有战争', run() { let n = 0; for (const [, r] of [...state.relations]) { if (r.war) { makePeace(r.a, r.b); n++; } } addEvent(n ? `天机阁敕令止戈，${n} 场战争平息` : '四海本无战事', '#52b788', 'gold', true); } },
      { id: 'forcePeace', name: '敕令和谈', desc: 'A 与 B 的战争即刻谈判（自动条款）', run() { const a = targetA(), b = targetB(); if (!a || !b) return fail('需选定两个目标'); const r = relOf(a.id, b.id); if (!r.war) return addEvent(`${a.name} 与 ${b.name} 并未交战`, '#888', 'civ'); makePeace(a.id, b.id, 'auto'); } },
    ],
  },
  {
    id: 'causality', name: '因果', cls: 'dg-causality', acts: [
      { id: 'causalityRevert', name: '因果回溯', cost: 5, desc: '世界回到上一时间锚点', run() { causalityAction('revert'); } },
      { id: 'causalityErase', name: '历史重构', cost: 30, desc: '抹除文明的痕迹（撕开悖论裂隙）', run() { const c = targetA(); causalityAction('erase', c ? c.id : undefined); } },
      { id: 'causalityReform', name: '制度改革', cost: 10, desc: '目标文明的体制革新', run() { const c = targetA(); if (!c) return fail('请先选定目标 A'); if (state.causality.points >= CONFIG.causality.reformCost) causalityAction('reform', c.id); else applyReform(c, false); } },
      { id: 'causalityTech', name: '技术加速', cost: 8, desc: '科技的灵光灌注', run() { const c = targetA(); causalityAction('tech', c ? c.id : undefined); } },
      { id: 'paradoxPurge', name: '净化裂隙', cost: 10, desc: '抹平悖论裂隙', run() { causalityAction('purge'); } },
    ],
  },
];

function fail(msg) { addEvent(msg, '#888', 'gold'); }

function renderDecrees() {
  const box = $('decreeGroups');
  box.innerHTML = DECREE_GROUPS.map(g => `
    <div class="decree-group ${g.cls}">
      <div class="dg-title">${g.name}</div>
      <div class="dg-acts">
        ${g.acts.map(a => `
          <div class="decree-card" data-act="${a.id}">
            <div class="dc-head">
              <span class="dc-name">${a.name}</span>
              ${a.cost ? `<span class="dc-cost">${a.cost}✦</span>` : ''}
              ${a.danger ? '<span class="dc-danger-mark">⚠</span>' : ''}
            </div>
            <div class="dc-desc">${a.desc}</div>
          </div>`).join('')}
      </div>
    </div>`).join('');
  box.innerHTML += `<div class="decree-arena" id="decreeArena"></div>`;

  box.querySelectorAll('.decree-card').forEach(card => {
    card.addEventListener('click', () => openDecree(card.dataset.act, card));
  });
}

let currentDecree = null;
function openDecree(actId, card) {
  const arena = $('decreeArena');
  const group = DECREE_GROUPS.find(g => g.acts.some(a => a.id === actId));
  const act = group?.acts.find(a => a.id === actId);
  if (!act) return;
  currentDecree = act;
  // 高亮选中卡
  box0(card).querySelectorAll('.decree-card').forEach(c => c.classList.remove('sel'));
  card.classList.add('sel');
  // 参数区
  const params = act.params || [];
  arena.innerHTML = `
    <div class="da-head"><span class="da-name">${act.name}</span><span class="da-desc">${act.desc}</span></div>
    ${params.map(p => p.type === 'enum'
      ? `<div class="da-param"><label>${p.label}</label><select class="da-enum" data-pk="${p.key}">${p.options.map(o => `<option ${o === p.def ? 'selected' : ''}>${o}</option>`).join('')}</select></div>`
      : `<div class="da-param"><label>${p.label}</label><input type="range" class="da-range" data-pk="${p.key}" min="${p.min}" max="${p.max}" step="${p.step}" value="${p.def}"><span class="da-val" data-pv="${p.key}">${p.def}</span></div>`).join('')}
    <button class="da-run ${act.danger ? 'danger' : ''}">${act.danger ? '⚠ 确认执行' : '执行'}${act.cost ? `（${act.cost}✦）` : ''}</button>
  `;
  arena.querySelectorAll('.da-range').forEach(r => {
    r.addEventListener('input', () => { arena.querySelector(`[data-pv="${r.dataset.pk}"]`).textContent = r.value; });
  });
  arena.querySelector('.da-run').addEventListener('click', () => {
    // 组装参数
    const p = {};
    for (const pd of params) {
      const el = arena.querySelector(`[data-pk="${pd.key}"]`);
      p[pd.key] = pd.type === 'enum' ? el.value : +el.value;
    }
    try { act.run(p); } catch (e) { console.warn('神令执行异常', e); addEvent('神令被驳回', '#e05252', 'gold'); }
  });
}
function box0(el) { return el.closest('.tj-decree-groups'); }

// ═══════════════════════════════════════════════════════════
// 法则页：参数注册表 UI（横向分组 + 纵深控制）
// ═══════════════════════════════════════════════════════════
function initLaw() {
  renderPresets();
  renderLawGroups();

  $('lawSearch').addEventListener('input', renderLawGroups);
  $('lawResetAllBtn').addEventListener('click', () => {
    P.resetAll();
    renderLawGroups();
    addEvent('四界法则已归于本源', '#d4a843', 'gold');
  });
  $('lawExportBtn').addEventListener('click', () => {
    const blob = new Blob([P.exportJSON()], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `fourrealms-法则-${state.gameTime}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $('lawImportBtn').addEventListener('click', () => $('lawImportFile').click());
  $('lawImportFile').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const rd = new FileReader();
    rd.onload = () => {
      const r = P.importJSON(String(rd.result));
      renderLawGroups();
      addEvent(r.ok ? `法则导入成功（${r.applied} 项${r.skipped.length ? `，跳过 ${r.skipped.length} 项` : ''}）` : '法则导入失败：格式错误', r.ok ? '#d4a843' : '#e05252', 'gold', true);
    };
    rd.readAsText(f);
    e.target.value = '';
  });
}

function renderPresets() {
  $('lawPresets').innerHTML = P.presets.map(p =>
    `<button class="preset-pill" data-preset="${p.id}" title="${U.esc(p.hint || '')}">${p.name}</button>`).join('');
  $('lawPresets').querySelectorAll('[data-preset]').forEach(b => {
    b.addEventListener('click', () => {
      P.applyPreset(b.dataset.preset);
      renderLawGroups();
      const ps = P.presets.find(x => x.id === b.dataset.preset);
      addEvent(`四界法则已被改写：${ps?.name || '平衡'}`, '#d4a843', 'gold', true);
    });
  });
}

function renderLawGroups() {
  const q = ($('lawSearch').value || '').trim().toLowerCase();
  const box = $('lawGroups');
  box.innerHTML = P.groups.map(g => {
    const params = g.params.filter(p =>
      !q || p.label.toLowerCase().includes(q) || p.key.toLowerCase().includes(q) || (p.desc || '').includes(q));
    if (!params.length && q) return '';
    const dirtyN = g.params.filter(p => P.isDirty(p.key)).length;
    const badge = `${g.params.length} 项${dirtyN ? ` · 已改 ${dirtyN}` : ''}`;
    return `
      <details class="law-group" ${q ? 'open' : ''}>
        <summary><span class="lg-icon">${g.icon}</span> ${g.name}<span class="lg-hint">${U.esc(g.desc)}</span><span class="lg-badge">${badge}</span><span class="lg-reset" data-grp="${g.id}" title="本组重置">↺</span></summary>
        <div class="lg-params">
          ${params.map(p => renderParamRow(p)).join('')}
        </div>
      </details>`;
  }).join('');
  // 绑定
  box.querySelectorAll('.lg-reset').forEach(b => b.addEventListener('click', (e) => {
    e.preventDefault(); e.stopPropagation();
    P.resetGroup(b.dataset.grp);
    renderLawGroups();
  }));
  bindParamRows(box);
}

function renderParamRow(p) {
  const dirty = P.isDirty(p.key) ? ' dirty' : '';
  if (p.type === 'bool') {
    return `<div class="lp-row${dirty}" title="${U.esc(p.desc || '')}">
      <span class="lp-name">${p.label}${P.isDirty(p.key) ? ' <i class="lp-dot">·</i>' : ''}</span>
      <label class="lp-switch"><input type="checkbox" data-pk="${p.key}" ${P.get(p.key) ? 'checked' : ''}><i></i></label>
    </div>`;
  }
  const v = P.get(p.key);
  const digits = p.digits ?? 2;
  return `<div class="lp-row${dirty}" title="${U.esc(p.desc || '')}">
    <span class="lp-name">${p.label}${P.isDirty(p.key) ? ' <i class="lp-dot">·</i>' : ''}</span>
    <span class="lp-ctl">
      <input type="range" data-pk="${p.key}" min="${p.min}" max="${p.max}" step="${p.step}" value="${v}">
      <input type="number" class="lp-num" data-pk="${p.key}" min="${p.min}" max="${p.max}" step="${p.step}" value="${(+v).toFixed(digits)}">
      <span class="lp-reset" data-pk="${p.key}" title="恢复本局默认">↺</span>
    </span>
  </div>`;
}

function bindParamRows(box) {
  box.querySelectorAll('input[type=range][data-pk]').forEach(r => {
    r.addEventListener('input', () => {
      const def = P.defOf(r.dataset.pk);
      P.set(r.dataset.pk, +r.value);
      const num = r.parentElement.querySelector(`.lp-num[data-pk="${r.dataset.pk}"]`) || r.closest('.lp-row').querySelector(`.lp-num[data-pk="${r.dataset.pk}"]`);
      if (num) num.value = (+r.value).toFixed(def.digits ?? 2);
      r.closest('.lp-row').classList.add('dirty');
      const dot = r.closest('.lp-row').querySelector('.lp-name');
      if (dot && !dot.querySelector('.lp-dot')) dot.insertAdjacentHTML('beforeend', ' <i class="lp-dot">·</i>');
    });
  });
  box.querySelectorAll('input[type=number][data-pk]').forEach(n => {
    n.addEventListener('change', () => {
      P.set(n.dataset.pk, +n.value);
      const def = P.defOf(n.dataset.pk);
      n.value = (+P.get(n.dataset.pk)).toFixed(def.digits ?? 2);
      const range = n.closest('.lp-row').querySelector(`input[type=range][data-pk="${n.dataset.pk}"]`);
      if (range) range.value = P.get(n.dataset.pk);
    });
  });
  box.querySelectorAll('.lp-reset').forEach(b => {
    b.addEventListener('click', () => {
      P.reset(b.dataset.pk);
      renderLawGroups();
    });
  });
  box.querySelectorAll('input[type=checkbox][data-pk]').forEach(c => {
    c.addEventListener('change', () => {
      P.set(c.dataset.pk, c.checked);
      const row = c.closest('.lp-row');
      const dirty = P.isDirty(c.dataset.pk);
      row.classList.toggle('dirty', dirty);
      const name = row.querySelector('.lp-name');
      if (dirty && !name.querySelector('.lp-dot')) name.insertAdjacentHTML('beforeend', ' <i class="lp-dot">·</i>');
      if (!dirty) name.querySelector('.lp-dot')?.remove();
    });
  });
}

// ═══════════════════════════════════════════════════════════
// 单位页：实体检视与全方位控制
// ═══════════════════════════════════════════════════════════
function initUnits() {
  $('unitSearch').addEventListener('input', renderUnits);
  $('purgeZombiesBtn').addEventListener('click', () => {
    let n = 0;
    for (const c of [...state.civs]) {
      if (!c.isDeleted && c.population <= 5 && c.territory.length <= 6 && c.military.power <= 300) {
        killCiv(c, '湮灭于历史长河'); n++;
      }
    }
    addEvent(n ? `天机清尘：${n} 个僵尸文明湮灭` : '无需清扫——无僵尸文明', '#7a828c', 'gold', true);
    renderUnits();
  });
}

function renderUnits() {
  const box = $('unitGroups');
  if (!box) return;
  const q = ($('unitSearch')?.value || '').trim().toLowerCase();
  const alive = state.civs.filter(c => !c.isDeleted);
  const match = (s) => !q || s.toLowerCase().includes(q);

  // 文明
  const civs = alive.filter(c => match(c.name));
  // 军团
  const armies = state.armies.filter(a => !a._dead && match(a.name));
  // 伟业
  const wonders = (state.wonders || []).filter(w => !w.done && match(w.key));

  box.innerHTML = `
    <details class="law-group" open>
      <summary><span class="lg-icon">👥</span> 文明（${civs.length}）<span class="lg-hint">点击展开 · 全属性可编辑</span></summary>
      <div class="lg-params">${civs.map(civCard).join('') || '<div class="empty-hint">无匹配文明</div>'}</div>
    </details>
    <details class="law-group">
      <summary><span class="lg-icon">⚑</span> 军团（${armies.length}）</summary>
      <div class="lg-params">${armies.map(armyCard).join('') || '<div class="empty-hint">无军团（开启军团系统且宣战/常备后出现）</div>'}</div>
    </details>
    <details class="law-group">
      <summary><span class="lg-icon">🏛</span> 在建伟业（${wonders.length}）</summary>
      <div class="lg-params">${wonders.map(w => {
        const civ = state.civsMap.get(w.owner);
        const pct = Math.round((w.progress ?? 0) * 100);
        return `<div class="unit-card"><div class="uc-head"><span>${w.name || w.key}</span><span class="muted small">${civ?.name || '—'} · ${pct}%</span></div></div>`;
      }).join('') || '<div class="empty-hint">无在建伟业</div>'}</div>
    </details>`;

  // 文明卡片交互：展开编辑
  box.querySelectorAll('.uc-editable[data-civ]').forEach(card => {
    card.addEventListener('click', () => {
      const next = card.nextElementSibling;
      if (next?.classList.contains('uc-detail')) next.classList.toggle('open');
    });
  });
  // 军团操作
  box.querySelectorAll('[data-armyop]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const [op, id] = btn.dataset.armyop.split(':');
      const army = armyById(+id);
      if (!army) return;
      if (op === 'focus') { // 相机跳转
        centerOn((cellX(army.cell) + 0.5) * state.grid.cellSize, (cellY(army.cell) + 0.5) * state.grid.cellSize, Math.max(2.5, cam.zoom));
      } else if (op === 'disband') {
        army._dead = true;
        addEvent(`${army.name} 奉旨解散`, '#7a828c', 'war');
        renderUnits();
      } else if (op === 'boost') {
        army.size = Math.min(ARMY_CFG.sizeMax, army.size * 1.3 + 10);
        army.morale = Math.min(1, army.morale + 0.15);
        addEvent(`${army.name} 得天机扩编（${Math.round(army.size)} 兵）`, '#d4a843', 'gold', true);
        renderUnits();
      }
    });
  });
  // 文明定位
  box.querySelectorAll('[data-focusciv]').forEach(btn => {
    btn.addEventListener('click', () => centerOnCell(+btn.dataset.focusciv, Math.max(2.6, cam.zoom)));
  });

  // 文明属性编辑（change 事件委托）
  box.addEventListener('change', (e) => {
    const input = e.target;
    const pk = input.dataset.ucedit;
    if (!pk) return;
    const [field, civId] = pk.split(':');
    const civ = state.civsMap.get(+civId);
    if (!civ) return;
    const v = +input.value;
    const setters = {
      population: () => civ.population = Math.max(1, v),
      tech: () => civ.tech = Math.max(0, v),
      military: () => civ.military.power = Math.max(1, v),
      stability: () => civ.economy.stability = U.clamp(v, 0, 1),
      cohesion: () => civ.cohesion = U.clamp(v, 0, 1),
      food: () => civ.resources.food = Math.max(0, v),
      materials: () => civ.resources.materials = Math.max(0, v),
      energy: () => civ.resources.energy = Math.max(0, v),
    };
    if (setters[field]) { setters[field](); addEvent(`天机阁改写 ${civ.name} 的${{ population: '人口', tech: '科技', military: '军力', stability: '稳定', cohesion: '凝聚力', food: '粮秣', materials: '物料', energy: '能源' }[field]}`, '#d4a843', 'gold'); }
  });
}

function civCard(c) {
  const zombie = c.population <= 5 && c.territory.length <= 6 && c.military.power <= 300;
  return `
    <div class="unit-card uc-editable" data-civ="${c.id}">
      <div class="uc-head">
        <span class="uc-civname"><i class="uc-swatch" style="background:${c.color}"></i>${U.esc(c.name)}${zombie ? ' <span class="uc-zombie" title="人口疆域军力皆枯竭——僵尸文明">⚠</span>' : ''}</span>
        <span class="muted small">${CONFIG.raceNames[c.race]} · ${c.territory.length} 格</span>
      </div>
      <div class="uc-body small muted">${(c.population / 1000).toFixed(1)}k 人 · 军力 ${Math.round(c.military.power)} · ${CONFIG.stages[c.stage].name}</div>
    </div>
    <div class="uc-detail">
      ${[
        ['population', '人口', Math.round(c.population), 1, 1e7, 1],
        ['tech', '科技', Math.round(c.tech * 10) / 10, 0, 5000, 1],
        ['military', '军力', Math.round(c.military.power), 1, 99999, 10],
        ['stability', '稳定', (c.economy.stability * 100).toFixed(0) + '%', 0, 100, 1],
        ['cohesion', '凝聚', (c.cohesion * 100).toFixed(0) + '%', 0, 100, 1],
        ['food', '粮秣', Math.round(c.resources.food), 0, 99999, 10],
        ['materials', '物料', Math.round(c.resources.materials), 0, 99999, 10],
        ['energy', '能源', Math.round(c.resources.energy), 0, 99999, 10],
      ].map(([k, label, val, min, max, step]) => `
        <div class="lp-row"><span class="lp-name">${label}</span>
          <input type="number" class="lp-num" data-ucedit="${k}:${c.id}" value="${String(val).replace('%', '')}" min="${min}" max="${max}" step="${step}">
        </div>`).join('')}
      <div class="uc-ops">
        <button class="mini-btn" data-focusciv="${c.capital.idx}">定位</button>
      </div>
    </div>`;
}

function armyCard(a) {
  const civ = state.civsMap.get(a.civ);
  const duty = DUTIES[a.mission] || DUTIES.garrison;
  return `
    <div class="unit-card">
      <div class="uc-head">
        <span class="uc-civname"><i class="uc-swatch" style="background:${civ?.color || '#888'}"></i>${U.esc(a.name)}</span>
        <span class="muted small">${duty.icon} ${duty.label} · ${Math.round(a.size)} 兵</span>
      </div>
      <div class="uc-body small muted">士气 ${Math.round(a.morale * 100)}% · ${a.exp > 3 ? `老兵+${a.exp.toFixed(0)} · ` : ''}${civ?.name || ''}</div>
      <div class="uc-ops">
        <button class="mini-btn" data-armyop="focus:${a.id}">定位</button>
        <button class="mini-btn" data-armyop="boost:${a.id}">扩编</button>
        <button class="mini-btn" data-armyop="disband:${a.id}">解散</button>
      </div>
    </div>`;
}

// ═══════════════════════════════════════════════════════════
// 中枢页：AI 后端 · 军团 · 命名 · 性能模式 · 遥测
// ═══════════════════════════════════════════════════════════
const DEV_PREFS_KEY = 'fourRealms_devPrefs';
function loadDevPrefs() { try { return JSON.parse(localStorage.getItem(DEV_PREFS_KEY)) || {}; } catch { return {}; } }
function saveDevPrefs(prefs) { try { localStorage.setItem(DEV_PREFS_KEY, JSON.stringify(prefs)); } catch { } }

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
      infoEl.textContent = `神经网络：${Neural.info.version} 已加载 · ${Neural.info.params.toLocaleString()} 参数 · JS↔PyTorch 校验通过（宏观一致率 ${Math.round((agree.macro || 0) * 100)}%）`;
    } else if (Neural.status === 'failed') {
      infoEl.textContent = `神经网络：加载失败（${Neural.failReason}），Q 表后端兜底`;
    } else {
      infoEl.textContent = '神经网络：加载中…';
    }
  }
}

function refreshTacticalStatus() {
  const el = $('tacticalNetStatus');
  if (!el) return;
  // 由 armies.js 的 TacticalNet 注入信息（nn_tactical.js load 后刷新）
  const t = state._tacticalInfo;
  el.textContent = t
    ? `战术神经网：${t.version} 已加载（${t.params.toLocaleString()} 参数 · 决策 ${t.avgMs ?? '—'}ms）`
    : '战术神经网：未加载（军团由规则教师驱动，行为不受影响）';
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

// v7 WASM 性能核心状态
function refreshWasmStatus() {
  const el = $('wasmCoreStatus');
  if (!el) return;
  const w = state._wasmInfo;
  el.textContent = w
    ? `WASM 核心：v${w.version} 已加载（${(w.bytes / 1024).toFixed(1)}KB Rust 寻路引擎 · 军团路径计算加速约 5×）`
    : 'WASM 核心：未加载（JS 引擎驱动，行为不受影响）';
}

function refreshCorePanel() {
  refreshAIBackendUI();
  refreshTacticalStatus();
  refreshNamingStatus();
  refreshWasmStatus();
  const tel = $('telemetryInfo');
  if (tel && state._telemetry) tel.textContent = state._telemetry;
}

function initCore() {
  // AI 后端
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
  Bus.on('aiBackend', refreshAIBackendUI);
  Bus.on('nnNamingReady', refreshNamingStatus);
  Bus.on('tacticalNetReady', refreshTacticalStatus);

  // 军团系统开关
  const armyTgl = $('armySystemToggle');
  armyTgl.checked = !!state.armySystem?.enabled;
  armyTgl.addEventListener('change', () => {
    setArmySystem(armyTgl.checked);
    saveDevPrefs({ ...loadDevPrefs(), armySystem: armyTgl.checked });
  });

  // 神经命名
  const nnTgl = $('nnNamingToggle');
  nnTgl.checked = loadDevPrefs().nnNaming !== false;
  state.nnNaming = nnTgl.checked;
  nnTgl.addEventListener('change', () => {
    state.nnNaming = nnTgl.checked;
    saveDevPrefs({ ...loadDevPrefs(), nnNaming: nnTgl.checked });
    addEvent(nnTgl.checked ? '命名之道重归玄机（神经引擎）' : '命名之道复归古法（词池直取）', '#d4a843', 'civ');
  });
  refreshNamingStatus();

  // 性能模式
  const perfTgl = $('perfModeToggle');
  perfTgl.checked = document.body.classList.contains('perf');
  perfTgl.addEventListener('change', () => {
    document.body.classList.toggle('perf', perfTgl.checked);
    saveDevPrefs({ ...loadDevPrefs(), perf: perfTgl.checked });
    addEvent(perfTgl.checked ? '性能模式开启：毛玻璃与重特效关闭' : '性能模式关闭：全特效恢复', '#5fa8d3', 'gold');
  });

  // 显像管（与底部按钮联动）
  const scan2 = $('scanlineToggle2');
  const syncScan = (on) => { scan2.checked = on; const b = $('scanlineBtn'); if (b) b.classList.toggle('on', on); $('crtEffect').classList.toggle('off', !on); };
  scan2.addEventListener('change', () => syncScan(scan2.checked));
  $('scanlineBtn').addEventListener('click', () => setTimeout(() => syncScan($('crtEffect').classList.contains('off') === false), 0));

  // 遥测
  Bus.on('telemetryTick', () => {
    const el = $('telemetryInfo');
    if (!el) return;
    el.textContent = state._telemetry || '—';
  });
  refreshTacticalStatus();
}

// ═══════════════════════════════════════════════════════════
// 内部工具（沿用 v5 逻辑）
// ═══════════════════════════════════════════════════════════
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
  const size = civ.territory.length;
  const oldCells = [...civ.territory];
  for (const i of oldCells) setOwner(i, 0);
  setOwner(best, civ.id);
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

// 天降军团的工厂桥（armies.js createArmy 未导出——经 register 队列注入）
export const ARMY_FACTORY = {
  createArmyInternal(civ, opts) {
    // armies.js 内部 createArmy 未导出：以 Bus 请托（armies.js 监听执行）
    Bus.emit('createArmyRequest', { civId: civ.id, opts });
  },
};

// ═══════════════════════════════════════════════════════════
// 文明行动（保留 v5）
// ═══════════════════════════════════════════════════════════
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

function refreshPlayerActionSelect() {
  const sel = $('playerActionSelect');
  sel.innerHTML = civOptions(state.playerActionCiv);
  if (!state.playerActionCiv) state.playerActionCiv = +sel.value || null;
  renderPlayerActions();
}

function initPlayerActions() {
  // 存档面板开关
  $('saveLoadBtn').addEventListener('click', () => {
    const panel = $('saveLoadPanel');
    const show = panel.style.display !== 'block';
    panel.style.display = show ? 'block' : 'none';
    if (show) Bus.emit('openSaveLoad');
  });
  $('closeSaveLoad').addEventListener('click', () => $('saveLoadPanel').style.display = 'none');
  // 文明行动面板
  $('playerActionBtn').addEventListener('click', () => {
    const panel = $('playerActionPanel');
    const show = panel.style.display !== 'block';
    panel.style.display = show ? 'block' : 'none';
    if (show) refreshPlayerActionSelect();
  });
  $('closePlayerAction').addEventListener('click', () => $('playerActionPanel').style.display = 'none');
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

// ═══════════════════════════════════════════════════════════
// 工坊入口
// ═══════════════════════════════════════════════════════════
function initWorkshopEntry() {
  $('workshopBtn')?.addEventListener('click', () => {
    import('./workshop.js').then(m => m.openWorkshop()).catch(e => {
      console.warn('工坊打开失败', e);
      addEvent('工坊暂不可用', '#e05252', 'civ');
    });
  });
}
