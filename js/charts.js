// ═══════════════════════════════════════════════════════════
// charts.js — 趋势迷你图（零依赖 Canvas 2D）
// 世界总览侧的文明数 / 领土占比 / 全球压力 / 战争热度曲线。
// 设计：暗底 + 双序列（主序 + 参考序），末端圆点 + 数值标签。
// ═══════════════════════════════════════════════════════════

/**
 * 绘制一条趋势曲线。
 * @param {HTMLCanvasElement} canvas 目标画布
 * @param {Array<{turn:number, v:number}>} data 采样序列（升序）
 * @param {Object} opts
 *   color      主线色
 *   fill       是否填充渐变面积
 *   clear      是否先清空画布（叠加第二序列时传 false）
 *   refColor   参考线色（如压力上限）
 *   refValue   参考值（画一条水平虚线）
 *   label      左上角标签
 */
export function drawTrend(canvas, data, opts = {}) {
  if (!canvas || !data || data.length < 2) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = canvas.clientWidth || canvas.width;
  const H = canvas.clientHeight || canvas.height;
  if (canvas.width !== Math.floor(W * dpr) || canvas.height !== Math.floor(H * dpr)) {
    canvas.width = Math.floor(W * dpr);
    canvas.height = Math.floor(H * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (opts.clear !== false) ctx.clearRect(0, 0, W, H);

  const color = opts.color || '#d9a441';
  const pad = { l: 4, r: 4, t: 8, b: 4 };
  let lo = Infinity, hi = -Infinity;
  for (const d of data) { if (d.v < lo) lo = d.v; if (d.v > hi) hi = d.v; }
  if (opts.refValue != null) { lo = Math.min(lo, opts.refValue); hi = Math.max(hi, opts.refValue); }
  if (opts.zeroBase) lo = 0;                       // 归零基线：多序列叠加时可比
  if (hi - lo < 1e-6) { hi = lo + 1; lo = Math.max(0, lo - 1); }
  const span = hi - lo;
  const t0 = data[0].turn, t1 = data[data.length - 1].turn || t0 + 1;
  const xOf = (t) => pad.l + (t - t0) / Math.max(1, t1 - t0) * (W - pad.l - pad.r);
  const yOf = (v) => pad.t + (1 - (v - lo) / span) * (H - pad.t - pad.b);

  // 网格基线（三条极淡横线）
  if (opts.clear !== false) {
    ctx.strokeStyle = 'rgba(140,158,190,0.07)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let k = 1; k <= 3; k++) {
      const y = pad.t + (k / 4) * (H - pad.t - pad.b);
      ctx.moveTo(pad.l, y); ctx.lineTo(W - pad.r, y);
    }
    ctx.stroke();
  }

  // 参考线
  if (opts.clear !== false && opts.refValue != null) {
    ctx.strokeStyle = opts.refColor || 'rgba(224,82,82,0.4)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    const y = yOf(opts.refValue);
    ctx.moveTo(pad.l, y); ctx.lineTo(W - pad.r, y);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 面积填充
  if (opts.fill !== false) {
    const grad = ctx.createLinearGradient(0, pad.t, 0, H - pad.b);
    grad.addColorStop(0, withAlpha(color, 0.22));
    grad.addColorStop(1, withAlpha(color, 0.0));
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(xOf(data[0].turn), H - pad.b);
    for (const d of data) ctx.lineTo(xOf(d.turn), yOf(d.v));
    ctx.lineTo(xOf(data[data.length - 1].turn), H - pad.b);
    ctx.closePath();
    ctx.fill();
  }

  // 主线
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.6;
  ctx.lineJoin = 'round';
  ctx.beginPath();
  for (let k = 0; k < data.length; k++) {
    const x = xOf(data[k].turn), y = yOf(data[k].v);
    if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.stroke();

  // 末端点 + 微光
  const last = data[data.length - 1];
  const lx = xOf(last.turn), ly = yOf(last.v);
  ctx.fillStyle = color;
  ctx.shadowColor = color;
  ctx.shadowBlur = 5;
  ctx.beginPath(); ctx.arc(lx, ly, 2.4, 0, Math.PI * 2); ctx.fill();
  ctx.shadowBlur = 0;
}

function withAlpha(hex, a) {
  if (hex.startsWith('rgba') || hex.startsWith('rgb')) return hex;
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return `rgba(${r},${g},${b},${a})`;
}
