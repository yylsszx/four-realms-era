// ═══════════════════════════════════════════════════════════
// nn_tactical.js — 军团战术神经网络（fourrealms_tactical_v1）浏览器推理
//
// 每支军团「自己的脑」：36 维战术观测 → 8 任务分布
//   advance 推进 / siege 围攻 / intercept 截击 / defend 戍边
//   suppress 维稳 / drill 演训 / rest 休整 / retreat 溃退
//
// 链路：training/train_tactical.py（BC）→ export_tactical.py（FRN1+manifest）
//       → 本模块加载即奇偶自检（max|Δ| > 2e-3 拒绝）→ registerTacticalNet
// 未就绪时 armies.js 自动用规则教师驱动，行为不受影响。
// ═══════════════════════════════════════════════════════════
import { parseBin, linear, silu, softmaxInPlace } from './nn.js';
import { state, Bus, addEvent } from './core.js';
import { registerTacticalNet } from './armies.js';

const MODEL_BASE = 'models/fourrealms_tactical_v1';
const PARITY_TOL = 2e-3;
const OBS_DIM = 36;
const ACTIONS = ['advance', 'siege', 'intercept', 'defend', 'suppress', 'drill', 'rest', 'retreat'];

export const Tactical = {
  status: 'unloaded',       // unloaded | loading | ready | failed
  failReason: '',
  W: null,                   // {name: Float32Array}
  order: null,               // 层序（按 Sequential）
  ready: false,
  info: { version: '', params: 0 },
  stats: { calls: 0, avgMs: 0 },

  async load(baseUrl = MODEL_BASE) {
    if (this.status === 'loading' || this.ready) return this.status;
    this.status = 'loading';
    try {
      const [mj, mb] = await Promise.all([
        fetch(`${baseUrl}.json`).then(r => { if (!r.ok) throw new Error(`manifest HTTP ${r.status}`); return r.json(); }),
        fetch(`${baseUrl}.bin`).then(r => { if (!r.ok) throw new Error(`weights HTTP ${r.status}`); return r.arrayBuffer(); }),
      ]);
      this._install(mj, mb);
    } catch (e) {
      this.status = 'failed';
      this.failReason = e.message || String(e);
      console.info('[四界纪元·战术神经网] 未加载（规则教师驱动）：', this.failReason);
    }
    return this.status;
  },

  _install(mj, bin) {
    if (mj.dims?.obs !== OBS_DIM || mj.dims?.actions !== 8) throw new Error('战术网维度不匹配');
    const T = parseBin(bin);
    this.W = {};
    this.order = [];
    for (const [name, arr] of Object.entries(T.map)) {
      this.W[name] = arr;
      this.order.push(name);
    }
    // 隐藏层工作区（先建——奇偶校验即用）
    this._buf = [new Float32Array(128), new Float32Array(128), new Float32Array(96)];
    // 层序：net.0.weight → net.0.bias → net.2.… → net.6.logits
    const seq = (k) => parseInt(k.split('.')[1], 10) * 10 + (k.includes('bias') ? 1 : 0);
    this.order.sort((a, b) => seq(a) - seq(b));

    // 加载即奇偶校验
    let maxDiff = 0;
    for (const v of mj.testVectors || []) {
      const probs = this._forward(Float32Array.from(v.input));
      for (let i = 0; i < probs.length; i++) maxDiff = Math.max(maxDiff, Math.abs(probs[i] - v.expect[i]));
    }
    if (maxDiff > PARITY_TOL) throw new Error(`战术网奇偶校验失败 max|Δ|=${maxDiff.toExponential(2)}`);

    this.info = { version: mj.version, params: mj.params };
    this.ready = true;
    this.status = 'ready';
    state._tacticalInfo = { version: mj.version, params: mj.params };
    console.info(`[四界纪元·战术神经网] ${mj.version} 已加载（${mj.params.toLocaleString()} 参数，奇偶校验 max|Δ|=${maxDiff.toExponential(1)}）`);
    Bus.emit('tacticalNetReady', this.info);
  },

  _forward(obs) {
    let x = obs;
    // 3 个隐藏层（Linear+SiLU）+ 输出层
    let layer = 0;
    for (let li = 0; li < 3; li++) {
      const W = this.W[`net.${li * 2}.weight`], b = this.W[`net.${li * 2}.bias`];
      const out = this._buf[layer++];
      linear(x, W, b, out, x.length, out.length);
      for (let i = 0; i < out.length; i++) out[i] = silu(out[i]);
      x = out;
    }
    const logits = new Float32Array(8);
    linear(x, this.W['net.6.weight'], this.W['net.6.bias'], logits, x.length, 8);
    softmaxInPlace(logits, 8);
    return logits;
  },

  /** 决策：argmax（高置信）；低置信（熵大）时回落 argmax——确定性策略，护栏在 armies.js */
  decide(obs) {
    const t0 = performance.now();
    const probs = this._forward(obs);
    let best = 0;
    for (let i = 1; i < probs.length; i++) if (probs[i] > probs[best]) best = i;
    // 遥测均耗
    this.stats.calls++;
    this.stats.avgMs = this.stats.avgMs * 0.95 + (performance.now() - t0) * 0.05;
    if (state._tacticalInfo) state._tacticalInfo.avgMs = this.stats.avgMs.toFixed(3);
    return ACTIONS[best];
  },

  /** 概率输出（UI 调试显示用） */
  probs(obs) { return this._forward(obs); },
};

// 注册进 armies.js（决策管线自动切换；护栏与玩家军令在 armies.js 层执行）
registerTacticalNet({
  ready: false,             // 占位——加载成功后换真身
  decide: null,
});
Tactical.load().then(() => {
  if (Tactical.ready) {
    registerTacticalNet(Tactical);
    addEvent('军团战术神经网已接管各军调度', '#d4a843', 'civ');
  }
});
