// ═══════════════════════════════════════════════════════════
// ui.js — 情报面板 / 事件日志 / 世界总览 / 通知 / 结局
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, Bus, addEvent } from './core.js';
import { TERRAIN, RES, RES_INFO, cellX, cellY, worldStats } from './world.js';
import { civStrength, figuresOf, isAtWar, raceTraits, collectMods } from './civs.js';
import { relOf, relLabel, treatiesOf, warsOf } from './diplomacy.js';
import { WAR_DOCTRINES, WAR_GOALS, doctrineOf, warGoalOf } from './warfare.js';
import { WONDER_DEFS, wondersOf } from './wonders.js';
import { hoverInfo } from './render.js';
import { centerOnCell, cam } from './camera.js';
import { currentStrategy } from './ai.js';
import { armyAtCell, commandArmy, armyById, ARMY_CFG, DUTIES } from './armies.js';
import { provincesOf, centralization } from './provinces.js';
import { NameNeural } from './name_neural.js';
import { drawTrend } from './charts.js';

let $ = (id) => document.getElementById(id);
const raceNames = CONFIG.raceNames, ideoNames = CONFIG.ideologyNames;

// ─────────────────────────── 初始化 ───────────────────────────
export function initUI() {
  // 选项卡
  $('tabContainer').addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    state.activeTab = tab.dataset.tab;
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
    const content = document.getElementById(state.activeTab + 'Tab');
    if (content) content.classList.add('active');
    refreshCivPanel(true);
  });

  // 关闭情报
  $('closeInfoBtn').addEventListener('click', () => {
    state.selectedCivId = null;
    Bus.emit('selectCiv', null);
    syncSelectionUI();
  });

  // UI 收纳（按钮在 uiPanel 之外常驻——隐藏面板后仍可点击唤回）
  $('toggleUI').addEventListener('click', () => {
    const panel = $('uiPanel');
    panel.classList.toggle('hidden');
    $('toggleUI').classList.toggle('collapsed', panel.classList.contains('hidden'));
    $('toggleUI').title = panel.classList.contains('hidden') ? '展开情报面板（H 键）' : '收纳情报面板（H 键）';
  });

  Bus.on('selectCiv', (id) => { syncSelectionUI(); });

  // ── v5 集团军：地图点选 / 军令下达 / 面板按钮代理 ──
  Bus.on('mapClick', ({ cell, command }) => {
    if (command && state.commandMode) {
      const ok = commandArmy(state.commandMode, cell);
      state.commandMode = null;           // 无论成败，单次军令后退出
      Bus.emit('commandDone', ok);
      refreshCivPanel(true);
      return;
    }
    if (cell >= 0 && state.armySystem?.enabled) {
      const army = armyAtCell(cell);
      if (army) {
        state.selectedArmyId = army.id;
        state.selectedCivId = army.civ;   // 联动选中其文明（打开情报面板）
        syncSelectionUI();
        return;
      }
    }
    state.selectedArmyId = null;
  });
  $('militaryTab').addEventListener('click', (e) => {
    const cmdBtn = e.target.closest('[data-armycmd]');
    if (cmdBtn) {
      state.commandMode = +cmdBtn.dataset.armycmd;
      addEvent(`军令待发：点击地图指定 ${armyById(state.commandMode)?.name || '集团军'} 的目标`, '#d4a843', 'war');
      return;
    }
    const focusBtn = e.target.closest('[data-armyfocus]');
    if (focusBtn) {
      const a = armyById(+focusBtn.dataset.armyfocus);
      if (a) centerOnCell(a.cell, Math.max(2.2, cam.zoom));
      return;
    }
  });
  Bus.on('commandDone', (ok) => addEvent(ok ? '军令已传达' : '军令被驳回', ok ? '#d4a843' : '#7a828c', 'war'));


  // 事件日志
  Bus.on('event', (ev) => appendEventEntry(ev));
  Bus.on('toast', () => flushToasts());

  // 悬浮提示
  Bus.on('hover', (pos) => {
    const tip = $('tooltip');
    if (!pos) { tip.style.display = 'none'; return; }
    const info = hoverInfo();
    if (!info) { tip.style.display = 'none'; return; }
    let html = '';
    if (info.civ) {
      const civ = state.civsMap.get(info.civ.id);
      html += `<b style="color:${civ.color}">${U.esc(civ.name)}</b><br>`;
      html += `<span class="muted">${raceNames[civ.race]} · ${ideoNames[civ.ideology]} · ${CONFIG.stages[civ.stage].name}</span><br>`;
      html += `疆域 ${civ.territory.length} 格 · 人口 ${U.fmtPop(civ.population)}<br>`;
    }
    html += `<span class="muted">${info.terrain}${info.resource ? ' · ' + info.resource : ''}${info.civ ? ' · 忠诚 ' + Math.round(info.loyalty * 100) + '%' : ''}</span>`;
    tip.innerHTML = html;
    tip.style.display = 'block';
    const x = Math.min(window.innerWidth - 260, pos.x + 14), y = Math.min(window.innerHeight - 90, pos.y + 14);
    tip.style.left = x + 'px'; tip.style.top = y + 'px';
  });

  // 结局
  Bus.on('victory', (v) => {
    $('victoryIcon').textContent = v.type === 'extinct' ? '☠' : '✦';
    $('victoryTitle').textContent = v.title;
    $('victoryDesc').textContent = v.desc + `　（纪元 ${v.turn}）`;
    $('victoryOverlay').classList.remove('hidden');
  });
  $('victoryContinueBtn').addEventListener('click', () => $('victoryOverlay').classList.add('hidden'));

  // 排行点击 / 种族政策按钮（事件委托）
  $('worldOverview').addEventListener('click', (e) => {
    const row = e.target.closest('[data-civ]');
    if (row) { state.selectedCivId = +row.dataset.civ; Bus.emit('selectCiv', state.selectedCivId); }
  });
  $('infoPanel').addEventListener('click', (e) => {
    const link = e.target.closest('[data-goto]');
    if (link) { state.selectedCivId = +link.dataset.goto; Bus.emit('selectCiv', state.selectedCivId); return; }
    const loc = e.target.closest('[data-locate]');
    if (loc && loc.dataset.locate) { const c = state.civsMap.get(+loc.dataset.locate); if (c) centerOnCell(c.capital.idx, 2.5); return; }
    const pol = e.target.closest('[data-policy]');
    if (pol) {
      const [civId, race, value] = pol.dataset.policy.split('|');
      const civ = state.civsMap.get(+civId);
      if (civ) {
        civ.racePolicy[race] = value;
        const labels = { coexist: '和平共处', isolate: '隔离排斥', assimilate: '同化归流', exterminate: '种族灭绝' };
        addEvent(`${civ.name} 对${raceNames[race]}转向【${labels[value]}】`, '#c8a2c8', 'civ');
        refreshCivPanel(true);
      }
      return;
    }
    const assim = e.target.closest('[data-assim]');
    if (assim) {
      const civ = state.civsMap.get(+assim.dataset.assim);
      if (civ) {
        civ.forcedAssimilation = !civ.forcedAssimilation;
        addEvent(`${civ.name} ${civ.forcedAssimilation ? '开启' : '关闭'}强制同化`, '#c8a2c8', 'civ');
        refreshCivPanel(true);
      }
    }
  });

  syncSelectionUI();
}

