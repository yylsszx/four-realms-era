// ═══════════════════════════════════════════════════════════
// world.js — 世界网格 / 地形与资源生成 / 格子存取
// 核心性能重构：字符串键 Map → TypedArray 索引访问
// ═══════════════════════════════════════════════════════════
import { state, CONFIG, U, Rng } from './core.js';

export const TERRAIN = [
  { key: 'plain',    name: '平原', fertility: 1.0, defense: 1.0, cost: 1.0, color: '#33371f' },
  { key: 'forest',   name: '森林', fertility: 0.7, defense: 1.25, cost: 1.2, color: '#1d3a26' },
  { key: 'hills',    name: '丘陵', fertility: 0.5, defense: 1.45, cost: 1.4, color: '#39301c' },
  { key: 'mountain', name: '山脉', fertility: 0.2, defense: 1.9, cost: 2.2, color: '#3c4048' },
  { key: 'water',    name: '水域', fertility: 0.0, defense: 1.0, cost: Infinity, color: '#12283f' },
  { key: 'desert',   name: '荒漠', fertility: 0.15, defense: 1.1, cost: 1.6, color: '#4d3f1e' },
];
export const T_PLAIN = 0, T_FOREST = 1, T_HILLS = 2, T_MOUNTAIN = 3, T_WATER = 4, T_DESERT = 5;

export const RES = { NONE: 0, FOOD: 1, MATERIALS: 2, ENERGY: 3, TECH: 4 };
export const RES_INFO = [
  null,
  { key: 'food', name: '沃土', color: '#4caf50' },
  { key: 'materials', name: '矿脉', color: '#ff9800' },
  { key: 'energy', name: '灵能', color: '#2196f3' },
  { key: 'tech', name: '遗构', color: '#9c27b0' },
];

export function buildWorld(width, height, seed, terrainScale = 0.6, richness = 1.0) {
  const cellSize = CONFIG.cellSize;
  const cols = Math.max(20, Math.floor(width / cellSize));
  const rows = Math.max(14, Math.floor(height / cellSize));
  const n = cols * rows;

  const grid = {
    cols, rows, cellSize, w: cols * cellSize, h: rows * cellSize, n,
    owner: new Int16Array(n),          // 0 = 无主, 否则文明id
    terrain: new Uint8Array(n),
    elevation: new Float32Array(n),    // 地形高程（渲染山体阴影用）
    resource: new Uint8Array(n),
    loyalty: new Float32Array(n),      // 每格忠诚度
    occPhase: new Uint8Array(n),      // 0=本土 1=军管 2=过渡 3=归化
    occTimer: new Uint16Array(n),
    penetration: new Float32Array(n),  // 文化渗透累积
    penTarget: new Int16Array(n),      // 渗透目标文明
    fertility: new Float32Array(n),   // 综合肥力(含资源)
    claimable: 0,
  };
  state.grid = grid;

  // ── 地形生成：分形值噪声 ──
  genTerrain(grid, seed, terrainScale);
  // ── 资源分布 ──
  genResources(grid, seed, richness);
  // ── 肥力汇总 ──
  for (let i = 0; i < n; i++) {
    const t = TERRAIN[grid.terrain[i]];
    let f = t.fertility;
    const r = grid.resource[i];
    if (r === RES.FOOD) f += 0.8; else if (r === RES.MATERIALS) f += 0.3; else if (r === RES.ENERGY) f += 0.25; else if (r === RES.TECH) f += 0.2;
    grid.fertility[i] = f;
    if (t.cost !== Infinity) grid.claimable++;
  }
  return grid;
}

function fbm(rng, x, y, octaves) {
  let v = 0, amp = 0.5, freq = 1, tot = 0;
  for (let o = 0; o < octaves; o++) {
    v += rng.smoothNoise(x * freq, y * freq) * amp;
    tot += amp; amp *= 0.5; freq *= 2;
  }
  return v / tot;
}

