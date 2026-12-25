// ═══════════════════════════════════════════════════════════
// render.js — 渲染引擎
// 性能架构：静态地形层(一次性烘焙) + 领土层(脏格增量重绘) + 动态层
// 替代原版 SVG 数千节点的方案
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, Bus, rng } from './core.js';
import { TERRAIN, RES, RES_INFO, T_WATER, cellX, cellY, setDirtySink } from './world.js';
import { centroid, borderCells } from './civs.js';
import { cam, screenToCell, worldToScreen, centerOnCell } from './camera.js';
import { armyRenderTick } from './armies.js';
import { WONDER_DEFS } from './wonders.js';

let mainCanvas, ctx, miniCanvas, mctx;
let terrainLayer, tctx;     // 静态地形
let territoryLayer, lctx;   // 领土（脏格更新）
const dirtySet = new Set();
const effects = [];
let now = 0;
let hoverCellIdx = -1;
// 战争前线对（"a:b" Set）：宣战/停战时刷新，bakeCell 据此描红边
let warPairs = new Set();
function refreshWarPairs() {
  warPairs = new Set();
  for (const [, r] of state.relations) {
    if (r.war) warPairs.add(Math.min(r.a, r.b) + '_' + Math.max(r.a, r.b));
  }
}
function warPairKey(a, b) { return Math.min(a, b) + '_' + Math.max(a, b); }

// ─────────────────────────── 初始化 ───────────────────────────
export function initRender(canvas, minimap) {
  mainCanvas = canvas; ctx = canvas.getContext('2d');
  miniCanvas = minimap; mctx = minimap.getContext('2d');
  const g = state.grid;
  terrainLayer = document.createElement('canvas');
  terrainLayer.width = g.w; terrainLayer.height = g.h;
  territoryLayer = document.createElement('canvas');
  territoryLayer.width = g.w; territoryLayer.height = g.h;
  lctx = territoryLayer.getContext('2d');
  bakeTerrain();
  markAllDirty();
  refreshWarPairs();          // 前线对初始化（读档含战争时也能正确描线）
  setDirtySink(markDirty);          // world.js 领土变更 → 脏格
  autoEffects();
  resize();
  window.addEventListener('resize', resize);
  initMinimapInteraction();
}

function resize() {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  mainCanvas.width = Math.floor(window.innerWidth * dpr);
  mainCanvas.height = Math.floor(window.innerHeight * dpr);
  mainCanvas._dpr = dpr;
  // 小地图：内部分辨率 = 格网尺寸
  const g = state.grid;
  miniCanvas.width = g.cols;
  miniCanvas.height = g.rows;
}

export function markAllDirty() {
  const g = state.grid;
  if (!g) return;
  for (let i = 0; i < g.n; i++) dirtySet.add(i);
}

export function markDirty(i) {
  const g = state.grid;
  if (g && i >= 0 && i < g.n) dirtySet.add(i);
}

export function rebuildWorld() { // 读档/回溯后全量重建
  const g = state.grid;
  if (terrainLayer.width !== g.w || terrainLayer.height !== g.h) {
    terrainLayer = document.createElement('canvas'); terrainLayer.width = g.w; terrainLayer.height = g.h;
    territoryLayer = document.createElement('canvas'); territoryLayer.width = g.w; territoryLayer.height = g.h;
    lctx = territoryLayer.getContext('2d');
    resize();
  }
  bakeTerrain();
  markAllDirty();
  renderMinimap(true);
}