export function syncSelectionUI() {
  const civ = state.selectedCivId != null ? state.civsMap.get(state.selectedCivId) : null;
  $('infoPanel').classList.toggle('hidden', !civ);
  $('worldOverview').classList.toggle('hidden', !!civ);
  if (civ) refreshCivPanel(true);
  else renderWorldOverview();
}

function appendEventEntry(ev) {
  const box = $('eventEntries');
  const div = document.createElement('div');
  div.className = 'event-entry';
  div.style.borderLeftColor = ev.color;
  div.innerHTML = `<span class="ev-turn">${ev.turn}</span>${U.esc(ev.text)}`;
  box.prepend(div);
  while (box.children.length > CONFIG.performance.maxEvents) box.lastChild.remove();
  $('eventCount').textContent = ` · ${state.events.length}`;
}

function flushToasts() {
  const container = $('toastContainer');
  for (const t of state.toastQueue) {
    const div = document.createElement('div');
    div.className = 'toast';
    div.style.borderLeftColor = t.color;
    div.textContent = t.text;
    container.appendChild(div);
    // v6：悬停暂停驻留（离开后淡出）
    let timer = setTimeout(() => div.remove(), 4200);
    div.addEventListener('mouseenter', () => { clearTimeout(timer); div.classList.add('hold'); });
    div.addEventListener('mouseleave', () => { timer = setTimeout(() => div.remove(), 1200); });
  }
  state.toastQueue.length = 0;
  while (container.children.length > 4) container.firstChild.remove();
}

// ─────────────────────────── 小部件 ───────────────────────────
const kv = (k, v, cls = '') => `<div class="kv"><span class="k">${k}</span><span class="v ${cls}">${v}</span></div>`;
const bar = (v, cls = '') => `<div class="progress-bar"><div class="progress-fill ${cls}" style="width:${U.clamp(v * 100, 0, 100)}%"></div></div>`;
const civLink = (id, name, color) => `<span class="civ-link" data-goto="${id}" style="color:${color}">${U.esc(name)}</span>`;
const locBtn = (id) => `<button class="mini-btn" data-locate="${id}">定位</button>`;

function resourceRow(icon, name, value, rate) {
  return `<div class="resource-bar"><span class="resource-icon ${icon}"></span><span style="width:52px">${name}</span>` +
    `<span style="flex:1">${U.fmt(value, 0)}</span><span class="muted small">+${rate.toFixed(1)}/回</span></div>`;
}

// ─────────────────────────── 世界总览 ───────────────────────────
export function renderWorldOverview() {
  const ws = worldStats();
  const totalPop = state.civs.reduce((a, c) => a + c.population, 0);
  const ranked = [...state.civs].sort((a, b) => civStrength(b) - civStrength(a)).slice(0, 8);
  const waveName = state.wave.index >= 0 ? CONFIG.techWaveConfig.waveNames[state.wave.index] : '前夜';
  const issue = state.issue ? state.issue.type : '—';
  const strengthMax = ranked.length ? Math.max(...ranked.map(civStrength), 1) : 1;
  $('worldOverview').innerHTML = `
    <div class="ov-grid">
      ${kv('文明数', state.civs.length)}
      ${kv('总人口', U.fmtPop(totalPop))}
      ${kv('疆域占比', U.pct(ws.ownedShare))}
      ${kv('技术浪潮', waveName)}
      ${kv('经济周期', CONFIG.cycleNames[state.cycle.phase])}
      ${kv('全球议题', issue)}
    </div>
    ${trendBlock('civ-pop-trend', '四界脉搏', '文明数 · 人口')}
    ${trendBlock('civ-press-trend', '全球压力', '压力 · 战争')}
    <div class="ov-rank">
      <div class="ov-rank-title">四界国势榜</div>
      ${ranked.map((c, i) => `
        <div class="rank-row" data-civ="${c.id}">
          <span class="rank-num">${i + 1}</span>
          <span class="rank-dot" style="background:${c.color};color:${c.color}"></span>
          <span class="rank-name">${U.esc(c.name)}</span>
          <span class="muted small">${raceNames[c.race]}</span>
          <span class="rank-val">${Math.round(civStrength(c))}</span>
        </div>
        <div class="progress-bar" style="height:3px;margin:-1px 0 2px 26px;width:calc(100% - 26px)"><div class="progress-fill" style="width:${U.clamp(civStrength(c) / strengthMax * 100, 2, 100)}%;background:${c.color};box-shadow:none"></div></div>`).join('') || '<div class="empty-hint">四界尚无文明</div>'}
    </div>`;
  drawOverviewTrends();
}

function trendBlock(id, title, legend) {
  // 采样未足时显示占位说明，避免空黑块
  if (!state.history || state.history.length < 2) {
    return `<div class="trend-block"><div class="trend-title">${title}<span class="trend-legend">${legend}</span></div>
      <div class="trend-hint">史笔采样中……（约 1 纪元后成图）</div></div>`;
  }
  return `<div class="trend-block">
    <div class="trend-title">${title}<span class="trend-legend">${legend}</span></div>
    <canvas class="trend-canvas" id="${id}"></canvas>
  </div>`;
}

// 采样序列 → 图表数据（补齐缺失回合的最近值，保证时间轴均匀）
function seriesOf(key) {
  return state.history.map(h => ({ turn: h.turn, v: h[key] ?? 0 }));
}

function drawOverviewTrends() {
  const h = state.history;
  if (!h || h.length < 2) return;
  const popCanvas = $('civ-pop-trend');
  const pressCanvas = $('civ-press-trend');
  if (!popCanvas || !pressCanvas) return;
  // 图一「四界脉搏」：文明数（翠绿主序）+ 世界人口（鎏金副序，归零基线各自归一 → 走势可比）
  drawTrend(popCanvas, seriesOf('civs'), { color: '#7bd88f', zeroBase: true });
  drawTrend(popCanvas, seriesOf('pop'), { color: 'rgba(238,192,106,0.8)', fill: false, clear: false, zeroBase: true });
  // 图二「全球压力」：压力（橙红主序，临界参考线）+ 活跃战争数（赤红副序）
  drawTrend(pressCanvas, seriesOf('pressure'), {
    color: '#e0865c', zeroBase: true, refValue: CONFIG.globalPressure.maxPressure * 0.8, refColor: 'rgba(224,82,82,0.35)',
  });
  drawTrend(pressCanvas, seriesOf('wars'), { color: 'rgba(233,112,112,0.85)', fill: false, clear: false, zeroBase: true });
}

