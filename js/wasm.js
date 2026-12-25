// ═══════════════════════════════════════════════════════════
// wasm.js — WASM 核心绑定（v7 性能层）wasm/wasm_core.wasm
//
// 能力：统一 BFS 寻路引擎（语义 = armies.js 旧 bfs：
//   非水 且 owner∈{无主, 本国, 交战国}；mode 1 = 仅本国）
// 机制：
//   · civ id → slot（1..63）压缩，owner 快照 + warMask 上传
//   · ownerVersion 脏检查——setOwner 后下次 bfs 自动重传快照
//   · 加载失败 / 不支持 → armies.js 自动回落 JS 实现（零行为差异）
// ═══════════════════════════════════════════════════════════
import { state } from './core.js';
import { T_WATER } from './world.js';

export const Wasm = {
  status: 'unloaded',   // unloaded | loading | ready | failed
  ready: false,
  version: 0,
  mem: null,
  ex: null,
  _ownerView: null,
  _waterView: null,
  _warView: null,
  _distView: null,
  _prevView: null,
  _slots: new Map(),          // civId → slot
  _slotList: [],              // slot → civId
  _ownerStamp: -1,
  _warStamp: '',
  stats: { bfs: 0, syncMs: 0, bfsMs: 0 },

  async load(bin = null) {
    if (this.status === 'loading' || this.ready) return this.status;
    this.status = 'loading';
    try {
      if (typeof WebAssembly === 'undefined') throw new Error('WebAssembly 不可用');
      const bytes = bin ?? (await (await fetch('wasm/wasm_core.wasm', { cache: 'force-cache' })).arrayBuffer());
      const { instance } = await WebAssembly.instantiate(bytes, {});
      const ex = instance.exports;
      if (!ex?.fr_bfs) throw new Error('导出缺失');
      this.mem = ex.memory;
      this.ex = ex;
      this.version = ex.fr_version();
      this.ready = true;
      this.status = 'ready';
      state._wasmInfo = { version: this.version, bytes: bytes.byteLength };
      console.info(`[四界纪元·WASM核心] v${this.version} 已加载（${(bytes.byteLength / 1024).toFixed(1)}KB）`);
    } catch (e) {
      this.status = 'failed';
      console.info('[四界纪元·WASM核心] 未加载（JS 引擎驱动）：', e.message);
    }
    return this.status;
  },

  // ── 快照上传（owner 脏检查；water 开局一次；warMask 关系变化时） ──
  _setup() {
    const g = state.grid;
    if (!g || !g.n) return false;
    if (!this._ownerView) {
      const ok = this.ex.fr_setup(g.n, g.cols, g.rows);
      if (!ok) { this.ready = false; this.status = 'failed'; return false; }
      this._ownerView = new Uint8Array(this.mem.buffer, this.ex.fr_owner_ptr(), g.n);
      this._waterView = new Uint8Array(this.mem.buffer, this.ex.fr_water_ptr(), g.n);
      this._warView = new Uint8Array(this.mem.buffer, this.ex.fr_war_ptr(), 64 * 64);
      this._distView = new Int32Array(this.mem.buffer, this.ex.fr_dist_ptr(), g.n);
      this._prevView = new Int32Array(this.mem.buffer, this.ex.fr_prev_ptr(), g.n);
      // water：地形不变——一次上传
      const T = g.terrain, W = this._waterView;
      for (let i = 0; i < g.n; i++) W[i] = T[i] === T_WATER ? 1 : 0;
      this._ownerStamp = -1;
    }
    if (g.n !== this._distView.length) { this._ownerView = null; return this._setup(); }   // 世界重建
    const stamp = state.ownerVersion || 0;
    if (stamp !== this._ownerStamp) {
      // slot 重映射（活跃文明）
      this._slots.clear();
      this._slotList = [0];
      let slot = 0;
      for (const c of state.civs) {
        if (c.isDeleted) continue;
        if (++slot > 63) { slot = 63; break; }   // 超限：后续文明共用末位 slot（罕见；语义近似）
        this._slots.set(c.id, slot);
        this._slotList[slot] = c.id;
      }
      const owner = state.grid.owner, O = this._ownerView, map = this._slots;
      for (let i = 0; i < g.n; i++) O[i] = map.get(owner[i]) || 0;
      this._ownerStamp = stamp;
      this._warStamp = '';
    }
    // warMask：关系 war 状态指纹
    let fp = '';
    for (const [, r] of state.relations) if (r.war) fp += r.a + ':' + r.b + ';';
    if (fp !== this._warStamp) {
      this._warView.fill(0);
      for (const [, r] of state.relations) {
        if (!r.war) continue;
        const sa = this._slots.get(r.a), sb = this._slots.get(r.b);
        if (!sa || !sb) continue;
        this._warView[sa * 64 + sb] = 1;
        this._warView[sb * 64 + sa] = 1;
      }
      this._warStamp = fp;
    }
    return true;
  },

  /**
   * BFS（语义同 armies.js bfs）
   * @param startCell 起始格
   * @param civId 文明 id（快照里映射为 slot）
   * @param maxSteps 步数上限
   * @param mode 0 = 无主+本国+交战（默认）；1 = 仅本国（溃退寻路）
   * @returns {dist: Int32Array, prev: Int32Array} 失败返回 null（调用方回落 JS）
   */
  bfs(startCell, civId, maxSteps, mode = 0) {
    if (!this.ready) return null;
    const t0 = performance.now();
    if (!this._setup()) return null;
    const slot = this._slots.get(civId) || 0;
    const count = this.ex.fr_bfs(startCell, slot, maxSteps, mode);
    this.stats.bfs++;
    this.stats.bfsMs = this.stats.bfsMs * 0.95 + (performance.now() - t0) * 0.05;
    if (!count) return null;
    return { dist: this._distView, prev: this._prevView };
  },
};