// ─────────────────────────── 地形烘焙 ───────────────────────────
// 高程山体阴影：光从西北照射 → 东南坡暗化、西北坡亮化
function bakeTerrain() {
  const g = state.grid;
  tctx = terrainLayer.getContext('2d');
  tctx.clearRect(0, 0, g.w, g.h);
  const cs = g.cellSize;

  for (let y = 0; y < g.rows; y++) {
    for (let x = 0; x < g.cols; x++) {
      const i = y * g.cols + x;
      const t = TERRAIN[g.terrain[i]];
      const px = x * cs, py = y * cs;

      // ── 高程差分：山体阴影 ──
      // 取正西/正北邻居高程，光源自西北 → 坡向为负则受光，为正则背光
      const eW = x > 0 ? g.elevation[i - 1] : g.elevation[i];
      const eN = y > 0 ? g.elevation[i - g.cols] : g.elevation[i];
      const slope = (eW - g.elevation[i]) + (eN - g.elevation[i]);
      const shadeAmt = U.clamp(slope * 3.8, -0.36, 0.46);

      // 水域：深度分色（浅滩亮、深潭暗）
      if (g.terrain[i] === T_WATER) {
        const depth = U.clamp((g.elevation[i] - 0.08) / 0.22, 0, 1);
        tctx.fillStyle = shadeColor(t.color, -depth * 0.55 + (U.hash(i) - 0.5) * 0.04);
        tctx.fillRect(px, py, cs, cs);
        continue;
      }

      // 基底色 + 山体阴影 + 微变化
      tctx.fillStyle = shadeColor(t.color, shadeAmt + (U.hash(i) - 0.5) * 0.10);
      tctx.fillRect(px, py, cs, cs);

      // 地形符号（手绘感）
      const r = U.hash(i * 7 + 1);
      switch (g.terrain[i]) {
        case 1: // 森林：簇状小树
          if (r < 0.72) {
            tctx.fillStyle = 'rgba(96,168,110,0.30)';
            const tx = px + 2 + r * 5, ty = py + 2 + (U.hash(i * 3) * 5);
            tctx.beginPath();
            tctx.moveTo(tx, ty + 6); tctx.lineTo(tx + 3, ty); tctx.lineTo(tx + 6, ty + 6);
            tctx.closePath(); tctx.fill();
          }
          break;
        case 2: // 丘陵：双弧叠嶂
          if (r < 0.55) {
            tctx.strokeStyle = 'rgba(196,176,130,0.34)'; tctx.lineWidth = 1;
            tctx.beginPath(); tctx.arc(px + 5, py + 8, 3.2, Math.PI, 0); tctx.stroke();
            tctx.beginPath(); tctx.arc(px + 9, py + 9, 2.4, Math.PI, 0); tctx.stroke();
          }
          break;
        case 3: // 山脉：主峰 + 雪线
          tctx.strokeStyle = 'rgba(212,220,232,0.42)'; tctx.lineWidth = 1;
          tctx.beginPath();
          tctx.moveTo(px + 1, py + 9.5); tctx.lineTo(px + 6, py + 2.5); tctx.lineTo(px + 11, py + 9.5);
          tctx.stroke();
          tctx.fillStyle = 'rgba(238,242,248,0.55)';
          tctx.fillRect(px + 5, py + 2.5, 2, 2);
          break;
        case 4: // 水域：波纹
          if (r < 0.30) {
            tctx.strokeStyle = 'rgba(110,160,220,0.20)'; tctx.lineWidth = 1;
            tctx.beginPath();
            tctx.moveTo(px + 2, py + 4 + r * 6); tctx.quadraticCurveTo(px + 6, py + 2 + r * 6, px + 10, py + 4 + r * 6);
            tctx.stroke();
          }
          break;
        case 5: // 荒漠：沙点/沙纹
          if (r < 0.38) { tctx.fillStyle = 'rgba(228,196,130,0.20)'; tctx.fillRect(px + 3 + r * 6, py + 3 + U.hash(i * 11) * 6, 1.5, 1.5); }
          break;
        default: // 平原：草点
          if (r < 0.30) { tctx.fillStyle = 'rgba(140,190,140,0.16)'; tctx.fillRect(px + 3 + r * 6, py + 3 + U.hash(i * 13) * 6, 1.5, 1.5); }
      }

      // 资源标记（发光符号）
      const res = g.resource[i];
      if (res !== RES.NONE) {
        const info = RES_INFO[res];
        const cx = px + cs / 2, cy = py + cs / 2;
        // 底光
        tctx.fillStyle = U.rgba(info.color, 0.20);
        tctx.beginPath(); tctx.arc(cx, cy, 3.6, 0, Math.PI * 2); tctx.fill();
        tctx.fillStyle = info.color;
        tctx.globalAlpha = 0.92;
        tctx.beginPath();
        if (res === RES.FOOD) { tctx.rect(cx - 1.5, cy - 1.5, 3, 3); }
        else if (res === RES.MATERIALS) { tctx.moveTo(cx, cy - 2.4); tctx.lineTo(cx + 2.2, cy + 1.8); tctx.lineTo(cx - 2.2, cy + 1.8); tctx.closePath(); }
        else if (res === RES.ENERGY) { tctx.moveTo(cx - 1.8, cy - 2); tctx.lineTo(cx + 1.8, cy - 2); tctx.lineTo(cx - 1.8, cy + 2); tctx.lineTo(cx + 1.8, cy + 2); tctx.closePath(); }
        else { // tech: 星
          for (let s = 0; s < 5; s++) {
            const a = -Math.PI / 2 + s * Math.PI * 2 / 5;
            const a2 = a + Math.PI / 5;
            tctx.lineTo(cx + Math.cos(a) * 2.6, cy + Math.sin(a) * 2.6);
            tctx.lineTo(cx + Math.cos(a2) * 1.1, cy + Math.sin(a2) * 1.1);
          }
          tctx.closePath();
        }
        tctx.fill();
        tctx.globalAlpha = 1;
      }
    }
  }
  // 海岸线：水域与陆地交界描亮线（制图感）
  tctx.strokeStyle = 'rgba(140,190,230,0.28)';
  tctx.lineWidth = 1.2;
  tctx.beginPath();
  for (let y = 0; y < g.rows; y++) {
    for (let x = 0; x < g.cols; x++) {
      const i = y * g.cols + x;
      if (g.terrain[i] !== T_WATER) continue;
      const px = x * cs, py = y * cs;
      if (x > 0 && g.terrain[i - 1] !== T_WATER) { tctx.moveTo(px, py); tctx.lineTo(px, py + cs); }
      if (x < g.cols - 1 && g.terrain[i + 1] !== T_WATER) { tctx.moveTo(px + cs, py); tctx.lineTo(px + cs, py + cs); }
      if (y > 0 && g.terrain[i - g.cols] !== T_WATER) { tctx.moveTo(px, py); tctx.lineTo(px + cs, py); }
      if (y < g.rows - 1 && g.terrain[i + g.cols] !== T_WATER) { tctx.moveTo(px, py + cs); tctx.lineTo(px + cs, py + cs); }
    }
  }
  tctx.stroke();
  // 暗角（减弱，保持中心可读）
  const grd = tctx.createRadialGradient(g.w / 2, g.h / 2, Math.min(g.w, g.h) * 0.36, g.w / 2, g.h / 2, Math.max(g.w, g.h) * 0.78);
  grd.addColorStop(0, 'rgba(0,0,0,0)');
  grd.addColorStop(1, 'rgba(0,0,0,0.38)');
  tctx.fillStyle = grd;
  tctx.fillRect(0, 0, g.w, g.h);
}

function shadeColor(hex, amt) {
  const [r, g, b] = U.hexToRgb(hex);
  const f = 1 + amt;
  return `rgb(${Math.min(255, Math.max(0, r * f)) | 0},${Math.min(255, Math.max(0, g * f)) | 0},${Math.min(255, Math.max(0, b * f)) | 0})`;
}

// ─────────────────────────── 领土层（脏格重绘） ───────────────────────────
function flushDirty(budget = 4000) {
  const g = state.grid;
  if (!g) return;
  let done = 0;
  for (const i of dirtySet) {
    if (done++ > budget) break;
    dirtySet.delete(i);
    bakeCell(i);
  }
}

