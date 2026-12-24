// ═══════════════════════════════════════════════════════════
// camera.js — 视角控制：缩放 / 平移 / 触控 / 点选
// 输入系统 v2（触控重做）：
//   · 单指/鼠标拖动 → 1:1 即时跟手平移（消除平滑滞后感）
//   · 松手滑动力度 → 惯性滑动（帧率无关的指数摩擦）
//   · 双指 → 同时支持捏合缩放与双指平移（追踪中点位移）
//   · 点按判定：位移 < 10px 且时长 < 350ms（长按不误触选择）
//   · 触屏双击 → 以指下点为中心放大
//   · 悬浮提示仅对鼠标指针生效，触屏不再乱弹
// ═══════════════════════════════════════════════════════════
import { state, Bus } from './core.js';

export const cam = {
  x: 0, y: 0, zoom: 1,          // 当前（平滑值）
  tx: 0, ty: 0, tzoom: 1,        // 目标
  vw: 800, vh: 600,              // 视口 CSS 尺寸
  minZoom: 0.2, maxZoom: 12,
  initialized: false,
};

// 惯性速度（屏幕 px/s）
const vel = { x: 0, y: 0 };
const MOMENTUM_MIN = 26;         // 低于该速度停止惯性（px/s）
const FRICTION = 3.4;            // 摩擦系数（指数衰减率）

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

  // ── 指针（统一鼠标 / 触摸 / 触控笔） ──
  const pointers = new Map();     // pointerId → {x, y, sx, sy, t0, vx, vy, lastT, type}
  let dragMoved = false;
  let downAt = 0;
  let maxPointers = 0;            // 本次手势中出现过的最大指针数（双指手势不触发点按）
  let pinchDist = 0;              // 上次双指间距
  let pinchMid = null;            // 上次双指中点
  let lastTap = { t: 0, x: 0, y: 0 }; // 双击检测

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return; // 仅主键
    pointers.set(e.pointerId, {
      x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY,
      t0: performance.now(), lastT: performance.now(), vx: 0, vy: 0, type: e.pointerType,
    });
    try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* 部分环境不支持 */ }
    dragMoved = false;
    downAt = performance.now();
    maxPointers = Math.max(maxPointers, pointers.size);
    // 新手势开始 → 立即终止惯性
    vel.x = 0; vel.y = 0;
    if (pointers.size === 1) canvas.classList.add('panning');
    if (pointers.size === 2) {
      dragMoved = true; // 双指手势绝非点按
      const pts = [...pointers.values()];
      pinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      pinchMid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    const p = pointers.get(e.pointerId);
    if (!p) {
      // 未按下的移动：仅鼠标产生悬浮
      if (e.pointerType === 'mouse') Bus.emit('hover', { x: e.clientX, y: e.clientY });
      return;
    }
    const now = performance.now();
    const dt = Math.max(1, now - p.lastT);
    const dx = e.clientX - p.x, dy = e.clientY - p.y;
    p.x = e.clientX; p.y = e.clientY;
    p.lastT = now;

    if (pointers.size === 1) {
      // 单指/鼠标拖动：累计位移超过阈值才算拖动（点按防误触）
      if (Math.abs(e.clientX - p.sx) + Math.abs(e.clientY - p.sy) > 9) dragMoved = true;
      if (dragMoved) {
        // 速度采样（指数平滑，单位 px/s）
        p.vx = p.vx * 0.72 + (dx / dt * 1000) * 0.28;
        p.vy = p.vy * 0.72 + (dy / dt * 1000) * 0.28;
        panBy(dx, dy, true); // 即时跟手：当前位与目标位一起动，无平滑延迟
      }
    } else if (pointers.size === 2) {
      dragMoved = true;
      const pts = [...pointers.values()];
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const mid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
      if (pinchDist > 8 && dist > 8) {
        // 以双指中点为锚缩放（即时应用，避免锚点漂移）
        zoomImmediate(cam.tzoom * (dist / pinchDist), mid.x, mid.y);
      }
      if (pinchMid) panBy(mid.x - pinchMid.x, mid.y - pinchMid.y, true); // 双指整体平移
      pinchDist = dist;
      pinchMid = mid;
    }
    // 悬浮仅鼠标（拖动时更新）
    if (e.pointerType === 'mouse') Bus.emit('hover', { x: e.clientX, y: e.clientY });
  });

  const endPointer = (e, cancelled) => {
    const p = pointers.get(e.pointerId);
    pointers.delete(e.pointerId);
    if (pointers.size < 2) { pinchDist = 0; pinchMid = null; }
    if (pointers.size === 0) canvas.classList.remove('panning');

    if (!p || cancelled) {
      if (pointers.size === 1) {
        // 双指抬其一 → 剩余手指继续拖动：重置其参考点，避免跳变
        const rest = [...pointers.values()][0];
        rest.sx = rest.x; rest.sy = rest.y;
        dragMoved = false;
      }
      return;
    }
    if (pointers.size === 1) {
      const rest = [...pointers.values()][0];
      rest.sx = rest.x; rest.sy = rest.y;
      dragMoved = false;
      return; // 双指手势结束，剩余手指抬起不再触发点击
    }
    if (pointers.size > 0) return;

    // ── 全部抬起 ──
    const dur = performance.now() - downAt;
    if (!dragMoved && dur < 350 && maxPointers <= 1) {
      // 点按：双击（触屏）→ 放大；否则视为选择
      const nowT = performance.now();
      const isDouble = nowT - lastTap.t < 320 &&
        Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 48;
      if (isDouble && e.pointerType !== 'mouse') {
        zoomAt(cam.tzoom * 2.1, e.clientX, e.clientY);
        lastTap = { t: 0, x: 0, y: 0 };
      } else {
        lastTap = { t: nowT, x: e.clientX, y: e.clientY };
        handleClick(e.clientX, e.clientY);
      }
    } else if (dragMoved && p.type !== 'mouse') {
      // 惯性：触屏拖动松手 → 按末速度继续滑
      const sp = Math.hypot(p.vx, p.vy);
      if (sp > 160 && dur < 600) { vel.x = p.vx; vel.y = p.vy; }
    }
    maxPointers = 0;
  };
  canvas.addEventListener('pointerup', (e) => endPointer(e, false));
  canvas.addEventListener('pointercancel', (e) => endPointer(e, true));
  canvas.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse') Bus.emit('hover', null);
  });
  // 上下文菜单（触屏长按）不干扰
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    // 触控板捏合（ctrl+wheel）与普通滚轮统一处理；deltaMode 兼容行模式
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 16; else if (e.deltaMode === 2) dy *= 100;
    const factor = Math.exp(-dy * (e.ctrlKey ? 0.006 : 0.0016));
    zoomAt(cam.tzoom * factor, e.clientX, e.clientY);
  }, { passive: false });

  // 鼠标双击 → 跳转该文明首都
  canvas.addEventListener('dblclick', (e) => {
    const civ = civAtScreen(e.clientX, e.clientY);
    if (civ) centerOnCell(civ.capital.idx, Math.max(2.6, cam.tzoom));
  });
}