// ─────────────────────────── 情报面板 ───────────────────────────
const TAB_RENDER = {
  overview: renderOverview,
  diplomacy: renderDiplomacy,
  development: renderDevelopment,
  government: renderGovernment,
  military: renderMilitary,
  wonders: renderWonders,
  economy: renderEconomy,
  colonies: renderColonies,
  treaties: renderTreaties,
  figures: renderFigures,
  genocide: renderGenocide,
  pressure: renderPressure,
  causality: renderCausality,
  memetics: renderMemetics,
  techwave: renderTechwave,
  globalissues: renderIssues,
  chronicle: renderChronicle,
};

export function refreshCivPanel(force = false) {
  const civ = state.selectedCivId != null ? state.civsMap.get(state.selectedCivId) : null;
  if (!civ || civ.isDeleted) {
    if (state.selectedCivId != null) { state.selectedCivId = null; syncSelectionUI(); }
    return;
  }
  $('civName').innerHTML = `<span style="color:${civ.color};text-shadow:0 0 10px ${U.rgba(civ.color, 0.5)}">${U.esc(civ.name)}</span>
    <span class="muted small">${raceNames[civ.race]} · ${ideoNames[civ.ideology]} · 建国${state.gameTime - civ.born}回</span>`;
  const fn = TAB_RENDER[state.activeTab] || renderOverview;
  const box = document.querySelector(`#${state.activeTab}Tab > div`);
  if (box) box.innerHTML = fn(civ);
}

// ── 概览 ──
function renderOverview(civ) {
  const mods = civ._mods || {};
  const stage = CONFIG.stages[civ.stage];
  const next = CONFIG.stages[civ.stage + 1];
  const stageP = next ? (civ.tech - stage.tech) / (next.tech - stage.tech) : 1;
  const wars = warsOf(civ.id);
  const figs = figuresOf(civ.id);
  const memes = state.memes.filter(m => m.hosts.has(civ.id));
  const avgLoy = Math.round((civ._avgLoyalty || 0) * 100);
  const strat = currentStrategy(civ);
  const wsLine = civ._fromWorkshop ? kv('出身', '<span style="color:#d4a843">✦ 工坊出品</span>' + workshopTraitText(civ.workshopMods)) : '';
  return `
    <div style="text-align:center;margin-bottom:6px"><span class="stage-indicator stage-${['gather','agri','industry','info','eco','stellar'][civ.stage]}">${stage.icon} ${stage.name}</span></div>
    ${wsLine}
    ${strat ? kv('当前国策', `<span style="color:${strat.color}">${strat.icon} ${strat.name}</span> <span class="muted small">${strat.desc}</span>`) : ''}
    ${next ? kv('时代演进', `${stageP >= 0 ? Math.round(stageP * 100) : 0}%`, '') + bar(Math.max(0, stageP)) : kv('时代演进', '已至巅峰', 'good')}
    ${kv('人口', U.fmtPop(civ.population) + ` / ${U.fmtPop(civ.popCap)}`)}
    ${kv('疆域', civ.territory.length + ' 格')}
    ${kv('平均忠诚', avgLoy + '%', avgLoy > 50 ? 'good' : 'bad')}
    ${kv('首都', `(${civ.capital.x}, ${civ.capital.y})`, '')}
    <div style="margin-top:8px" class="small muted">— 资源 —</div>
    ${resourceRow('food', '粮秣', civ.resources.food, civ.prodCache.food)}
    ${resourceRow('materials', '物料', civ.resources.materials, civ.prodCache.materials)}
    ${resourceRow('energy', '能源', civ.resources.energy, civ.prodCache.energy)}
    ${resourceRow('technology', '知识', civ.resources.techRes, civ.prodCache.techRes)}
    <div style="margin-top:8px" class="small muted">— 国势 —</div>
    ${kv('稳定度', Math.round(civ.economy.stability * 100) + '%', civ.economy.stability > 0.5 ? 'good' : 'bad')}${bar(civ.economy.stability)}
    ${kv('凝聚力', Math.round(civ.cohesion * 100) + '%')}${bar(civ.cohesion, 'gold')}
    ${kv('民心', Math.round(civ.economy.happiness * 100) + '%')}${bar(civ.economy.happiness)}
    ${kv('文化', Math.round(civ.culture * 100) + '%')}${bar(Math.min(1, civ.culture))}
    ${kv('交战状态', wars.length ? `与 ${wars.map(w => { const doc = WAR_DOCTRINES[doctrineOf(civ.id, w.rel)]; return U.esc(state.civsMap.get(w.enemy)?.name || '?') + (doc ? `（${doc.icon}${doc.name}）` : ''); }).join('、')} 交战中` : '和平', wars.length ? 'bad' : 'good')}
    ${kv('当前学说', currentDoctrineText(civ))}
    ${kv('伟业工程', wonderSummary(civ))}
    ${civ.overlord ? kv('宗主', civLink(civ.overlord, state.civsMap.get(civ.overlord)?.name || '?', '#aa80ff')) : ''}
    ${figs.length ? kv('在世伟人', figs.map(f => `<span style="color:${f.color}">${f.typeName}·${U.esc(f.name)}</span>`).join('、')) : ''}
    ${memes.length ? kv('流行思潮', memes.map(m => `<span style="color:${m.color}">${U.esc(m.name)}</span>`).join('、')) : ''}
    ${civ.goldenAge > 0 ? kv('黄金时代', `${civ.goldenAge} 回`, 'good') : ''}
    ${(civ.darkAge || 0) > 60 ? kv('黑暗时代', `${civ.darkAge} 回`, 'bad') : ''}
    ${kv('战功', `胜 ${civ.stats.battlesWon} / 负 ${civ.stats.battlesLost}`)}`;
}

// 当前交战学说一览（概览用）
function currentDoctrineText(civ) {
  const wars = warsOf(civ.id);
  if (!wars.length) return '—';
  return wars.map(w => {
    const d = WAR_DOCTRINES[doctrineOf(civ.id, w.rel)];
    const e = state.civsMap.get(w.enemy);
    return d ? `<span style="color:${d.color}">${d.icon}${d.name}</span> 对${U.esc(e?.name || '?')}` : '—';
  }).join(' · ');
}
// 伟业工程概要（概览用）
function wonderSummary(civ) {
  const mine = wondersOf(civ.id);
  if (!mine.length) return '—';
  return mine.map(w => {
    const def = WONDER_DEFS[w.key];
    if (!def) return '';
    return w.done ? `<span style="color:${def.color}">${def.icon}${def.name}（已落成）</span>` : `<span style="color:${def.color}">${def.icon}${def.name} ${Math.round(w.progress / w.need * 100)}%</span>`;
  }).join(' · ');
}