function bakeCell(i) {
  const g = state.grid, cs = g.cellSize;
  const x = cellX(i), y = cellY(i);
  const px = x * cs, py = y * cs;
  const owner = g.owner[i];
  lctx.clearRect(px, py, cs, cs);
  if (owner === 0) return;
  const civ = state.civsMap.get(owner);
  if (!civ) return;

  // 填充：领土色半透明（透出地形与山体阴影；远观连续、近观见地理）
  const a = 0.42 + U.hash(i) * 0.12;
  lctx.fillStyle = U.rgba(civ.color, a);
  lctx.fillRect(px, py, cs, cs);

  // 占领阶段罩层（军管→过渡→归化，红色潮汐退去）
  const occ = g.occPhase[i];
  if (occ === 1) { lctx.fillStyle = 'rgba(150,30,30,0.30)'; lctx.fillRect(px, py, cs, cs); }
  else if (occ === 2) { lctx.fillStyle = 'rgba(150,30,30,0.13)'; lctx.fillRect(px, py, cs, cs); }

  // 忠诚度过低示警纹
  const loy = g.loyalty[i];
  if (loy < 0.28 && civ.territory.length > 8) {
    lctx.strokeStyle = 'rgba(255,130,60,0.45)';
    lctx.lineWidth = 1;
    lctx.beginPath();
    lctx.moveTo(px, py + cs); lctx.lineTo(px + cs, py);
    lctx.stroke();
  }

  // 边界：暗底勾线 + 亮色主线（经典制图双线式，任何底色上都清晰）
  const o = owner;
  const edges = [];
  const frontEdges = [];   // 与交战国的接触边（前线）
  if (x === 0 || g.owner[i - 1] !== o) { edges.push([px, py, px, py + cs]); if (isFront(i - 1, o, x > 0)) frontEdges.push([px, py, px, py + cs]); }
  if (x === g.cols - 1 || g.owner[i + 1] !== o) { edges.push([px + cs, py, px + cs, py + cs]); if (isFront(i + 1, o, x < g.cols - 1)) frontEdges.push([px + cs, py, px + cs, py + cs]); }
  if (y === 0 || g.owner[i - g.cols] !== o) { edges.push([px, py, px + cs, py]); if (isFront(i - g.cols, o, y > 0)) frontEdges.push([px, py, px + cs, py]); }
  if (y === g.rows - 1 || g.owner[i + g.cols] !== o) { edges.push([px, py + cs, px + cs, py + cs]); if (isFront(i + g.cols, o, y < g.rows - 1)) frontEdges.push([px, py + cs, px + cs, py + cs]); }
  if (edges.length) {
    // 外描暗线（宽）
    lctx.strokeStyle = 'rgba(8,10,14,0.60)';
    lctx.lineWidth = 2.6;
    lctx.beginPath();
    for (const [x1, y1, x2, y2] of edges) { lctx.moveTo(x1, y1); lctx.lineTo(x2, y2); }
    lctx.stroke();
    // 内亮线（窄，文明色）
    lctx.strokeStyle = U.rgba(civ.color, 0.98);
    lctx.lineWidth = 1.2;
    lctx.beginPath();
    for (const [x1, y1, x2, y2] of edges) { lctx.moveTo(x1, y1); lctx.lineTo(x2, y2); }
    lctx.stroke();
  }
  // 前线标记：与交战国接壤的边 → 烬红烽线（断续长划，清晰可辨的战线感）
  if (frontEdges.length) {
    lctx.strokeStyle = 'rgba(232,82,82,0.95)';
    lctx.lineWidth = 2.4;
    lctx.beginPath();
    for (const [x1, y1, x2, y2] of frontEdges) {
      // 边中点两侧的长划（断续烽线，不整边实线 → 减少视觉噪音）
      const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
      const dx = (x2 - x1), dy = (y2 - y1);
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len, uy = dy / len;
      lctx.moveTo(mx - ux * cs * 0.46, my - uy * cs * 0.46);
      lctx.lineTo(mx + ux * cs * 0.12, my + uy * cs * 0.12);
      lctx.moveTo(mx + ux * cs * 0.24, my + uy * cs * 0.24);
      lctx.lineTo(mx + ux * cs * 0.46, my + uy * cs * 0.46);
    }
    lctx.stroke();
  }
}

// 该边是否为与交战国的接触边
function isFront(ni, ownerId, inBounds) {
  if (!inBounds) return false;
  const no = state.grid.owner[ni];
  if (!no || no === ownerId) return false;
  return warPairs.has(warPairKey(ownerId, no));
}

// ─────────────────────────── 特效 ───────────────────────────
export function spawnEffect(type, cellIdx, opts = {}) {
  const g = state.grid;
  if (!g || cellIdx < 0) return;
  if (effects.length >= CONFIG.performance.maxEffects) effects.shift();
  effects.push({
    type, cellIdx,
    x: (cellX(cellIdx) + 0.5) * g.cellSize,
    y: (cellY(cellIdx) + 0.5) * g.cellSize,
    born: performance.now(),
    dur: { battle: 700, rebel: 900, defect: 800, ripple: 1200, wave: 1400 }[type] || 700,
    ...opts,
  });
}

// 事件驱动的自动特效
function autoEffects() {
  // 战争前线：宣战/停战/世界重建 → 刷新前线对 + 全量重描（边线含前线标记）
  function rebuildBorders() {
    refreshWarPairs();
    markAllDirty();
  }
  Bus.on('war', rebuildBorders);
  Bus.on('peace', rebuildBorders);
  Bus.on('worldRebuilt', rebuildBorders);
  Bus.on('civBorn', civ => spawnEffect('ripple', civ.capital.idx, { color: civ.color }));
  Bus.on('civDied', civ => { if (civ.capital) spawnEffect('ripple', civ.capital.idx, { color: '#666' }); });
  Bus.on('war', ({ a, b }) => {
    const ca = state.civsMap.get(a), cb = state.civsMap.get(b);
    if (ca) spawnEffect('battle', ca.capital.idx, { color: '#e05252', crit: true });
    if (cb) spawnEffect('battle', cb.capital.idx, { color: '#e05252', crit: true });
  });
  Bus.on('peace', () => { /* 由文字通知表达 */ });
  Bus.on('treaty', t => {
    const ca = state.civsMap.get(t.a), cb = state.civsMap.get(t.b);
    if (ca) spawnEffect('ripple', ca.capital.idx, { color: '#d4a843' });
    if (cb) spawnEffect('ripple', cb.capital.idx, { color: '#d4a843' });
  });
  Bus.on('colony', ({ civ, col }) => spawnEffect('ripple', col.idx, { color: '#ff9800' }));
  Bus.on('figure', f => {
    const civ = state.civsMap.get(f.civId);
    if (civ) spawnEffect('ripple', civ.capital.idx, { color: f.color });
  });
  Bus.on('wave', () => {
    for (const c of state.civs) spawnEffect('ripple', c.capital.idx, { color: '#90caf9' });
  });
  Bus.on('selectCiv', id => { const c = state.civsMap.get(id); if (c) spawnEffect('ripple', c.capital.idx, { color: '#ffffff' }); });
  Bus.on('worldRebuilt', () => rebuildWorld());
  Bus.on('hover', pos => {
    if (!pos) { hoverCellIdx = -1; return; }
    hoverCellIdx = screenToCell(pos.x, pos.y);
  });
}