function genTerrain(grid, seed, scale) {
  const rng = new Rng(seed);
  const { cols, rows, terrain, elevation } = grid;
  const o1 = 3.2 * scale + 0.8, o2 = 6.5 * scale + 1.5;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      const e1 = fbm(rng, (x / cols) * o1 + 31.7, (y / rows) * o1 * 0.75 + 11.3, 4);
      const e2 = fbm(rng, (x / cols) * o2 + 97.1, (y / rows) * o2 * 0.75 + 53.9, 3);
      const edge = edgeFalloff(x, y, cols, rows); // 边缘抬升为山地，形成天然屏障
      const e = e1 * 0.72 + e2 * 0.28 + edge * 0.16;
      elevation[i] = e;                    // 保留高程 → 烘焙时做山体阴影
      let t;
      if (e < 0.30) t = T_WATER;
      else if (e < 0.38) t = T_PLAIN;
      else if (e < 0.55) t = T_FOREST;
      else if (e < 0.68) t = T_HILLS;
      else if (e < 0.80) t = T_DESERT;
      else t = T_MOUNTAIN;
      terrain[i] = t;
    }
  }
}
function edgeFalloff(x, y, cols, rows) {
  const dx = Math.min(x, cols - 1 - x) / cols, dy = Math.min(y, rows - 1 - y) / rows;
  const d = Math.min(dx, dy);
  return d < 0.06 ? (0.06 - d) / 0.06 : 0;
}

function genResources(grid, seed, richness) {
  const rng = new Rng((seed ^ 0x5f3759df) >>> 0);
  const { cols, rows, terrain, resource } = grid;
  const chance = 0.05 * richness;
  // 沃土成片分布
  for (let y = 1; y < rows - 1; y++) {
    for (let x = 1; x < cols - 1; x++) {
      const i = y * cols + x;
      if (terrain[i] === T_WATER) continue;
      const f = fbm(rng, (x / cols) * 5 + 7.3, (y / rows) * 4 + 3.1, 3);
      if (f > 0.66 && rng.chance(0.55)) resource[i] = RES.FOOD;
    }
  }
  // 矿脉 / 灵能 / 遗构 散点 + 聚簇
  for (let i = 0; i < grid.n; i++) {
    if (terrain[i] === T_WATER || resource[i] !== RES.NONE) continue;
    const t = terrain[i];
    if (rng.chance(chance)) {
      if (t === T_HILLS || t === T_MOUNTAIN) resource[i] = RES.MATERIALS;
      else if (rng.chance(0.34)) resource[i] = RES.ENERGY;
      else if (rng.chance(0.5)) resource[i] = RES.MATERIALS;
      else resource[i] = RES.FOOD;
    } else if (rng.chance(chance * 0.22)) {
      resource[i] = rng.chance(0.4) ? RES.TECH : RES.ENERGY;
    }
  }
}

// ─────────────────────────── 格子工具 ───────────────────────────
export function idx(cx, cy) { return cy * state.grid.cols + cx; }
export function cellX(i) { return i % state.grid.cols; }
export function cellY(i) { return (i / state.grid.cols) | 0; }
export function cellCenter(i) { return { x: (cellX(i) + 0.5) * state.grid.cellSize, y: (cellY(i) + 0.5) * state.grid.cellSize }; }
export function inBounds(cx, cy) { return cx >= 0 && cy >= 0 && cx < state.grid.cols && cy < state.grid.rows; }
export function ownerAt(i) { return state.grid.owner[i]; }
export function terrainAt(i) { return state.grid.terrain[i]; }

// 四方向邻居（数组复用避免 GC）
export const N4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
export function neighbors(i, out) {
  const g = state.grid, cx = cellX(i), cy = cellY(i);
  let k = 0;
  for (let d = 0; d < 4; d++) {
    const nx = cx + N4[d][0], ny = cy + N4[d][1];
    if (nx >= 0 && ny >= 0 && nx < g.cols && ny < g.rows) out[k++] = ny * g.cols + nx;
  }
  return k;
}
const _nb = new Array(4);

// 该格是否属于某文明边界（与异主/无主格相邻）
export function isBorderOf(i, civId) {
  const k = neighbors(i, _nb);
  for (let d = 0; d < k; d++) if (state.grid.owner[_nb[d]] !== civId) return true;
  return false;
}

export function claimableAt(i) { return state.grid.terrain[i] !== T_WATER; }