// ── 外交 ──
// 邦交分构成拆解（事后解释性展示，数值与 diplomacy.js 的动力学一致）
function opinionFactors(civ, o) {
  const r = relOf(civ.id, o.id);
  const f = [];
  if (r.war) f.push(['交战中', -40, 'bad']);
  const TT = { alliance: ['同盟', 18, 'good'], non_aggression: ['互不侵犯', 10, 'good'], tech_share: ['科技共享', 6, 'good'], cultural_exchange: ['文化交流', 5, 'good'], economic_union: ['经济同盟', 8, 'good'], resource_aid: ['资源援助', 7, 'good'], reparation: ['战败赔款', -14, 'bad'], vassal: ['附庸关系', 12, 'good'] };
  for (const t of treatiesOf(civ.id)) {
    if (t.a !== o.id && t.b !== o.id) continue;
    const info = TT[t.type]; if (info) f.push(info);
  }
  const rp = civ.racePolicy?.[o.race];
  if (rp === 'exterminate') f.push(['种族敌策', -22, 'bad']);
  else if (rp === 'isolate') f.push(['隔离政策', -8, 'bad']);
  else if (rp === 'assimilate') f.push(['同化企图', -4, 'bad']);
  const pw = civStrength(civ) / Math.max(1, civStrength(o));
  if (pw < 0.6) f.push(['忌惮强邻', -6, 'bad']);
  else if (pw > 1.8) f.push(['轻视弱邦', 4, 'good']);
  const route = (state.tradeRoutes || []).find(t => (t.a === civ.id && t.b === o.id) || (t.a === o.id && t.b === civ.id));
  if (route) f.push(['商路往来', Math.round(route.strength * 6), 'good']);
  return f;
}

function renderDiplomacy(civ) {
  const rels = [];
  for (const o of state.civs) {
    if (o.id === civ.id || o.isDeleted) continue;
    const r = relOf(civ.id, o.id);
    if (!r.contact && Math.abs(r.score) < 10 && !r.war) continue; // 未接触的略过
    const lab = relLabel(r);
    const score = Math.round(r.score);
    const factors = opinionFactors(civ, o).slice(0, 5);
    rels.push(`
      <div class="diplomacy-item ${lab.cls}">
        <div style="display:flex;justify-content:space-between">
          ${civLink(o.id, o.name, o.color)}
          <span class="badge" style="color:${lab.cls === 'war' ? '#e05252' : lab.cls === 'alliance' ? '#52b788' : '#c8a2c8'};border-color:currentColor">${lab.text}</span>
        </div>
        ${bar((score + 100) / 200)}
        <div class="small muted">邦交 ${score} · ${raceNames[o.race]} · 国势 ${Math.round(civStrength(o))}</div>
        ${factors.length ? `<div class="small" style="margin-top:3px;opacity:0.85">${factors.map(([n, d, c]) => `<span class="op-chip ${c}">${n} ${d > 0 ? '+' : ''}${d}</span>`).join('')}</div>` : ''}
      </div>`);
  }
  const vassals = state.civs.filter(c => c.overlord === civ.id);
  return (civ.overlord ? `<div class="diplomacy-item vassal">附庸于 ${civLink(civ.overlord, state.civsMap.get(civ.overlord)?.name || '?', '#aa80ff')}</div>` : '') +
    (vassals.length ? `<div class="diplomacy-item vassal">附庸：${vassals.map(v => civLink(v.id, v.name, v.color)).join('、')}</div>` : '') +
    (rels.join('') || '<div class="empty-hint">尚未与任何文明接触</div>');
}

// ── 发展 ──
function renderDevelopment(civ) {
  const next = CONFIG.stages[civ.stage + 1];
  const t = raceTraits(civ.race);
  const ideo = CONFIG.ideologyEffects[civ.ideology];
  return `
    ${kv('科技水平', civ.tech.toFixed(1) + (next ? `（下一时代需 ${next.tech}）` : ''))}
    ${kv('智慧', Math.round(civ.wisdom))}
    ${kv('改革次数', civ.reforms + ' 次')}
    ${kv('粮食产出', '+' + civ.prodCache.food.toFixed(2))}
    ${kv('物料产出', '+' + civ.prodCache.materials.toFixed(2))}
    ${kv('能源产出', '+' + civ.prodCache.energy.toFixed(2))}
    ${kv('知识产出', '+' + civ.prodCache.techRes.toFixed(2))}
    ${kv('人口承载上限', U.fmtPop(civ.popCap))}
    <div style="margin-top:8px" class="small muted">— 种族天赋 —</div>
    <div class="small">稳定×${t.stability.toFixed(1)} 增长×${t.growthRate.toFixed(1)} 军事×${t.military.toFixed(1)} 外交×${t.diplomacy.toFixed(1)} 适应×${t.adaptability.toFixed(1)}</div>
    <div style="margin-top:6px" class="small muted">— 政体特性 —</div>
    <div class="small"><span style="color:#52b788">＋${ideo.positiveTrait}</span> · <span style="color:#e05252">－${ideo.negativeTrait}</span></div>`;
}

// ── 中央政府 ──
function renderGovernment(civ) {
  const L = civ.leader;
  const qual = L.quality > 0.75 ? ['雄才大略', 'good'] : L.quality > 0.5 ? ['中人之姿', ''] : L.quality > 0.3 ? ['才具平庸', ''] : ['昏聩误国', 'bad'];
  const P = civ.policies;
  // v7 地方政府（州府制）
  const provs = provincesOf(civ.id);
  const central = centralization();
  const centralTxt = central > 0.75 ? '高度集权' : central > 0.55 ? '中央主导' : central > 0.35 ? '中央与地方共治' : '封建分权';
  const provBlock = provs.length ? `
    <div style="margin-top:8px" class="small muted">— 地方政府 · ${provs.length} 州 —</div>
    ${provs.map(p => `
      <div style="margin:4px 0;padding:5px 7px;border:1px solid rgba(214,178,94,0.18);border-radius:5px;background:rgba(20,24,30,0.45)">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <span style="color:#e8d5a3;font-weight:600">⌂ ${U.esc(p.name)}</span>
          <span class="small ${p.unrest > 0.6 ? 'bad' : p.unrest > 0.35 ? '' : 'good'}">骚乱 ${Math.round(p.unrest * 100)}%</span>
        </div>
        <div class="small" style="display:flex;gap:8px;margin-top:3px;color:#aab4c0">
          <span>督 ${U.esc(p.governor.name)}</span>
          <span>才 ${Math.round(p.governor.admin * 100)}</span>
          <span class="${p.governor.loyalty < 0.35 ? 'bad' : ''}">忠 ${Math.round(p.governor.loyalty * 100)}%</span>
          <span>${p.cells.length} 格</span>
        </div>
        <div style="display:flex;gap:5px;margin-top:3px" class="small">
          <span style="color:#9fb8d4">自治 ${Math.round(p.autonomy * 100)}%</span>
          <span style="color:#c9b28a">上缴 ${Math.round(p.taxRate * 100)}%</span>
          <span style="color:#8fd4a9">民兵 ${Math.round(p.militia * 100)}%</span>
        </div>
      </div>`).join('')}
    <div class="small muted" style="margin-top:5px">州府就近牧民；总督贤则地方安，骚乱高则恐生自立之心。中央集权度可在天机阁·经纬阁调整。</div>`
    : `<div style="margin-top:8px" class="small muted">— 地方政府 —</div><div class="small muted">疆域尚小，中央直辖（${civ.territory.length}/${14} 格后设州）</div>`;
  return `
    ${kv('元首', U.esc(L.name), '')}
    ${kv('在位', Math.round((state.gameTime - L.since)) + ' 回 · ' + L.age + ' 岁')}
    ${kv('才干', qual[0], qual[1])}${bar(L.quality)}
    <div style="margin-top:8px" class="small muted">— 国策 —</div>
    ${kv('税率', Math.round(P.tax * 100) + '%', P.tax > 0.4 ? 'bad' : '')}${bar(P.tax / 0.6, 'gold')}
    ${kv('科研投入', Math.round(P.research * 100) + '%')}${bar(P.research)}
    ${kv('军费投入', Math.round(P.military * 100) + '%')}${bar(P.military)}
    <div style="margin-top:8px" class="small muted">— 制度 —</div>
    ${kv('政体', ideoNames[civ.ideology])}
    ${kv('中央集权', centralTxt)}${bar(central, 'gold')}
    ${kv('改革', civ.reforms + ' 次')}
    ${kv('黄金时代', civ.goldenAge > 0 ? `${civ.goldenAge} 回` : '—', civ.goldenAge > 0 ? 'good' : '')}
    ${kv('黑暗时代', (civ.darkAge || 0) > 0 ? `${civ.darkAge} 回${(civ.darkAge || 0) >= 120 ? '（长夜中）' : ''}` : '—', (civ.darkAge || 0) > 60 ? 'bad' : '')}
    ${provBlock}
    <div class="small muted" style="margin-top:6px">${ideoNames[civ.ideology]}将影响领袖更替方式与国势。</div>`;
}

