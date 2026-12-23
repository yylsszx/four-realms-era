// ═══════════════════════════════════════════════════════════
// ai_neural.js — 神经决策后端适配器（PyTorch → 浏览器）
//
// 职责：
//   1. 加载 models/fourrealms_policy_v3.{json,bin}（PyTorch 训练产物）
//   2. 加载即自检：用 manifest 内置测试向量做 JS↔PyTorch 数值一致性校验，
//      最大偏差 > 2e-3 即拒绝启用（绝不带病上线）；
//   3. 校验特征维度与 js/ai_features.js 一致；
//   4. 对外提供单次前向的决策概率（ai.js 消费，batch=1）。
//
// 安全性：任何异常都只会让 Neural.ready = false，游戏自动回落 Q 表后端，
// 决策系统永不因模型问题而崩溃。
// ═══════════════════════════════════════════════════════════
import { Net, NN_ARCH } from './nn.js';
import { state } from './core.js';
import { buildObs, SELF_DIM, PAIR_DIM, GLOBAL_DIM, MAX_OTHERS, N_STRATEGIES, N_DOCTRINES, SPEC_VERSION } from './ai_features.js';

const MODEL_BASE = 'models/fourrealms_policy_v3';
const PARITY_TOL = 2e-3;

// 决策概率：一次前向 → 五个动作头的分布
//   macroP  [5]  宏观国策
//   warP    [7][3] 每邻邦槽位的 战和动作（维持/升级/缓和）
//   doctrineP [7][5] 每邻邦槽位的 战争学说（v3；v2 模型无此头 → undefined）
//   policyP [4]  政策取向
//   expandP number 扩张门概率
//   slotIds [7]  槽位对应的文明 id（-1 = 空）
export const Neural = {
  status: 'unloaded',      // unloaded | loading | ready | failed
  failReason: '',
  net: null,
  manifest: null,
  info: { version: '', params: 0, trainedAt: '' },

  get ready() { return this.status === 'ready'; },

  // ── 浏览器：fetch 加载 ──
  async load(baseUrl = MODEL_BASE) {
    if (this.status === 'loading' || this.status === 'ready') return this.status;
    this.status = 'loading';
    try {
      const [mj, mb] = await Promise.all([
        fetch(`${baseUrl}.json`).then(r => { if (!r.ok) throw new Error(`manifest HTTP ${r.status}`); return r.json(); }),
        fetch(`${baseUrl}.bin`).then(r => { if (!r.ok) throw new Error(`weights HTTP ${r.status}`); return r.arrayBuffer(); }),
      ]);
      return this._install(mj, mb);
    } catch (e) {
      this.status = 'failed';
      this.failReason = e.message || String(e);
      console.warn('[四界纪元·神经决策] 模型加载失败，使用 Q 表后端：', this.failReason);
      return this.status;
    }
  },

  // ── Node 无头：直接注入缓冲（训练/测试管线用） ──
  loadFromBuffer(manifestJson, binBuffer) { return this._install(manifestJson, binBuffer); },

  _install(mj, bin) {
    try {
      if (mj.specVersion !== SPEC_VERSION) throw new Error(`特征规范不匹配：模型 ${mj.specVersion} vs 运行时 ${SPEC_VERSION}`);
      const d = mj.dims || {};
      if (d.self !== SELF_DIM || d.pair !== PAIR_DIM || d.global !== GLOBAL_DIM
        || d.maxOthers !== MAX_OTHERS || d.strategies !== N_STRATEGIES) throw new Error('特征维度不匹配');
      if (mj.arch && (mj.arch.dModel !== NN_ARCH.dModel || mj.arch.nLayers !== NN_ARCH.nLayers
        || mj.arch.nHeads !== NN_ARCH.nHeads)) throw new Error('网络结构不匹配');
      const net = new Net(bin);
      // 加载即数值自检：JS 前向 vs manifest 内置的 PyTorch 期望输出
      const maxDiff = this._parityCheck(net, mj.testVectors || []);
      if (maxDiff > PARITY_TOL) throw new Error(`数值一致性校验失败（max |Δ| = ${maxDiff.toExponential(2)} > ${PARITY_TOL}）`);
      this.net = net;
      this.manifest = mj;
      this.info = { version: mj.version || 'v?', params: mj.params || 0, trainedAt: mj.trainedAt || '' };
      this.status = 'ready';
      this._memo = null;
      console.info(`[四界纪元·神经决策] ${mj.version} 已加载（${(mj.params || 0).toLocaleString()} 参数，奇偶校验 max|Δ|=${maxDiff.toExponential(1)}）`);
      return this.status;
    } catch (e) {
      this.status = 'failed';
      this.failReason = e.message || String(e);
      console.warn('[四界纪元·神经决策] 模型启用失败，使用 Q 表后端：', this.failReason);
      return this.status;
    }
  },

  _parityCheck(net, vectors) {
    let maxDiff = 0;
    for (const v of vectors) {
      const out = net.forward(
        Float32Array.from(v.input.self),
        Float32Array.from(v.input.others),
        Float32Array.from(v.input.mask),
        Float32Array.from(v.input.global),
        v.input.macroAct,
      );
      const cmp = (got, want) => { for (let i = 0; i < got.length; i++) maxDiff = Math.max(maxDiff, Math.abs(got[i] - want[i])); };
      cmp(out.macro, v.expect.macro);
      cmp(out.war, v.expect.war);
      if (v.expect.doctrine && out.doctrine) cmp(out.doctrine, v.expect.doctrine);
      cmp(out.policy, v.expect.policy);
      maxDiff = Math.max(maxDiff, Math.abs(out.expand - v.expect.expand));
    }
    return maxDiff;
  },

  // ─────────────────────────── 决策接口 ───────────────────────────
  // 单回合单文明记忆化（同回合多次决策复用同一次前向）
  decide(civ) {
    if (!this.ready || !this.net) return null;
    try {
      const key = civ.id * 1000000 + state.gameTime;
      if (this._memo && this._memo.key === key) return this._memo.res;
      const obs = buildObs(civ);
      // 两段式：宏观先行，再以宏观为条件取下层动作（自回归）
      const out = this.net.forward(obs.self, obs.others, obs.mask, obs.global, -1);
      const macroP = softmax(out.macro, 1.0);
      const macroArg = argmax(macroP);
      const out2 = this.net.forward(obs.self, obs.others, obs.mask, obs.global, macroArg);
      const res = {
        macroP,
        warP: [],           // [7][3]
        policyP: softmax(out2.policy, 1.0),
        expandP: out2.expand,
        slotIds: obs.ids.slice(0, MAX_OTHERS).concat(new Array(MAX_OTHERS).fill(0)).slice(0, MAX_OTHERS),
      };
      for (let i = 0; i < MAX_OTHERS; i++) res.warP.push(softmax(Array.from(out2.war.subarray(i * 3, i * 3 + 3)), 1.0));
      // v3 模型的学说头：[7][5]（v2 模型无此输出 → res.doctrineP 不存在 → doctrineSlot 返回 null）
      if (out2.doctrine) {
        res.doctrineP = [];
        for (let i = 0; i < MAX_OTHERS; i++) res.doctrineP.push(softmax(Array.from(out2.doctrine.subarray(i * N_DOCTRINES, i * N_DOCTRINES + N_DOCTRINES)), 1.0));
      }
      this._memo = { key, res };
      return res;
    } catch (e) {
      console.warn('[四界纪元·神经决策] 前向异常，本回合回落 Q 表：', e.message);
      return null;
    }
  },

  // 取某邻邦的战和概率槽（不在槽内 → null → 调用方回落 Q 表）
  warSlot(res, civId) {
    if (!res) return null;
    const i = res.slotIds.indexOf(civId);
    return i >= 0 ? res.warP[i] : null;
  },

  // 取某邻邦的战争学说概率槽（v3 模型；v2 模型无 doctrine 头 → null → 调用方回落 Q 表）
  doctrineSlot(res, civId) {
    if (!res || !res.doctrineP) return null;
    const i = res.slotIds.indexOf(civId);
    return i >= 0 ? res.doctrineP[i] : null;
  },
};

// softmax / argmax 工具
function softmax(logits, temp) {
  let mx = -Infinity;
  for (const v of logits) if (v > mx) mx = v;
  let sum = 0;
  const out = new Array(logits.length);
  for (let i = 0; i < logits.length; i++) { out[i] = Math.exp((logits[i] - mx) / temp); sum += out[i]; }
  for (let i = 0; i < out.length; i++) out[i] /= sum;
  return out;
}
function argmax(arr) { let b = 0, bv = -Infinity; for (let i = 0; i < arr.length; i++) if (arr[i] > bv) { bv = arr[i]; b = i; } return b; }