// ─────────────────────────── 领土变更原语 ───────────────────────────
// 所有领土变化必须经由这两个函数，保证数据一致
export function setOwner(i, civId) {
  const g = state.grid, old = g.owner[i];
  if (old === civId) return;
  g.owner[i] = civId;
  state.ownerVersion = (state.ownerVersion || 0) + 1;   // v7：WASM 快照同步计数
  if (old !== 0) {
    const prev = state.civsMap.get(old);
    if (prev && !prev.isDeleted) {
      prev.territorySet.delete(i);
      const k = prev.territory.indexOf(i);
      if (k >= 0) prev.territory.splice(k, 1);
      prev.borderDirty = true; prev.centroidDirty = true; prev.cacheDirty = true;
    }
  }
  if (civId !== 0) {
    const c = state.civsMap.get(civId);
    if (c && !c.isDeleted) {
      c.territorySet.add(i);
      c.territory.push(i);
      c.borderDirty = true; c.centroidDirty = true; c.cacheDirty = true;
    }
  }
  g.loyalty[i] = old !== 0 && civId !== 0 ? 0.3 : (civId !== 0 ? 0.55 : 0); // 新征服地忠诚低
  g.occPhase[i] = old !== 0 && civId !== 0 ? 1 : 0;
  g.occTimer[i] = old !== 0 && civId !== 0 ? 22 : 0;
  g.penetration[i] = 0; g.penTarget[i] = 0;
  Bus_setDirty(i);
  // 邻格一并置脏：邻居的边界线/前线标记随本次易主而改变
  const k = neighbors(i, _nb);
  for (let d = 0; d < k; d++) Bus_setDirty(_nb[d]);
}

// 由 render.js 注入的脏标记回调（避免循环依赖）
let _dirtyFn = null;
export function setDirtySink(fn) { _dirtyFn = fn; }
export function Bus_setDirty(i) { if (_dirtyFn) _dirtyFn(i); }
export function markCivDirty(civ) { if (_dirtyFn && civ) for (const i of civ.territory) _dirtyFn(i); }

// ─────────────────────────── 找点工具 ───────────────────────────
export function randomEmptyCell(minDistFromCivs = 4) {
  const g = state.grid;
  for (let tries = 0; tries < 400; tries++) {
    const i = Math.floor(Math.random() * g.n);
    if (g.terrain[i] === T_WATER || g.owner[i] !== 0) continue;
    if (minDistFromCivs > 0 && nearestCivDist(i) < minDistFromCivs) continue;
    return i;
  }
  // 退化：任意无水无主格
  for (let tries = 0; tries < 800; tries++) {
    const i = Math.floor(Math.random() * g.n);
    if (g.terrain[i] !== T_WATER && g.owner[i] === 0) return i;
  }
  return -1;
}

export function nearestCivDist(i) {
  const g = state.grid, cx = cellX(i), cy = cellY(i);
  let best = Infinity;
  for (const c of state.civs) {
    const d = Math.hypot(cellX(c.capital.idx) - cx, cellY(c.capital.idx) - cy);
    if (d < best) best = d;
  }
  return best;
}

// 计算两格 BFS 距离（限制步数，用于补给线判断）
export function bfsDistance(startIdx, isPassable, maxSteps = 60) {
  const g = state.grid;
  const dist = new Int16Array(g.n).fill(-1);
  const queue = [startIdx];
  dist[startIdx] = 0;
  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    const cd = dist[cur];
    if (cd >= maxSteps) continue;
    const k = neighbors(cur, _nb);
    for (let d = 0; d < k; d++) {
      const nb = _nb[d];
      if (dist[nb] !== -1 || !isPassable(nb)) continue;
      dist[nb] = cd + 1;
      queue.push(nb);
    }
  }
  return dist;
}

// ─────────────────────────── 世界统计 ───────────────────────────
export function worldStats() {
  const g = state.grid;
  let owned = 0, water = 0;
  for (let i = 0; i < g.n; i++) {
    if (g.terrain[i] === T_WATER) water++;
    else if (g.owner[i] !== 0) owned++;
  }
  return { total: g.n, water, owned, claimable: g.claimable, ownedShare: owned / Math.max(1, g.claimable) };
}