// ── 军事 ──
function renderMilitary(civ) {
  const wars = warsOf(civ.id);
  const M = civ.military;
  const fatigueCls = M.fatigue > CONFIG.warFatigue.thresholdCritical ? 'bad' : M.fatigue > CONFIG.warFatigue.thresholdHigh ? '' : 'good';
  return `
    ${renderArmiesBlock(civ)}
    ${kv('军力', Math.round(M.power))}
    ${kv('士气', Math.round(M.morale * 100) + '%')}${bar(M.morale)}
    ${kv('战争疲劳', Math.round(M.fatigue) + ' / 100', fatigueCls)}${bar(M.fatigue / 100, 'red')}
    ${kv('占领损耗', Math.round((1 - (civ._occPenalty ?? 1)) * 100) + '% 产出折损', (civ._occPenalty ?? 1) < 0.85 ? 'bad' : '')}
    <div style="margin-top:8px" class="small muted">— 进行中的战争 —</div>
    ${wars.map(w => {
      const e = state.civsMap.get(w.enemy);
      if (!e) return '';
      const my = w.rel.a === civ.id ? w.rel.warScoreA : w.rel.warScoreB;
      const their = w.rel.a === civ.id ? w.rel.warScoreB : w.rel.warScoreA;
      const myDoc = WAR_DOCTRINES[doctrineOf(civ.id, w.rel)] || null;
      const theirDoc = WAR_DOCTRINES[doctrineOf(w.enemy, w.rel)] || null;
      const goal = WAR_GOALS[warGoalOf(w.rel)];
      const warAge = w.rel.warSince != null ? state.gameTime - w.rel.warSince : 0;
      const initiator = w.rel.goalBy === civ.id;
      return `<div class="faction-item war">
        <div style="display:flex;justify-content:space-between">${civLink(e.id, e.name, e.color)}${locBtn(e.id)}</div>
        <div class="small">战果 ${my} : ${their} · 敌军军力 ${Math.round(e.military.power)} · 敌方疲劳 ${Math.round(e.military.fatigue)} · 历时 ${warAge} 回</div>
        <div style="margin:4px 0 2px" class="doc-line">
          <span class="doc-chip" style="${myDoc ? `border-color:${myDoc.color};color:${myDoc.color}` : ''}">${myDoc ? myDoc.icon + ' ' + myDoc.name : '未定学说'}</span>
          <span class="small muted">对</span>
          <span class="doc-chip" style="${theirDoc ? `border-color:${theirDoc.color};color:${theirDoc.color}` : ''}">${theirDoc ? theirDoc.icon + ' ' + theirDoc.name : '未定学说'}</span>
        </div>
        <div class="small">${goal.icon} ${initiator ? '我方' : '敌方'}发起·${goal.name} —— ${goal.desc}</div>
        ${myDoc ? `<div class="small muted">${myDoc.desc}</div>` : ''}
      </div>`;
    }).join('') || '<div class="empty-hint">四海升平，无有战事</div>'}
    <div style="margin-top:8px" class="small muted">— 战绩 —</div>
    ${kv('胜/负', civ.stats.battlesWon + ' / ' + civ.stats.battlesLost)}
    ${kv('拓土/失土', civ.stats.cellsTaken + ' / ' + civ.stats.cellsLost)}
    ${kv('宣战次数', civ.stats.wars)}
    <div class="small muted" style="margin-top:6px">学说由决策 AI 依战局选换：军力与战果领先时倾向闪击/围攻；劣势转守御或游击。和约条款依战争目标与战果自动拟定。军团任务由战术神经网自主决策，玩家军令优先。</div>`;
}

// 工坊文明特性摘要（概览页出身行）
const WS_TRAIT_NAMES = { military: '军事', economy: '经济', techRate: '科技', growth: '增长', stability: '稳定', diplomacy: '外交', culture: '文化' };
function workshopTraitText(traits) {
  if (!traits) return '';
  const parts = [];
  for (const [k, v] of Object.entries(traits)) {
    if (v) parts.push(`${WS_TRAIT_NAMES[k] || k}${v > 0 ? '+' : ''}${Math.round(v * 100)}%`);
  }
  return parts.length ? ` <span class="muted small">${parts.join(' · ')}</span>` : '';
}