// ─────────────────────────── 主渲染 ───────────────────────────
export function render(dtMs) {
  const g = state.grid;
  if (!g || !ctx) return;
  now = performance.now();
  const dpr = mainCanvas._dpr || 1;

  flushDirty();
  if (state.armySystem?.enabled) armyRenderTick();   // v5 集团军像素坐标缓动

  // 背景：必须在相机变换之前、以屏幕空间全屏清除。
  // 否则 fillRect 会落在世界坐标系里，平移/缩放时画布边缘覆盖不到 → 旧帧残留形成残影。
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#05070a';
  ctx.fillRect(0, 0, mainCanvas.width, mainCanvas.height);

  cameraTransform(dpr);

  // 地形 + 领土（只绘制可见子矩形）
  ctx.imageSmoothingEnabled = cam.zoom < 2;
  const viewW = cam.vw / cam.zoom, viewH = cam.vh / cam.zoom;
  const sx = Math.max(0, Math.min(g.w - 1, cam.x - viewW / 2));
  const sy = Math.max(0, Math.min(g.h - 1, cam.y - viewH / 2));
  const sw = Math.min(g.w - sx, viewW + 1), sh = Math.min(g.h - sy, viewH + 1);
  if (sw > 0 && sh > 0) {
    ctx.drawImage(terrainLayer, sx, sy, sw, sh, sx, sy, sw, sh);
    ctx.drawImage(territoryLayer, sx, sy, sw, sh, sx, sy, sw, sh);
  }

  drawGridLines();
  drawTradeRoutes();
  drawRifts();
  drawColonies();
  drawWonders();
  drawArmies();
  drawEffects();
  drawSelection();
  drawCapitalsAndLabels(dpr);

  // 屏幕空间
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawWaveFlash();

  renderMinimap(false);
}

function cameraTransform(dpr) {
  const k = dpr * cam.zoom;
  ctx.setTransform(k, 0, 0, k,
    dpr * (cam.vw / 2 - cam.x * cam.zoom),
    dpr * (cam.vh / 2 - cam.y * cam.zoom));
}

// 放大时的细网格
function drawGridLines() {
  if (cam.zoom < 2.2 || !state.grid) return;
  const g = state.grid;
  ctx.strokeStyle = 'rgba(200,220,255,0.045)';
  ctx.lineWidth = 0.5 / cam.zoom;
  const x0 = Math.max(0, Math.floor((cam.x - cam.vw / 2 / cam.zoom) / g.cellSize));
  const x1 = Math.min(g.cols, Math.ceil((cam.x + cam.vw / 2 / cam.zoom) / g.cellSize));
  const y0 = Math.max(0, Math.floor((cam.y - cam.vh / 2 / cam.zoom) / g.cellSize));
  const y1 = Math.min(g.rows, Math.ceil((cam.y + cam.vh / 2 / cam.zoom) / g.cellSize));
  ctx.beginPath();
  for (let x = x0; x <= x1; x++) { ctx.moveTo(x * g.cellSize, y0 * g.cellSize); ctx.lineTo(x * g.cellSize, y1 * g.cellSize); }
  for (let y = y0; y <= y1; y++) { ctx.moveTo(x0 * g.cellSize, y * g.cellSize); ctx.lineTo(x1 * g.cellSize, y * g.cellSize); }
  ctx.stroke();
}

function drawTradeRoutes() {
  const routes = state.tradeRoutes;
  if (!routes || !routes.length) return;
  ctx.save();
  ctx.lineWidth = 1 / Math.max(0.5, cam.zoom) * 1.2;
  ctx.setLineDash([5, 7]);
  ctx.lineDashOffset = -(now * 0.012) % 12;
  for (const r of routes) {
    const a = state.civsMap.get(r.a), b = state.civsMap.get(r.b);
    if (!a || !b || a.isDeleted || b.isDeleted) continue;
    const cs = state.grid.cellSize;
    ctx.strokeStyle = `rgba(212,168,67,${0.14 + r.strength * 0.22})`;
    ctx.beginPath();
    ctx.moveTo((a.capital.x + 0.5) * cs, (a.capital.y + 0.5) * cs);
    // 弧线：向中点偏移
    const mx = ((a.capital.x + b.capital.x) / 2 + 0.5) * cs, my = ((a.capital.y + b.capital.y) / 2 + 0.5) * cs;
    const dx = (b.capital.x - a.capital.x) * cs, dy = (b.capital.y - a.capital.y) * cs;
    const len = Math.hypot(dx, dy) || 1;
    ctx.quadraticCurveTo(mx - dy / len * len * 0.12, my + dx / len * len * 0.12, (b.capital.x + 0.5) * cs, (b.capital.y + 0.5) * cs);
    ctx.stroke();
  }
  ctx.restore();
}

function drawRifts() {
  const rifts = state.causality.rifts;
  const cs = state.grid.cellSize;
  for (const r of rifts) {
    const cx = (r.x + 0.5) * cs, cy = (r.y + 0.5) * cs;
    const pulse = 0.5 + 0.5 * Math.sin(now * 0.003 + r.idx);
    const rad = (3 + 4 * pulse) * (0.8 + r.strength * 0.6);
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad * 2.2);
    grad.addColorStop(0, `rgba(255,60,255,${0.55 * r.strength})`);
    grad.addColorStop(0.5, `rgba(160,40,200,${0.25 * r.strength})`);
    grad.addColorStop(1, 'rgba(120,0,160,0)');
    ctx.fillStyle = grad;
    ctx.beginPath(); ctx.arc(cx, cy, rad * 2.2, 0, Math.PI * 2); ctx.fill();
    // 裂纹
    ctx.strokeStyle = `rgba(255,120,255,${0.7 * r.strength})`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let s = 0; s < 3; s++) {
      const a = s * Math.PI * 2 / 3 + now * 0.0006;
      ctx.moveTo(cx + Math.cos(a) * 2, cy + Math.sin(a) * 2);
      ctx.lineTo(cx + Math.cos(a + 0.5) * rad, cy + Math.sin(a + 0.5) * rad);
    }
    ctx.stroke();
  }
}

