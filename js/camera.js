// ═══════════════════════════════════════════════════════════
// camera.js — 视角控制：缩放 / 平移 / 触控 / 点选
// ═══════════════════════════════════════════════════════════
import { state, Bus } from './core.js';

export const cam = {
  x: 0, y: 0, zoom: 1,          // 当前（平滑值）
  tx: 0, ty: 0, tzoom: 1,        // 目标
  vw: 800, vh: 600,              // 视口 CSS 尺寸
  minZoom: 0.2, maxZoom: 12,
  initialized: false,
};

export function initCamera(canvas) {
  cam.canvas = canvas;
  const ro = () => { cam.vw = window.innerWidth; cam.vh = window.innerHeight; };
  ro();
  window.addEventListener('resize', ro);

  if (!cam.initialized) {
    fitWorld(true);
    cam.x = cam.tx; cam.y = cam.ty; cam.zoom = cam.tzoom;
    cam.initialized = true;
  }

  // ── 指针（统一鼠标/触摸） ──
  const pointers = new Map();
  let dragMoved = false, lastPinchDist = 0, downAt = 0;

  canvas.addEventListener('pointerdown', (e) => {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY });
    try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* 部分环境不支持 */ }
    dragMoved = false; downAt = performance.now();
    if (pointers.size === 1) canvas.classList.add('panning');
  });

  canvas.addEventListener('pointermove', (e) => {
    const p = pointers.get(e.pointerId);
    if (!p) { Bus.emit('hover', { x: e.clientX, y: e.clientY }); return; }
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    if (pointers.size === 1) {
      if (Math.abs(e.clientX - p.sx) + Math.abs(e.clientY - p.sy) > 4) dragMoved = true;
      panBy(dx, dy);
    } else if (pointers.size === 2) {
      dragMoved = true;
      const pts = [...pointers.values()];
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (lastPinchDist > 0) {
        const factor = dist / lastPinchDist;
        zoomAt(cam.tzoom * factor, (pts[0].x + pts[1].x) / 2, (pts[0].y + pts[1].y) / 2);
      }
      lastPinchDist = dist;
    }
    Bus.emit('hover', { x: e.clientX, y: e.clientY });
  });

  const endPointer = (e) => {
    const p = pointers.get(e.pointerId);
    pointers.delete(e.pointerId);
    if (pointers.size < 2) lastPinchDist = 0;
    if (pointers.size === 0) canvas.classList.remove('panning');
    // 点击（无拖拽即视为点击，长按不动也算）
    if (p && !dragMoved) {
      handleClick(e.clientX, e.clientY);
    }
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);
  canvas.addEventListener('pointerleave', (e) => { Bus.emit('hover', null); });

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.16 : 1 / 1.16;
    zoomAt(cam.tzoom * factor, e.clientX, e.clientY);
  }, { passive: false });

  canvas.addEventListener('dblclick', (e) => {
    const w = screenToWorld(e.clientX, e.clientY);
    const civ = civAtScreen(e.clientX, e.clientY);
    if (civ) centerOnCell(civ.capital.idx, 3);
  });
}

export function panBy(dx, dy) {
  cam.tx -= dx / cam.zoom;
  cam.ty -= dy / cam.zoom;
  clampCam();
}

export function zoomAt(zoom, sx, sy) {
  zoom = Math.max(cam.minZoom, Math.min(cam.maxZoom, zoom));
  const before = screenToWorld(sx, sy);
  cam.tzoom = zoom;
  // 保持指针下的世界点不动
  cam.tx = before.x - (sx - cam.vw / 2) / zoom;
  cam.ty = before.y - (sy - cam.vh / 2) / zoom;
  clampCam();
}

export function screenToWorld(sx, sy) {
  return {
    x: cam.tx + (sx - cam.vw / 2) / cam.tzoom,
    y: cam.ty + (sy - cam.vh / 2) / cam.tzoom,
  };
}

export function worldToScreen(wx, wy) {
  return {
    x: (wx - cam.x) * cam.zoom + cam.vw / 2,
    y: (wy - cam.y) * cam.zoom + cam.vh / 2,
  };
}

export function screenToCell(sx, sy) {
  const g = state.grid;
  if (!g) return -1;
  const w = screenToWorld(sx, sy);
  const cx = Math.floor(w.x / g.cellSize), cy = Math.floor(w.y / g.cellSize);
  if (cx < 0 || cy < 0 || cx >= g.cols || cy >= g.rows) return -1;
  return cy * g.cols + cx;
}

export function civAtScreen(sx, sy) {
  const g = state.grid;
  if (!g) return null;
  const i = screenToCell(sx, sy);
  if (i < 0) return null;
  const o = g.owner[i];
  return o ? state.civsMap.get(o) || null : null;
}

export function centerOnCell(idx, zoom = null) {
  const g = state.grid;
  cam.tx = ((idx % g.cols) + 0.5) * g.cellSize;
  cam.ty = (Math.floor(idx / g.cols) + 0.5) * g.cellSize;
  if (zoom) cam.tzoom = zoom;
  clampCam();
}

export function centerOn(wx, wy, zoom = null) {
  cam.tx = wx; cam.ty = wy;
  if (zoom) cam.tzoom = zoom;
  clampCam();
}

export function fitWorld(instant = false) {
  const g = state.grid;
  if (!g) return;
  cam.tx = g.w / 2; cam.ty = g.h / 2;
  cam.tzoom = Math.min(cam.vw / g.w, cam.vh / g.h) * 0.98;
  cam.minZoom = cam.tzoom * 0.85;
  if (instant) { cam.x = cam.tx; cam.y = cam.ty; cam.zoom = cam.tzoom; }
  clampCam();
}

function clampCam() {
  const g = state.grid;
  if (!g) return;
  const halfW = cam.vw / 2 / cam.tzoom, halfH = cam.vh / 2 / cam.tzoom;
  const m = 120; // 世界外余量
  if (g.w + 2 * m > 2 * halfW) cam.tx = Math.max(halfW - m, Math.min(cam.tx, g.w - halfW + m));
  if (g.h + 2 * m > 2 * halfH) cam.ty = Math.max(halfH - m, Math.min(cam.ty, g.h - halfH + m));
}

function handleClick(sx, sy) {
  const civ = civAtScreen(sx, sy);
  if (civ) {
    state.selectedCivId = civ.id;
    Bus.emit('selectCiv', civ.id);
  } else {
    state.selectedCivId = null;
    Bus.emit('selectCiv', null);
  }
}

// 每帧调用：平滑趋近目标
export function cameraFrame(dt) {
  const k = 1 - Math.pow(0.001, dt); // 帧率无关的平滑
  cam.x += (cam.tx - cam.x) * k;
  cam.y += (cam.ty - cam.y) * k;
  cam.zoom += (cam.tzoom - cam.zoom) * k;
}

// 键盘平移
export function keyPan(dx, dy) {
  panBy(-dx * 60, -dy * 60);
}

export function zoomStep(factor) {
  zoomAt(cam.tzoom * factor, cam.vw / 2, cam.vh / 2);
}