// ── 集团军（v6 常备军团 · 任务谱）──
const MISSION_LABEL = { advance: '推进', siege: '围攻', intercept: '截击', defend: '戍边', suppress: '维稳', drill: '演训', rest: '休整', retreat: '溃退', garrison: '待命' };
const MISSION_ICON = { advance: '⚔', siege: '⚑', intercept: '✖', defend: '⛨', suppress: '✚', drill: '♻', rest: '💤', retreat: '▸', garrison: '·' };
function renderArmiesBlock(civ) {
  if (!state.armySystem?.enabled) {
    return `<div class="small muted" style="margin-top:10px">◇ 常备军团系统未开启 —— 可在天机阁（G 键）→ 中枢 中启用。开启后军团常备戍边、战时动员。</div>`;
  }
  const mine = state.armies.filter(a => a.civ === civ.id && !a._dead);
  if (!mine.length) return `<div class="empty-hint" style="margin-top:8px">尚无军团（和平期将按军力建制常备）</div>`;
  return `<div class="small muted" style="margin-top:12px">— 常备军团（${mine.length}/${state.armySystem.maxPerCiv ?? 4}） —</div>` +
    mine.map(a => {
      const sel = state.selectedArmyId === a.id;
      return `<div class="faction-item ${sel ? 'war' : ''}" style="${sel ? 'outline:1px dashed rgba(255,255,255,0.5)' : ''}">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <span>${MISSION_ICON[a.mission] || '·'} ${U.esc(a.name)} <span class="muted small">· ${MISSION_LABEL[a.mission] || '待命'}${a.manualUntil > state.gameTime ? ' · 奉敕' : ''}</span></span>
          <span class="small">${Math.round(a.size)} 兵 · 士气 ${Math.round(a.morale * 100)}%${a.exp > 3 ? ` · 老兵+${a.exp.toFixed(0)}` : ''}</span>
        </div>
        <div style="display:flex;gap:6px;margin-top:4px">
          <button class="mini-btn" data-armyfocus="${a.id}">定位</button>
          <button class="mini-btn" data-armycmd="${a.id}">军令</button>
        </div>
      </div>`;
    }).join('') +
    `<div class="small muted">军令：点「军令」后点击地图任意格——敌境则挥师征伐，己方低忠地则驻防维稳。敕令一封，千里转进。</div>`;
}

// ── 伟业（v4）──
function renderWonders(civ) {
  const mine = wondersOf(civ.id);
  const all = state.wonders || [];
  const mineHtml = mine.length ? mine.map(w => wonderBox(w, civ.id)).join('') : `<div class="empty-hint">尚无在建或已成的伟业。内政/守成型国策的文明更积极兴工。</div>`;
  const others = all.filter(w => w.owner !== civ.id);
  const othersHtml = others.length ? others.map(w => wonderBox(w, civ.id)).join('') : '';
  return `
    <div class="small muted" style="margin-bottom:4px">四界伟业 —— 举国兴建、先成者得之的传世工程。</div>
    <div style="margin-top:2px" class="small muted">— 本国工程 —</div>
    ${mineHtml}
    ${others.length ? `<div style="margin-top:8px" class="small muted">— 四界工程 —</div>${othersHtml}` : ''}
    ${kv('世界已落成', (state.stats.wonders || 0) + ' / 7 座', (state.stats.wonders || 0) > 0 ? 'good' : '')}
    <div class="small muted" style="margin-top:6px">伟业在建时工地画进度弧；战乱与动荡拖慢工期，工地被占则停摆。国灭则工程荒废、奇观崩塌。</div>`;
}
function wonderBox(w, viewerId) {
  const def = WONDER_DEFS[w.key];
  if (!def) return '';
  const owner = state.civsMap.get(w.owner);
  const p = U.clamp(w.progress / w.need, 0, 1);
  const effectText = Object.entries(def.mods || {}).map(([k, v]) => {
    const names = { economy: '经济', trade: '贸易', culture: '文化', assimilation: '同化', stability: '稳定', growth: '生长', military: '军力', defense: '守备', morale: '士气', techRate: '科研', recovery: '恢复力' };
    return `${names[k] || k} +${Math.round(v * 100)}%`;
  }).join(' · ');
  return `<div class="wonder-item ${w.done ? 'done' : ''}">
    <div style="display:flex;justify-content:space-between;align-items:center">
      <b style="color:${def.color}">${def.icon} ${def.name}</b>
      <span class="badge" style="color:${def.color};border-color:${def.color}">${w.done ? '已落成' : Math.round(p * 100) + '%'}</span>
    </div>
    <div class="small" style="margin:2px 0">${owner ? civLink(owner.id, owner.name, owner.color) : '？'} ${w.stalled && !w.done ? '<span style="color:#e0a052">（工地失陷·停摆）</span>' : ''}</div>
    ${w.done ? '' : bar(p, 'gold')}
    <div class="small muted">${def.desc}</div>
    ${effectText ? `<div class="small">${effectText}</div>` : ''}
  </div>`;
}

// ── 经济 ──
function renderEconomy(civ) {
  const cyc = CONFIG.cycleNames[state.cycle.phase];
  const routes = (state.tradeRoutes || []).filter(r => r.a === civ.id || r.b === civ.id);
  const bubble = state.cycle.bubble;
  return `
    ${kv('经济周期', cyc, state.cycle.phase === 'prosperity' ? 'good' : state.cycle.phase === 'depression' ? 'bad' : '')}
    ${bubble > 1.0 ? kv('泡沫程度', (bubble).toFixed(2), 'bad') + bar(Math.min(1, bubble / 1.5), 'red') : ''}
    ${kv('贸易路线', routes.length + ' 条')}
    ${routes.length ? `<div class="small muted">${routes.map(r => { const o = state.civsMap.get(r.a === civ.id ? r.b : r.a); return o ? civLink(o.id, o.name, o.color) : ''; }).join(' · ')}</div>` : ''}
    <div style="margin-top:8px" class="small muted">— 每回合成流 —</div>
    ${resourceRow('food', '粮秣', civ.resources.food, civ.prodCache.food)}
    ${resourceRow('materials', '物料', civ.resources.materials, civ.prodCache.materials)}
    ${resourceRow('energy', '能源', civ.resources.energy, civ.prodCache.energy)}
    ${kv('仓储上限', Math.round(300 + civ.tech * 2.2 + civ.reforms * 40))}
    ${kv('殖民地进贡', civ.colonies.length ? '+' + (0.09 * civ.colonies.filter(c => c.health > 0.4).length).toFixed(1) : '—')}`;
}

// ── 殖民地 ──
function renderColonies(civ) {
  if (!civ.colonies.length) return `<div class="empty-hint">尚无殖民地${civ.colonyCooldown > 0 ? `（远征筹备中 ${civ.colonyCooldown} 回）` : ''}</div>`;
  return civ.colonies.map(col => {
    const cls = col.health > 0.6 ? 'colony-healthy' : col.health > 0.35 ? 'colony-warning' : 'colony-danger';
    return `<div class="colony-item ${cls}">
      <div style="display:flex;justify-content:space-between"><b>${U.esc(col.name)}</b><span class="small muted">${state.gameTime - col.founded} 回</span></div>
      ${kv('健康度', Math.round(col.health * 100) + '%')}${bar(col.health, col.health > 0.6 ? 'green' : 'red')}
      ${kv('补给线', Math.round(col.supply * 100) + '%')}${bar(col.supply, col.supply > 0.5 ? 'green' : 'red')}
      ${kv('驻军', Math.round(col.garrison))}
    </div>`;
  }).join('');
}