function drawColonies() {
  const cs = state.grid.cellSize;
  for (const civ of state.civs) {
    for (const col of civ.colonies) {
      const cx = (cellX(col.idx) + 0.5) * cs, cy = (cellY(col.idx) + 0.5) * cs;
      const pulse = 0.4 + 0.4 * Math.sin(now * 0.004 + col.idx);
      ctx.fillStyle = `rgba(255,152,0,${pulse})`;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(Math.PI / 4);
      ctx.fillRect(-3, -3, 6, 6);
      ctx.restore();
      ctx.strokeStyle = `rgba(255,255,255,${pulse * 0.5})`;
      ctx.lineWidth = 0.8;
      ctx.strokeRect(cx - 4.5, cy - 4.5, 9, 9);
    }
  }
}

// ── 伟业工程（v4）：在建画工地进度弧，落成画大符号 + 光环 ──
function drawWonders() {
  const list = state.wonders;
  if (!list || !list.length) return;
  const cs = state.grid.cellSize;
  for (const w of list) {
    const def = WONDER_DEFS[w.key];
    if (!def) continue;
    const cx = (cellX(w.cellIdx) + 0.5) * cs, cy = (cellY(w.cellIdx) + 0.5) * cs;
    const R = cs * 1.4;
    // 可见性裁剪
    const viewW = cam.vw / cam.zoom, viewH = cam.vh / cam.zoom;
    if (cx < cam.x - viewW / 2 - R * 2 || cx > cam.x + viewW / 2 + R * 2 ||
        cy < cam.y - viewH / 2 - R * 2 || cy > cam.y + viewH / 2 + R * 2) continue;

    if (w.done) {
      // 落成：呼吸光环 + 大符号
      const pulse = 0.5 + 0.5 * Math.sin(now * 0.0018 + w.cellIdx);
      const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 2.4);
      grad.addColorStop(0, U.rgba(def.color, 0.34 + pulse * 0.14));
      grad.addColorStop(0.55, U.rgba(def.color, 0.12));
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = grad;
      ctx.beginPath(); ctx.arc(cx, cy, R * 2.4, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = U.rgba(def.color, 0.55 + pulse * 0.3);
      ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.arc(cx, cy, R * 1.55, 0, Math.PI * 2); ctx.stroke();
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(Math.sin(now * 0.0004 + w.cellIdx) * 0.08);
      ctx.font = `${Math.round(R * 1.6)}px 'PingFang SC', 'Hiragino Sans GB', serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = '#f8f2df';
      ctx.shadowColor = def.color; ctx.shadowBlur = 10;
      ctx.fillText(def.icon, 0, 1);
      ctx.restore();
    } else {
      // 在建：外环进度弧 + 工地底光 + 脚手架符号
      const p = U.clamp(w.progress / w.need, 0, 1);
      const flick = 0.4 + 0.3 * Math.sin(now * 0.006 + w.cellIdx * 3);
      ctx.fillStyle = `rgba(212,168,67,${flick * 0.3})`;
      ctx.beginPath(); ctx.arc(cx, cy, R * 0.9, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(8,10,14,0.6)';
      ctx.lineWidth = 3.4;
      ctx.beginPath(); ctx.arc(cx, cy, R * 1.2, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = def.color;
      ctx.lineWidth = 2.2;
      ctx.beginPath(); ctx.arc(cx, cy, R * 1.2, -Math.PI / 2, -Math.PI / 2 + p * Math.PI * 2); ctx.stroke();
      ctx.font = `${Math.round(R * 1.1)}px 'PingFang SC', serif`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = w.stalled ? '#8a8f96' : '#e8dcbf';
      ctx.fillText(def.icon, cx, cy);
    }
  }
}

// ── 集团军（v5 可视军队）：燕尾战旗 + 兵力徽标 + 状态特效 ──
function drawArmies() {
  const armies = state.armies;
  if (!state.armySystem?.enabled || !armies || !armies.length) return;
  const cs = state.grid.cellSize;
  const viewW = cam.vw / cam.zoom, viewH = cam.vh / cam.zoom;
  const zoom = cam.zoom;
  const lite = zoom < 0.62;   // 远景简画：小色点
  const pills = [];          // 兵力徽标批（屏幕空间统一绘制）

  for (const a of armies) {
    const cx = a.px ?? (cellX(a.cell) + 0.5) * cs;
    const cy = a.py ?? (cellY(a.cell) + 0.5) * cs;
    if (cx < cam.x - viewW / 2 - 24 || cx > cam.x + viewW / 2 + 24 ||
        cy < cam.y - viewH / 2 - 24 || cy > cam.y + viewH / 2 + 24) continue;
    const civ = state.civsMap.get(a.civ);
    if (!civ) continue;
    const bob = Math.sin(now * 0.004 + a.id * 1.7) * 0.9;   // 行军起伏
    const recentBattle = state.gameTime - (a._battleT || -9) <= 2;

    if (lite) {
      ctx.fillStyle = civ.color;
      ctx.beginPath(); ctx.arc(cx, cy - 2, 1.8, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = 'rgba(8,10,14,0.8)'; ctx.lineWidth = 0.6; ctx.stroke();
      continue;
    }

    // 选中态：白色流动虚线环
    if (state.selectedArmyId === a.id) {
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.9)';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 3]);
      ctx.lineDashOffset = -(now * 0.02) % 7;
      ctx.beginPath(); ctx.arc(cx, cy - 2, 10 + Math.sin(now * 0.005) * 1.2, 0, Math.PI * 2); ctx.stroke();
      ctx.restore();
    }

    // 战斗闪光：刚接战的白热环
    if (recentBattle) {
      const k = 1 - (state.gameTime - a._battleT) / 2;
      ctx.fillStyle = `rgba(255,240,220,${0.35 * k})`;
      ctx.beginPath(); ctx.arc(cx, cy - 4, 9 + (1 - k) * 6, 0, Math.PI * 2); ctx.fill();
    }

    // 旗杆（加高适配增大旗面）
    ctx.strokeStyle = 'rgba(10,12,16,0.85)';
    ctx.lineWidth = 1.1;
    ctx.beginPath();
    ctx.moveTo(cx, cy + 5);
    ctx.lineTo(cx, cy - 15.5);
    ctx.stroke();
    // 旗杆顶珠（文明色亮珠）
    ctx.fillStyle = U.shade(civ.color, 0.35);
    ctx.beginPath(); ctx.arc(cx, cy - 16, 1.2, 0, Math.PI * 2); ctx.fill();

    // 燕尾战旗（v6 增大 30% · 白底衬强化归属 · 常备暗色/战时亮色）
    const wave = Math.sin(now * 0.003 + a.id * 0.9) * 0.6 + bob * 0.4;
    const combatDuty = a.mission === 'advance' || a.mission === 'siege' || a.mission === 'intercept';
    // 白色底衬（解决战旗与领土色冲突——任何地形上文明色都一目了然）
    const flagPath = (grow) => {
      ctx.beginPath();
      ctx.moveTo(cx + 0.5 - grow, cy - 15 - grow);
      ctx.lineTo(cx + 11 + wave * 0.5 + grow, cy - 12 + wave - grow);
      ctx.lineTo(cx + 6.8 + grow, cy - 9.9 + wave);
      ctx.lineTo(cx + 11 + wave * 0.5 + grow, cy - 7.8 + wave + grow);
      ctx.lineTo(cx + 0.5 - grow, cy - 4.7 + grow);
      ctx.closePath();
    };
    flagPath(1.3);
    ctx.fillStyle = 'rgba(240,244,248,0.92)';
    ctx.fill();
    flagPath(0);
    if (combatDuty) {
      ctx.fillStyle = civ.color;                       // 战时：文明色亮面
      ctx.fill();
      ctx.strokeStyle = U.shade(civ.color, 0.45);     // 亮边强化识别
      ctx.lineWidth = 1.1;
      ctx.stroke();
    } else {
      ctx.globalAlpha = 0.68;                          // 常备（戍边/维稳/演训/休整）：暗色态
      ctx.fillStyle = civ.color;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = 'rgba(8,10,14,0.85)';
      ctx.lineWidth = 0.9;
      ctx.stroke();
    }

    // v6 任务徽章（旗面中央，一图识任）：⚔推进 ⚑围攻 ✖截击 ⛨戍边 ✚维稳 ♻演训 💤休整 ⌂拓殖
    const DUTY_GLYPH = { advance: '⚔', siege: '⚑', intercept: '✖', defend: '⛨', suppress: '✚', drill: '♻', rest: '💤', colonize: '⌂' };
    const DUTY_GC = { advance: '#ffd7d0', siege: '#ffc9a8', intercept: '#ffb3b3', defend: '#cfe0ff', suppress: '#c9ffd9', drill: '#ffe9b0', rest: '#d8d8e8', colonize: '#b8ffd7' };
    const glyph = DUTY_GLYPH[a.mission];
    if (glyph) {
      ctx.font = '600 6.5px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillStyle = DUTY_GC[a.mission] || '#fff';   // 色彩语义：战系暖红 / 守蓝 / 稳绿 / 训黄
      ctx.strokeStyle = 'rgba(8,10,14,0.95)';
      ctx.lineWidth = 1.6;
      ctx.strokeText(glyph, cx + 5.2, cy - 8.6 + wave * 0.5);
      ctx.fillText(glyph, cx + 5.2, cy - 8.6 + wave * 0.5);
    }

    // 状态角标：溃退 ↓（旗右上，红箭头）
    if (a.mission === 'retreat') {
      ctx.fillStyle = '#ff5555';
      ctx.beginPath();
      ctx.moveTo(cx + 3, cy - 15.5); ctx.lineTo(cx + 6, cy - 12.5); ctx.lineTo(cx + 0, cy - 12.5);
      ctx.closePath(); ctx.fill();
    } else if (recentBattle) {
      ctx.fillStyle = '#ffd7a0';
      ctx.font = '600 6px sans-serif';
      ctx.fillText('⚔', cx + 10, cy - 13);
    }

    // 兵力徽标（药丸）→ 先收集，循环后一次性切屏幕空间批量绘制（免 transform 抖动）
    const sp = worldToScreen(cx + 4.5, cy + 2.5);
    pills.push({ x: sp.x, y: sp.y, label: String(Math.round(a.size)), color: moraleColor(a.morale) });

    // 围攻指示：正在攻格 → 目标格红虚线进度弧（推进/围攻皆显示）
    if ((a.mission === 'advance' || a.mission === 'siege') && a.target >= 0 && state.gameTime - (a._battleFlash || -9) <= 3) {
      const tcs = cs;
      const tx = (cellX(a.target) + 0.5) * tcs, ty = (cellY(a.target) + 0.5) * tcs;
      ctx.strokeStyle = 'rgba(232,82,82,0.85)';
      ctx.lineWidth = 1.1;
      ctx.setLineDash([3, 2.5]);
      ctx.beginPath(); ctx.arc(tx, ty, tcs * 0.52, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // ── 批量绘制兵力徽标（单次屏幕空间切换） ──
  if (pills.length) {
    const dpr = mainCanvas._dpr || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = '600 9px "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'left';
    ctx.globalAlpha = 0.88;
    for (const pill of pills) {
      const tw = ctx.measureText(pill.label).width;
      ctx.fillStyle = 'rgba(8,11,16,0.92)';
      roundRect(ctx, pill.x - tw / 2 - 3, pill.y - 5, tw + 6, 11, 2.5);
      ctx.fill();
      ctx.fillStyle = pill.color;
      ctx.fillText(pill.label, pill.x - tw / 2, pill.y + 3.5);
    }
    ctx.globalAlpha = 1;
    cameraTransform(dpr);   // 恢复世界变换
  }
}

function moraleColor(m) {
  return m > 0.65 ? '#e8f2e2' : m > 0.42 ? '#f2e2b8' : '#ff9d8a';
}

function drawEffects() {
  const cs = state.grid.cellSize;
  for (let k = effects.length - 1; k >= 0; k--) {
    const e = effects[k];
    const age = now - e.born;
    const t = age / e.dur;
    if (t >= 1) { effects.splice(k, 1); continue; }
    const alpha = 1 - t;
    const cx = e.x, cy = e.y;
    switch (e.type) {
      case 'battle': {
        // 扩散环
        ctx.strokeStyle = e.color;
        ctx.globalAlpha = alpha;
        ctx.lineWidth = 2.2 * (1 - t) + 0.4;
        ctx.beginPath(); ctx.arc(cx, cy, 3 + t * 20, 0, Math.PI * 2); ctx.stroke();
        if (e.crit) { ctx.lineWidth = 1.2; ctx.beginPath(); ctx.arc(cx, cy, 3 + t * 34, 0, Math.PI * 2); ctx.stroke(); }
        // 中心闪光
        ctx.fillStyle = '#fff';
        ctx.globalAlpha = Math.max(0, 1 - t * 3);
        ctx.beginPath(); ctx.arc(cx, cy, 3.5 * (1 - t), 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = 1;
        break;
      }
      case 'rebel': {
        ctx.strokeStyle = e.color || '#ff8844';
        ctx.globalAlpha = alpha;
        ctx.lineWidth = 1.4;
        for (let s = 0; s < 4; s++) {
          const a = s * Math.PI / 2 + 0.6;
          const r0 = 2 + t * 10, r1 = 5 + t * 16;
          ctx.beginPath();
          ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
          ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
        break;
      }
      case 'defect': case 'ripple': {
        const color = e.color || '#ffffff';
        ctx.strokeStyle = color;
        ctx.globalAlpha = alpha * 0.8;
        ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.arc(cx, cy, 2 + t * 26, 0, Math.PI * 2); ctx.stroke();
        ctx.fillStyle = color;
        ctx.globalAlpha = alpha * 0.25;
        ctx.beginPath(); ctx.arc(cx, cy, 2 + t * 26, 0, Math.PI * 2); ctx.fill();
        ctx.globalAlpha = 1;
        break;
      }
    }
  }
}

function drawSelection() {
  if (state.selectedCivId == null) return;
  const civ = state.civsMap.get(state.selectedCivId);
  if (!civ || civ.isDeleted) return;
  const g = state.grid, cs = g.cellSize;
  ctx.save();
  // 蚂蚁线行进（负向偏移 → 顺时针流动感）
  const dashOff = -(now * 0.02) % 18;
  ctx.setLineDash([10, 8]);
  ctx.lineDashOffset = dashOff;
  ctx.strokeStyle = U.rgba(civ.color, 0.95);
  ctx.lineWidth = 1.6;
  ctx.shadowColor = U.rgba(civ.color, 0.9);
  ctx.shadowBlur = 6;
  ctx.beginPath();
  for (const i of civ.territory) {
    const x = cellX(i), y = cellY(i);
    const px = x * cs, py = y * cs;
    if (x === 0 || g.owner[i - 1] !== civ.id) { ctx.moveTo(px, py); ctx.lineTo(px, py + cs); }
    if (x === g.cols - 1 || g.owner[i + 1] !== civ.id) { ctx.moveTo(px + cs, py); ctx.lineTo(px + cs, py + cs); }
    if (y === 0 || g.owner[i - g.cols] !== civ.id) { ctx.moveTo(px, py); ctx.lineTo(px + cs, py); }
    if (y === g.rows - 1 || g.owner[i + g.cols] !== civ.id) { ctx.moveTo(px, py + cs); ctx.lineTo(px + cs, py + cs); }
  }
  ctx.stroke();
  ctx.restore();
}

function drawCapitalsAndLabels(dpr) {
  const cs = state.grid.cellSize;
  ctx.textAlign = 'center';

  for (const civ of state.civs) {
    if (civ.isDeleted) continue;
    // 首都：文明色星徽 + 外环（沉稳庄重）
    const cx = (civ.capital.x + 0.5) * cs, cy = (civ.capital.y + 0.5) * cs;
    ctx.save();
    ctx.translate(cx, cy);
    const pulse = 0.5 + 0.5 * Math.sin(now * 0.0022 + civ.id);
    // 底座暗环
    ctx.fillStyle = 'rgba(5,7,10,0.55)';
    ctx.beginPath(); ctx.arc(0, 0, 7, 0, Math.PI * 2); ctx.fill();
    // 文明色光环（呼吸）
    ctx.strokeStyle = U.rgba(civ.color, 0.4 + pulse * 0.35);
    ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.arc(0, 0, 6.5, 0, Math.PI * 2); ctx.stroke();
    // 星徽缓慢自转
    ctx.rotate(now * 0.00035);
    ctx.fillStyle = '#f5f0e0';
    ctx.shadowColor = civ.color;
    ctx.shadowBlur = 7;
    starPath(ctx, 5.0, 2.1);
    ctx.fill();
    ctx.restore();

    // ── v7 州府：小城郭徽（金色半环 + ⌂），远于首都的治理中心 ──
    if (state.provinces && state.provinces.length) {
      const zoom = cam.zoom;
      if (zoom >= 0.5) {
        for (const p of state.provinces) {
          if (p.civ !== civ.id || p.seat === civ.capital.idx) continue;
          const sx = (cellX(p.seat) + 0.5) * cs, sy = (cellY(p.seat) + 0.5) * cs;
          // 视口裁剪
          const viewW = cam.vw / zoom, viewH = cam.vh / zoom;
          if (sx < cam.x - viewW / 2 - 10 || sx > cam.x + viewW / 2 + 10 ||
              sy < cam.y - viewH / 2 - 10 || sy > cam.y + viewH / 2 + 10) continue;
          ctx.save();
          ctx.translate(sx, sy);
          // 底暗环
          ctx.fillStyle = 'rgba(5,7,10,0.5)';
          ctx.beginPath(); ctx.arc(0, 0, 4.6, 0, Math.PI * 2); ctx.fill();
          // 金色断环（州权）
          ctx.strokeStyle = `rgba(214,178,94,${0.55 + 0.2 * Math.sin(now * 0.002 + p.id)})`;
          ctx.lineWidth = 1.0;
          ctx.beginPath(); ctx.arc(0, 0, 4.2, 0.3, Math.PI * 2 - 0.3); ctx.stroke();
          // 府治字符
          ctx.font = '600 5px sans-serif';
          ctx.textAlign = 'center';
          ctx.fillStyle = '#e8d5a3';
          ctx.fillText('⌂', 0, 1.8);
          ctx.restore();
          // 州名（中倍率以上）
          if (zoom >= 0.9) {
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            const spq = worldToScreen(sx, sy - 6);
            ctx.globalAlpha = 0.62;
            ctx.font = `500 8.5px 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif`;
            ctx.fillStyle = 'rgba(232,213,163,0.85)';
            ctx.fillText(p.name, spq.x, spq.y);
            ctx.globalAlpha = 1;
            cameraTransform(dpr);
          }
        }
      }
    }

    // 名称标签（屏幕空间尺寸恒定；稍有规模即常显）
    const big = civ.territory.length >= 10;
    const labelAlpha = big ? Math.max(0.82, Math.min(1, (cam.zoom - 0.72) * 1.8)) : Math.min(1, (cam.zoom - 0.85) * 2.2);
    if (labelAlpha <= 0.05) continue;
    const c = centroid(civ);
    const sp = worldToScreen((c.x + 0.5) * cs, (c.y + 0.5) * cs);
    if (sp.x < -70 || sp.y < -34 || sp.x > cam.vw + 70 || sp.y > cam.vh + 34) continue;
    const areaPx = civ.territory.length * cs * cs * cam.zoom * cam.zoom;
    if (areaPx < 700 && !big) continue; // 极小文明高倍率才显示

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const size = U.clamp(11 + Math.sqrt(civ.territory.length) * 0.45, 11, 16);
    ctx.font = `600 ${size}px 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', system-ui, sans-serif`;
    const label = civ.name;
    const stage = CONFIG.stages[civ.stage];
    const tw = ctx.measureText(label).width;
    // 药丸底：半透明暗底 + 文明色顶线
    const padX = 9, pillH = size + 8;
    ctx.globalAlpha = 0.72 * labelAlpha;
    ctx.fillStyle = 'rgba(8,11,16,0.92)';
    roundRect(ctx, sp.x - tw / 2 - padX, sp.y + 7, tw + padX * 2, pillH, 4);
    ctx.fill();
    ctx.fillStyle = U.rgba(civ.color, 0.85);
    ctx.fillRect(sp.x - tw / 2 - padX, sp.y + 7, tw + padX * 2, 2);
    // 国名
    ctx.globalAlpha = labelAlpha;
    ctx.fillStyle = U.shade(civ.color, 0.42);
    ctx.fillText(label, sp.x, sp.y + 7 + size + 2);
    // 阶段（小号，置于药丸下方）
    ctx.font = `${size - 3}px 'PingFang SC', 'Microsoft YaHei', system-ui, sans-serif`;
    ctx.fillStyle = 'rgba(200,208,218,0.6)';
    ctx.fillText(stage.icon + ' ' + stage.name, sp.x, sp.y + 7 + pillH + size - 4);
    ctx.globalAlpha = 1;
    cameraTransform(dpr); // 恢复世界变换
  }
}

function roundRect(c, x, y, w, h, r) {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

function starPath(c, R, r) {
  c.beginPath();
  for (let s = 0; s < 5; s++) {
    const a1 = -Math.PI / 2 + s * Math.PI * 2 / 5;
    const a2 = a1 + Math.PI / 5;
    c.lineTo(Math.cos(a1) * R, Math.sin(a1) * R);
    c.lineTo(Math.cos(a2) * r, Math.sin(a2) * r);
  }
  c.closePath();
}

let waveFlashUntil = 0;
Bus.on('wave', () => { waveFlashUntil = performance.now() + 1300; });
function drawWaveFlash() {
  if (performance.now() > waveFlashUntil) return;
  const t = 1 - (waveFlashUntil - performance.now()) / 1300;
  ctx.fillStyle = `rgba(140,180,255,${0.16 * (1 - t)})`;
  ctx.fillRect(0, 0, cam.vw, cam.vh);
}

// ─────────────────────────── 小地图 ───────────────────────────
let lastMini = 0;
const TERRAIN_MINI = [[62, 66, 42], [40, 84, 54], [92, 74, 46], [86, 90, 100], [26, 52, 86], [108, 86, 42]]; // 制图小地色（提亮）
export function renderMinimap(force) {
  if (!mctx || !state.grid) return;
  if (!force && now - lastMini < 600) return;
  lastMini = now;
  const g = state.grid;
  const img = mctx.createImageData(g.cols, g.rows);
  const data = img.data;
  for (let i = 0; i < g.n; i++) {
    const o = g.owner[i];
    const [tr, tg, tb] = TERRAIN_MINI[g.terrain[i]];
    let r = tr, gg = tg, b = tb;
    if (o) {
      const civ = state.civsMap.get(o);
      if (civ) {
        const [cr, cg, cb] = U.hexToRgb(civ.color);
        // 领土色与地形色 65:35 混合 → 既见版图又见地理
        r = (cr * 0.74 + tr * 0.26) | 0; gg = (cg * 0.74 + tg * 0.26) | 0; b = (cb * 0.74 + tb * 0.26) | 0;
      }
    }
    const p = i * 4;
    data[p] = r; data[p + 1] = gg; data[p + 2] = b; data[p + 3] = 255;
  }
  mctx.putImageData(img, 0, 0);
  // v5 集团军亮点（1px，文明色；会战中白色闪烁）
  if (state.armySystem?.enabled && state.armies?.length) {
    for (const a of state.armies) {
      const cx = cellX(a.cell), cy = cellY(a.cell);
      mctx.fillStyle = (state.gameTime - (a._battleT || -9) <= 2) ? '#ffffff' : (state.civsMap.get(a.civ)?.color || '#fff');
      mctx.fillRect(cx - 1, cy - 1, 2, 2);
    }
  }
  // 视口框
  mctx.strokeStyle = 'rgba(255,255,255,0.95)';
  mctx.lineWidth = 1.6;
  const vwCells = cam.vw / cam.zoom / g.cellSize, vhCells = cam.vh / cam.zoom / g.cellSize;
  mctx.strokeRect(Math.max(0, cam.x / g.cellSize - vwCells / 2), Math.max(0, cam.y / g.cellSize - vhCells / 2),
    Math.min(g.cols, vwCells), Math.min(g.rows, vhCells));
}

// 小地图点击跳转
export function initMinimapInteraction() {
  miniCanvas.addEventListener('pointerdown', (e) => {
    const rect = miniCanvas.getBoundingClientRect();
    const fx = (e.clientX - rect.left) / rect.width, fy = (e.clientY - rect.top) / rect.height;
    const g = state.grid;
    centerOnCell(Math.floor(fy * g.rows) * g.cols + Math.floor(fx * g.cols));
  });
}

// 悬停信息（供 UI 提示）
export function hoverInfo() {
  const g = state.grid;
  if (!g || hoverCellIdx < 0) return null;
  const o = g.owner[hoverCellIdx];
  const civ = o ? state.civsMap.get(o) : null;
  return {
    cellIdx: hoverCellIdx,
    terrain: TERRAIN[g.terrain[hoverCellIdx]].name,
    resource: g.resource[hoverCellIdx] ? RES_INFO[g.resource[hoverCellIdx]].name : null,
    loyalty: g.loyalty[hoverCellIdx],
    civ: civ ? { id: civ.id, name: civ.name, race: civ.race } : null,
  };
}