// ─────────────────────────── 平移 / 缩放原语 ───────────────────────────
// immediate=true：当前位与目标位同步移动（拖动跟手）；false：仅目标（键盘/按钮，靠平滑追赶）
export function panBy(dx, dy, immediate = false) {
  cam.tx -= dx / cam.zoom;
  cam.ty -= dy / cam.zoom;
  if (immediate) { cam.x = cam.tx; cam.y = cam.ty; }
  clampCam();
}

export function zoomAt(zoom, sx, sy) {
  zoom = Math.max(cam.minZoom, Math.min(cam.maxZoom, zoom));
  const before = screenToWorld(sx, sy);
  cam.tzoom = zoom;
  cam.tx = before.x - (sx - cam.vw / 2) / zoom;
  cam.ty = before.y - (sy - cam.vh / 2) / zoom;
  clampCam();
}

// 双指捏合：即时应用（当前位与目标位一起），避免缓动造成的锚点漂移
function zoomImmediate(zoom, sx, sy) {
  zoomAt(zoom, sx, sy);
  cam.zoom = cam.tzoom; cam.x = cam.tx; cam.y = cam.ty;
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
  const w = { x: cam.x + (sx - cam.vw / 2) / cam.zoom, y: cam.y + (sy - cam.vh / 2) / cam.zoom };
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
  const oldTx = cam.tx, oldTy = cam.ty;
  if (g.w + 2 * m > 2 * halfW) cam.tx = Math.max(halfW - m, Math.min(cam.tx, g.w - halfW + m));
  else cam.tx = g.w / 2;
  if (g.h + 2 * m > 2 * halfH) cam.ty = Math.max(halfH - m, Math.min(cam.ty, g.h - halfH + m));
  else cam.ty = g.h / 2;
  // 撞边界 → 该方向惯性停止
  if (cam.tx !== oldTx) vel.x = 0;
  if (cam.ty !== oldTy) vel.y = 0;
}

function handleClick(sx, sy) {
  // v5 军令模式：点击地下达敕令（优先于普通选格）
  if (state.commandMode) {
    Bus.emit('mapClick', { sx, sy, cell: screenToCell(sx, sy), command: true });
    return;
  }
  Bus.emit('mapClick', { sx, sy, cell: screenToCell(sx, sy), command: false });
  const civ = civAtScreen(sx, sy);
  if (civ) {
    state.selectedCivId = civ.id;
    Bus.emit('selectCiv', civ.id);
  } else {
    state.selectedCivId = null;
    Bus.emit('selectCiv', null);
  }
}

// ─────────────────────────── 每帧更新 ───────────────────────────
export function cameraFrame(dtMs) {
  // 惯性滑动（帧率无关的指数摩擦）
  const sp = Math.hypot(vel.x, vel.y);
  if (sp > MOMENTUM_MIN) {
    panBy(-vel.x * dtMs / 1000, -vel.y * dtMs / 1000, true);
    const decay = Math.exp(-FRICTION * dtMs / 1000);
    vel.x *= decay; vel.y *= decay;
  } else { vel.x = 0; vel.y = 0; }

  // 平滑追赶（键盘/按钮/双击等目标位移动）
  const k = 1 - Math.pow(0.001, dtMs);
  cam.x += (cam.tx - cam.x) * k;
  cam.y += (cam.ty - cam.y) * k;
  cam.zoom += (cam.tzoom - cam.zoom) * k;
}

// 键盘平移（保持平滑）
export function keyPan(dx, dy) {
  panBy(-dx * 60, -dy * 60);
}

export function zoomStep(factor) {
  zoomAt(cam.tzoom * factor, cam.vw / 2, cam.vh / 2);
}