// ── 条约 ──
function renderTreaties(civ) {
  const list = treatiesOf(civ.id);
  if (!list.length) return '<div class="empty-hint">未缔结任何条约</div>';
  return list.map(t => {
    const o = state.civsMap.get(t.a === civ.id ? t.b : t.a);
    const remain = Math.max(0, t.expires - state.gameTime);
    return `<div class="faction-item ${t.type === 'alliance' ? 'alliance' : t.type === 'vassal' ? 'vassal' : t.type === 'reparation' ? 'war' : 'trade'}">
      <div style="display:flex;justify-content:space-between">
        ${o ? civLink(o.id, o.name, o.color) : '？'}
        <span class="badge" style="color:#5fa8d3;border-color:#5fa8d3">${CONFIG.treatyNames[t.type]}</span>
      </div>
      <div class="small muted">余 ${remain} 回${t.type === 'vassal' && civ.overlord === o?.id ? ' · 我方为附庸' : ''}</div>
    </div>`;
  }).join('');
}

// ── 伟人 ──
function renderFigures(civ) {
  const figs = figuresOf(civ.id);
  if (!figs.length) return `<div class="empty-hint">当世无伟人降世。提高科技与人口可提升降临概率。</div>`;
  return figs.map(f => {
    const age = state.gameTime - f.born;
    return `<div class="faction-item" style="border-left:3px solid ${f.color}">
      <div style="display:flex;justify-content:space-between"><b style="color:${f.color}">${f.typeName} · ${U.esc(f.name)}</b><span class="small muted">${age}/${f.lifespan}回</span></div>
      ${bar(age / f.lifespan)}
      <div class="small muted">${effectText(f)}</div>
    </div>`;
  }).join('');
}
function effectText(f) {
  const map = { techRate: '科研', military: '军力', morale: '士气', stability: '稳定', diplomacy: '外交', economy: '经济', trade: '贸易', culture: '文化' };
  return Object.entries(f.effects).map(([k, v]) => `${map[k] || k} +${Math.round(v * 100)}%`).join(' · ');
}

// ── 种族政策 ──
function renderGenocide(civ) {
  const opts = [['coexist', '和平共处'], ['isolate', '隔离排斥'], ['assimilate', '同化归流'], ['exterminate', '种族灭绝']];
  return `
    <div class="small muted" style="margin-bottom:6px">对本国治下及邻近各族的整体国策。极端政策将推高全球压力、激化四界矛盾。</div>
    ${CONFIG.races.filter(r => r !== civ.race).map(race => {
      const cur = civ.racePolicy[race];
      return `<div class="policy-item">
        <div style="margin-bottom:4px"><span class="race-${race}">${raceNames[race]}</span></div>
        <div class="chron-filter">
          ${opts.map(([v, label]) => `<span class="tab ${cur === v ? 'active' : ''}" data-policy="${civ.id}|${race}|${v}" style="${v === 'exterminate' && cur === v ? 'border-color:#e05252;color:#e05252' : ''}">${label}</span>`).join('')}
        </div>
      </div>`;
    }).join('')}
    <div class="policy-item" style="margin-top:8px">
      <button class="${civ.forcedAssimilation ? 'danger' : ''}" data-assim="${civ.id}">强制同化：${civ.forcedAssimilation ? '开启中（点击关闭）' : '已关闭（点击开启）'}</button>
      <div class="small muted" style="margin-top:4px">强制同化将大幅提升文化渗透速率，但易激起反抗。</div>
    </div>`;
}

// ── 全球压力 ──
function renderPressure(civ) {
  const GP = CONFIG.globalPressure;
  const phaseNames = { stable: ['稳定', 'good'], warning: ['警觉', ''], crisis: ['危机', 'bad'], critical: ['临界', 'bad'] };
  const [pn, pc] = phaseNames[state.pressurePhase];
  const carrying = Math.round(3000 + state.civs.reduce((a, c) => a + c.tech * 50 + c.reforms * 200, 0));
  const totalPop = state.civs.reduce((a, c) => a + c.population, 0);
  const myCE = civ.ceAvg.toFixed(2);
  return `
    ${kv('全球压力', Math.round(state.globalPressure) + ' / ' + GP.maxPressure, pc)}${bar(state.globalPressure / GP.maxPressure, 'red')}
    ${kv('当前相位', pn, pc)}
    ${kv('本文明熵贡献', myCE + '/回（30回均值）')}
    ${kv('世界承载上限', U.fmtPop(carrying))}
    ${kv('世界总人口', U.fmtPop(totalPop), totalPop > carrying ? 'bad' : 'good')}
    ${kv('悖论裂隙', state.causality.rifts.length + ' 处', state.causality.rifts.length ? 'bad' : 'good')}
    ${kv('和谐进度', state.harmony.counter + ' / ' + GP.harmonyRequiredTurns + ' 回')}
    <div class="small muted" style="margin-top:6px">战争、人口与工业皆推升全球压力。压力满溢将引发天倾之灾；若各族文明智慧足够，则可能触及技术奇点。</div>`;
}

// ── 因果律 ──
function renderCausality(civ) {
  const C = CONFIG.causality;
  const acts = [
    ['因果回溯', C.revertCost, '时间倒流至上一锚点'],
    ['历史重构', C.eraseCost, '将该文明从历史中抹除（会产生裂隙）'],
    ['制度改革', C.reformCost, '目标文明焕然一新'],
    ['技术加速', C.techBoostCost, '目标文明科技跃进'],
  ];
  return `
    ${kv('可用因果点', state.causality.points + ' ✦', 'good')}
    ${kv('时间锚点', state.causality.snapshots.length + ' 个')}
    <div style="margin-top:8px" class="small muted">— 因果操作（在天机阁执行） —</div>
    ${acts.map(([n, c, d]) => `<div class="policy-item"><b>${n}</b> <span style="color:${state.causality.points >= c ? '#d4a843' : '#666'}">· ${c}✦</span><div class="small muted">${d}</div></div>`).join('')}
    <div class="small muted" style="margin-top:6px">因果点来源：科技突破、和平缔结、黄金时代、外交成功、全球议题成功。</div>`;
}

