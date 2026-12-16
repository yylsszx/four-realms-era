// ═══════════════════════════════════════════════════════════
// render.js — 渲染引擎
// 性能架构：静态地形层(一次性烘焙) + 领土层(脏格增量重绘) + 动态层
// 替代原版 SVG 数千节点的方案
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, Bus, rng } from './core.js';
import { TERRAIN, RES, RES_INFO, cellX, cellY, setDirtySink } from './world.js';
import { centroid, borderCells } from './civs.js';
import { cam, screenToCell, worldToScreen, centerOnCell } from './camera.js';

let mainCanvas, ctx, miniCanvas, mctx;
let terrainLayer, tctx;     // 静态地形
let territoryLayer, lctx;   // 领土（脏格更新）
const dirtySet = new Set();
const effects = [];
let now = 0;
let hoverCellIdx = -1;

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
      // 基底色 + 微变化
      const jitter = (U.hash(i) - 0.5) * 0.16;
      tctx.fillStyle = shadeColor(t.color, jitter);
      tctx.fillRect(px, py, cs, cs);

      // 地形符号
      const r = U.hash(i * 7 + 1);
      tctx.fillStyle = 'rgba(255,255,255,0.05)';
      switch (g.terrain[i]) {
        case 1: // 森林：小三角树
          if (r < 0.7) {
            tctx.fillStyle = 'rgba(70,140,90,0.35)';
            const tx = px + 3 + r * 4, ty = py + 3 + (U.hash(i * 3) * 4);
            tctx.beginPath();
            tctx.moveTo(tx, ty + 5); tctx.lineTo(tx + 2.5, ty); tctx.lineTo(tx + 5, ty + 5);
            tctx.closePath(); tctx.fill();
          }
          break;
        case 2: // 丘陵：弧
          if (r < 0.5) {
            tctx.strokeStyle = 'rgba(160,140,100,0.3)'; tctx.lineWidth = 1;
            tctx.beginPath(); tctx.arc(px + 6, py + 8, 3.5, Math.PI, 0); tctx.stroke();
          }
          break;
        case 3: // 山脉：峰
          tctx.strokeStyle = 'rgba(200,200,210,0.4)'; tctx.lineWidth = 1;
          tctx.beginPath();
          tctx.moveTo(px + 1.5, py + 9); tctx.lineTo(px + 6, py + 2.5); tctx.lineTo(px + 10.5, py + 9);
          tctx.stroke();
          if (r < 0.5) { tctx.fillStyle = 'rgba(230,230,240,0.5)'; tctx.fillRect(px + 5, py + 2.5, 2, 2); }
          break;
        case 4: // 水域：波纹
          if (r < 0.35) {
            tctx.strokeStyle = 'rgba(90,140,200,0.22)'; tctx.lineWidth = 1;
            tctx.beginPath();
            tctx.moveTo(px + 2, py + 4 + r * 6); tctx.quadraticCurveTo(px + 6, py + 2 + r * 6, px + 10, py + 4 + r * 6);
            tctx.stroke();
          }
          break;
        case 5: // 荒漠：沙点
          if (r < 0.4) { tctx.fillStyle = 'rgba(220,190,120,0.18)'; tctx.fillRect(px + 3 + r * 6, py + 3 + U.hash(i * 11) * 6, 1.5, 1.5); }
          break;
        default: // 平原：草点
          if (r < 0.3) { tctx.fillStyle = 'rgba(120,180,120,0.16)'; tctx.fillRect(px + 3 + r * 6, py + 3 + U.hash(i * 13) * 6, 1.5, 1.5); }
      }

      // 资源标记
      const res = g.resource[i];
      if (res !== RES.NONE) {
        const info = RES_INFO[res];
        tctx.fillStyle = info.color;
        tctx.globalAlpha = 0.85;
        const cx = px + cs / 2, cy = py + cs / 2;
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
  // 暗角
  const grd = tctx.createRadialGradient(g.w / 2, g.h / 2, Math.min(g.w, g.h) * 0.3, g.w / 2, g.h / 2, Math.max(g.w, g.h) * 0.75);
  grd.addColorStop(0, 'rgba(0,0,0,0)');
  grd.addColorStop(1, 'rgba(0,0,0,0.45)');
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

  // 填充：领土色半透明（透出地形）
  const a = 0.34 + U.hash(i) * 0.14;
  lctx.fillStyle = U.rgba(civ.color, a);
  lctx.fillRect(px, py, cs, cs);

  // 占领阶段罩层
  const occ = g.occPhase[i];
  if (occ === 1) { lctx.fillStyle = 'rgba(120,10,10,0.35)'; lctx.fillRect(px, py, cs, cs); }
  else if (occ === 2) { lctx.fillStyle = 'rgba(120,10,10,0.15)'; lctx.fillRect(px, py, cs, cs); }

  // 忠诚度过低示警纹
  const loy = g.loyalty[i];
  if (loy < 0.28 && civ.territory.length > 8) {
    lctx.strokeStyle = 'rgba(255,120,60,0.5)';
    lctx.lineWidth = 1;
    lctx.beginPath();
    lctx.moveTo(px, py + cs); lctx.lineTo(px + cs, py);
    lctx.stroke();
  }

  // 边界描线
  lctx.strokeStyle = U.rgba(civ.color, 0.95);
  lctx.lineWidth = 1.6;
  lctx.beginPath();
  const o = owner;
  if (x === 0 || g.owner[i - 1] !== o) { lctx.moveTo(px, py); lctx.lineTo(px, py + cs); }
  if (x === g.cols - 1 || g.owner[i + 1] !== o) { lctx.moveTo(px + cs, py); lctx.lineTo(px + cs, py + cs); }
  if (y === 0 || g.owner[i - g.cols] !== o) { lctx.moveTo(px, py); lctx.lineTo(px + cs, py); }
  if (y === g.rows - 1 || g.owner[i + g.cols] !== o) { lctx.moveTo(px, py + cs); lctx.lineTo(px + cs, py + cs); }
  lctx.stroke();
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
  ctx.strokeStyle = 'rgba(255,255,255,0.75)';
  ctx.lineWidth = 1.8;
  const pulse = 0.5 + 0.5 * Math.sin(now * 0.005);
  ctx.shadowColor = 'rgba(255,255,255,0.9)';
  ctx.shadowBlur = 4 + pulse * 5;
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
    // 首都星标
    const cx = (civ.capital.x + 0.5) * cs, cy = (civ.capital.y + 0.5) * cs;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(now * 0.0004);
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = civ.color;
    ctx.shadowBlur = 6;
    starPath(ctx, 5.2, 2.2);
    ctx.fill();
    ctx.restore();

    // 名称标签（屏幕空间尺寸恒定；稍有规模即常显）
    const big = civ.territory.length >= 10;
    const labelAlpha = big ? Math.max(0.82, Math.min(1, (cam.zoom - 0.72) * 1.8)) : Math.min(1, (cam.zoom - 0.85) * 2.2);
    if (labelAlpha <= 0.05) continue;
    const c = centroid(civ);
    const sp = worldToScreen((c.x + 0.5) * cs, (c.y + 0.5) * cs);
    if (sp.x < -60 || sp.y < -30 || sp.x > cam.vw + 60 || sp.y > cam.vh + 30) continue;
    const areaPx = civ.territory.length * cs * cs * cam.zoom * cam.zoom;
    if (areaPx < 700 && !big) continue; // 极小文明高倍率才显示

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const size = U.clamp(10 + Math.sqrt(civ.territory.length) * 0.5, 10, 15);
    ctx.font = `bold ${size}px 'Courier New', 'Noto Sans SC', monospace`;
    const label = civ.name;
    const stage = CONFIG.stages[civ.stage];
    // 阴影底
    ctx.globalAlpha = 0.55 * labelAlpha;
    ctx.fillStyle = '#000';
    const tw = ctx.measureText(label).width + 16;
    ctx.fillRect(sp.x - tw / 2, sp.y + 8, tw, size + 4);
    ctx.globalAlpha = labelAlpha;
    ctx.fillStyle = U.shade(civ.color, 0.35);
    ctx.fillText(label, sp.x, sp.y + 8 + size);
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.font = `${size - 3}px 'Courier New', monospace`;
    ctx.fillText(stage.icon + ' ' + stage.name, sp.x, sp.y + 8 + size + size - 1);
    ctx.globalAlpha = 1;
    cameraTransform(dpr); // 恢复世界变换
  }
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
export function renderMinimap(force) {
  if (!mctx || !state.grid) return;
  if (!force && now - lastMini < 600) return;
  lastMini = now;
  const g = state.grid;
  const img = mctx.createImageData(g.cols, g.rows);
  const data = img.data;
  for (let i = 0; i < g.n; i++) {
    const o = g.owner[i];
    let r = 8, gg = 10, b = 14;
    if (o) {
      const civ = state.civsMap.get(o);
      if (civ) { const [cr, cg, cb] = U.hexToRgb(civ.color); r = cr; gg = cg; b = cb; }
    } else if (g.terrain[i] === 4) { r = 14; gg = 26; b = 40; }
    const p = i * 4;
    data[p] = r; data[p + 1] = gg; data[p + 2] = b; data[p + 3] = 255;
  }
  mctx.putImageData(img, 0, 0);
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