// ── 模因演化 ──
function renderMemetics(civ) {
  const kindLabel = { ark: ['共生之道', '#52b788'], predator: ['掠食思潮', '#e05252'], transcend: ['超验主义', '#5fa8d3'], hybrid: ['杂交思潮', '#b44cd4'] };
  const mine = state.memes.filter(m => m.hosts.has(civ.id));
  return `
    ${mine.length ? `<div class="small muted" style="margin-bottom:4px">本文明流行的思潮：</div>` : ''}
    ${mine.map(m => memeBox(m, true)).join('')}
    <div style="margin-top:8px" class="small muted">— 四界思潮图景 —</div>
    ${state.memes.length ? state.memes.map(m => memeBox(m, m.hosts.has(civ.id))).join('') : '<div class="empty-hint">四界尚无思潮涌动</div>'}`;
}
function memeBox(m, owned) {
  const [label, color] = { ark: ['共生', '#52b788'], predator: ['掠食', '#e05252'], transcend: ['超验', '#5fa8d3'], hybrid: ['杂交', '#b44cd4'] }[m.kind] || ['?', '#888'];
  const hosts = [...m.hosts].map(id => state.civsMap.get(id)).filter(Boolean);
  return `<div class="${owned ? 'meme-box' : 'faction-item'}">
    <div style="display:flex;justify-content:space-between">
      <b style="color:${m.color}">${U.esc(m.name)}</b>
      <span class="badge" style="color:${color};border-color:${color}">${label}</span>
    </div>
    <div class="small muted">毒力 ${(m.virulence * 100).toFixed(0)}% · 宿主 ${hosts.length} 国 · 源自 ${U.esc(m.origin || '？')}</div>
    ${hosts.length ? `<div class="small">${hosts.slice(0, 5).map(h => civLink(h.id, h.name, h.color)).join('、')}${hosts.length > 5 ? '…' : ''}</div>` : ''}
  </div>`;
}

// ── 技术浪潮 ──
function renderTechwave(civ) {
  const TW = CONFIG.techWaveConfig;
  const idx = state.wave.index;
  return `
    ${kv('当前浪潮', idx >= 0 ? TW.waveNames[idx] : '前夜')}
    ${kv('加成系数', idx >= 0 ? '×' + TW.waveBonuses[idx] : '×1.0', idx >= 0 ? 'good' : '')}
    ${kv('下一浪潮', state.wave.timer > 1e8 ? '已至尽头' : Math.round(state.wave.timer) + ' 回后')}
    <div style="margin-top:8px" class="small muted">— 浪潮纪年 —</div>
    ${TW.waveNames.map((n, i) => {
      const done = i <= idx, active = i === idx;
      const reached = state.civs.filter(c => c.tech >= [0, 25, 80, 180, 350, 600][Math.min(5, Math.floor(i / 2))] + (i === 0 ? 0 : i * 8)).length;
      return `<div class="small" style="padding:2px 0;color:${done ? '#90caf9' : '#66707c'}">
        ${done ? '◈' : '◇'} ${i + 1}. ${n} ×${TW.waveBonuses[i]}${active ? ' <span style="color:#d4a843">← 当前</span>' : done ? '' : ''}</div>`;
    }).join('')}
    <div class="small muted" style="margin-top:6px">本文明科技 ${civ.tech.toFixed(0)} · 浪潮惠及所有文明的产出与科研。</div>`;
}

// ── 全球议题 ──
function renderIssues(civ) {
  const G = CONFIG.globalIssueConfig;
  if (state.issue) {
    const p = state.issue.contributed / state.issue.needed;
    return `
      <div style="text-align:center;margin-bottom:6px"><span class="badge" style="color:#ff9800;border-color:#ff9800">进行中</span></div>
      ${kv('议题', state.issue.type, 'bad')}
      ${kv('协作进度', Math.round(p * 100) + '%')}${bar(p, 'gold')}
      ${kv('剩余时间', Math.max(0, state.issue.expires - state.gameTime) + ' 回')}
      ${kv('本文明贡献', '随稳定与外交水涨船高')}
      <div class="small muted" style="margin-top:6px">成功则全球压力大幅回落；失败则压力激升、诸国交恶。</div>`;
  }
  return `
    ${kv('当前', '无议题', 'good')}
    ${kv('下一议题', Math.max(0, state.issueTimer) + ' 回后浮现')}
    <div class="small muted">四界将不定期面临气候变化、资源枯竭、全球瘟疫、小行星威胁、生态崩溃等共同考验。</div>`;
}

// ── 编年史 ──
function renderChronicle(civ) {
  const filters = [['all', '全部'], ['war', '战争'], ['diplo', '外交'], ['tech', '科技'], ['civ', '文明'], ['disaster', '灾变'], ['gold', '纪元']];
  const cur = state.chronicleFilter;
  const list = state.chronicle.filter(e => cur === 'all' || e.kind === cur).slice(-140).reverse();
  return `
    <div class="chron-filter">
      ${filters.map(([k, n]) => `<span class="tab ${cur === k ? 'active' : ''}" data-filter="${k}">${n}</span>`).join('')}
    </div>
    <div class="chron-list">
      ${list.map(e => `<div class="chron-item chron-kind-${e.kind}"><span class="chron-turn">${e.turn}</span><span style="color:${e.color}">${U.esc(e.text)}</span></div>`).join('') || '<div class="empty-hint">史册空白</div>'}
    </div>`;
}

// 编年史筛选（事件委托）
export function initChronicleFilter() {
  document.getElementById('chronicleTab').addEventListener('click', (e) => {
    const f = e.target.closest('[data-filter]');
    if (!f) return;
    state.chronicleFilter = f.dataset.filter;
    refreshCivPanel(true);
  });
}

// ─────────────────────────── 状态条刷新 ───────────────────────────
export function uiTick() {
  // 顶栏
  $('topTurn').textContent = `纪元 ${state.endings?.era || 1} · ${state.gameTime} 回合`;
  $('topCivs').textContent = '文明 ' + state.civs.length;
  $('topWave').textContent = state.wave.index >= 0 ? `浪潮 · ${CONFIG.techWaveConfig.waveNames[state.wave.index]}` : '浪潮 · 前夜';
  const cycleEl = $('topCycle');
  if (cycleEl) {
    const wars = [...state.relations.values()].filter(r => r.war).length;
    cycleEl.textContent = `周期 · ${CONFIG.cycleNames[state.cycle.phase]}${wars ? ` · ⚔${wars}` : ''}`;
    cycleEl.style.color = wars ? '#e08585' : '';
  }

  // v6 底部时间坞
  const dockTurn = $('dockTurn');
  if (dockTurn) dockTurn.textContent = `纪元 ${state.endings?.era || 1} · ${state.gameTime} 回合`;

  // v6 遥测（天机阁·中枢）
  state._telemetry = `回合 ${state.gameTime} · 文明 ${state.civs.filter(c => !c.isDeleted).length} · 军团 ${state.armies.filter(a => !a._dead).length} · 后端 ${window.__fourRealms?.AI?.active || '—'}`;

  // 熵条
  const p = state.globalPressure / CONFIG.globalPressure.maxPressure;
  $('entropyFill').style.width = (100 - p * 100) + '%';
  const phaseText = { stable: '稳定', warning: '警觉', crisis: '危机', critical: '临界' }[state.pressurePhase];
  $('entropyPhaseLabel').textContent = `全球压力 · ${phaseText}（${Math.round(state.globalPressure)}）`;
  $('causalityPts').textContent = `因果 ✦ ${state.causality.points}`;

  // 情报面板 / 总览
  if (state.selectedCivId != null) refreshCivPanel();
  else renderWorldOverview();
}
