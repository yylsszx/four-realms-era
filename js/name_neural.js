// ═══════════════════════════════════════════════════════════
// name_neural.js — 神经国名引擎（v5）
//
// 把国名系统接入神经网络：两层 GRU 字符模型（PyTorch 训练，
// models/fourrealms_name_v1.{json,bin}）在浏览器内自回归采样。
//
// 稳健性设计（要稳要精细）：
//   · 异步加载 + 奇偶校验（manifest 内置 PyTorch 期望值，max|Δ|>2e-3 拒用）
//   · 结构掩码（DFA）：按「前缀? + 本字1~2 + 政体后缀」逐位约束采样，
//     保证任何输出都是合法国名——网络负责「味道」，词法负责「合法」
//   · 去重与回退：与现存国名撞名自动重试；模型未就绪/采样失败 → 返回 null，
//     调用方（civs.js genCivName）回落旧词池直取
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, Rng } from './core.js';
import { NameNet, NAME_ARCH } from './nn_name.js';
import { NAME_POOLS, NAME_EXT, NAME_PREFIXES, IDEO_SUFFIX } from './name_data.js';

const MODEL_BASE = 'models/fourrealms_name_v1';
const PARITY_TOL = 2e-3;
const MAX_LEN = 6;        // 前缀1 + 本字2 + 后缀3 封顶
const MAX_RETRY = 8;

const usedNames = new Set();   // 本局已用国名（去重）

function addAll(set, arr) { if (arr) for (const c of arr) set.add(c); }

const _firstSets = new Map();
function suffixFirstSet(ideology) {
  if (!_firstSets.has(ideology)) {
    const s = new Set();
    for (const suf of (IDEO_SUFFIX[ideology] || [])) s.add(suf[0]);
    _firstSets.set(ideology, s);
  }
  return _firstSets.get(ideology);
}

// 后缀 DFA：给定已生成的后缀串 suffixStr，返回 {chars:Set, eos:bool}
//   chars = 仍能延续任何政体后缀的下一字符；eos = suffixStr 恰为完整后缀
function suffixStep(suffixStr, ideology) {
  const chars = new Set();
  let eos = false;
  for (const suf of (IDEO_SUFFIX[ideology] || [])) {
    if (suffixStr === suf) { eos = true; continue; }
    if (suf.startsWith(suffixStr)) chars.add(suf[suffixStr.length]);
  }
  return { chars, eos };
}

export const NameNeural = {
  status: 'unloaded',     // unloaded | loading | ready | failed
  failReason: '',
  net: null,
  manifest: null,
  vocab: null,            // string[]：索引 0=BOS 1=EOS
  info: { version: '', params: 0, trainedAt: '' },

  get ready() { return this.status === 'ready'; },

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
      console.warn('[四界纪元·神经命名] 模型加载失败，使用旧词池：', this.failReason);
      return this.status;
    }
  },

  // Node 无头 / 测试管线注入
  loadFromBuffer(manifestJson, binBuffer) { return this._install(manifestJson, binBuffer); },

  _install(mj, bin) {
    try {
      if (!Array.isArray(mj.vocab) || mj.vocab.length < 4) throw new Error('词表缺失');
      if (mj.vocab[0] !== '<BOS>' || mj.vocab[1] !== '<EOS>') throw new Error('词表特殊位不匹配');
      const net = new NameNet(bin);
      const V = mj.vocab.length;
      const maxDiff = this._parityCheck(net, mj, V);
      if (maxDiff > PARITY_TOL) throw new Error(`数值一致性校验失败（max|Δ|=${maxDiff.toExponential(2)} > ${PARITY_TOL}）`);
      this.net = net;
      this.manifest = mj;
      this.vocab = mj.vocab;
      this.info = { version: mj.version || 'v?', params: mj.params || 0, trainedAt: mj.trainedAt || '' };
      this.status = 'ready';
      console.info(`[四界纪元·神经命名] ${mj.version} 已加载（${(mj.params || 0).toLocaleString()} 参数，词表 ${V}，奇偶校验 max|Δ|=${maxDiff.toExponential(1)}）`);
      return this.status;
    } catch (e) {
      this.status = 'failed';
      this.failReason = e.message || String(e);
      console.warn('[四界纪元·神经命名] 模型启用失败，使用旧词池：', this.failReason);
      return this.status;
    }
  },

  _parityCheck(net, mj, V) {
    let maxDiff = 0;
    for (const v of (mj.testVectors || [])) {
      net.reset();
      let h1 = null, h2 = null, logits = null;
      for (const st of v.input.steps) {
        const r = net.step(st.charIdx, Float32Array.from(v.input.cond), V, h1, h2);
        h1 = r.h1; h2 = r.h2; logits = r.logits;
      }
      for (let i = 0; i < V; i++) maxDiff = Math.max(maxDiff, Math.abs(logits[i] - v.expect.logits[i]));
    }
    return maxDiff;
  },

  /**
   * 神经采样一个国名（同步；未就绪/失败返回 null）
   * @param race  'human'|'calamity'|'nether'|'end'
   * @param ideology 政体 key
   * @param opts {seed?:number(可复现), temp?:number(0.5~1.4, 默认0.92)}
   */
  generate(race, ideology, opts = {}) {
    if (!this.ready || !this.net) return null;
    const raceI = Math.max(0, CONFIG.races.indexOf(race));
    const ideoI = Math.max(0, CONFIG.ideologies.indexOf(ideology));
    const temp = Math.min(1.4, Math.max(0.5, opts.temp ?? 0.92));
    const seed = opts.seed ?? ((Math.random() * 2 ** 31) | 0);
    const rand = new Rng(seed);

    // 撞名防御：活文明 + 本局历史
    const live = new Set(usedNames);
    for (const c of state.civs) if (c && c.name) live.add(c.name);

    for (let retry = 0; retry < MAX_RETRY; retry++) {
      const seedVec = new Float32Array(16);
      for (let i = 0; i < 16; i++) seedVec[i] = rand.range(-1, 1);
      const cond = new Float32Array(NAME_ARCH.condDim);
      cond[raceI] = 1;
      cond[4 + ideoI] = 1;
      cond.set(seedVec, 9);

      const name = this._sampleOne(cond, temp, race, ideology, rand);
      if (name && !live.has(name)) {
        usedNames.add(name);
        if (usedNames.size > 4000) usedNames.clear();
        return name;
      }
    }
    return null;
  },

  // 单次自回归采样 + DFA 结构掩码
  _sampleOne(cond, temp, race, ideology, rand) {
    const net = this.net, V = this.vocab.length;
    net.reset();
    let h1 = null, h2 = null, charIdx = NAME_ARCH.BOS;
    const chars = [];          // 已生成字符
    let suffixStr = null;      // 进入后缀模式后的已生成后缀串

    for (let t = 0; t < MAX_LEN; t++) {
      const r = net.step(charIdx, cond, V, h1, h2);
      h1 = r.h1; h2 = r.h2;

      // ── DFA：合法下一字符 ──
      let allowed, eosAllowed = false;
      if (suffixStr !== null) {
        const st = suffixStep(suffixStr, ideology);
        allowed = st.chars; eosAllowed = st.eos;
      } else if (chars.length === 0) {
        allowed = new Set(NAME_PREFIXES);
        addAll(allowed, NAME_POOLS[race]);
        addAll(allowed, NAME_EXT[race] || []);
      } else {
        allowed = new Set();
        addAll(allowed, NAME_POOLS[race]);
        addAll(allowed, NAME_EXT[race] || []);
        for (const ch of suffixFirstSet(ideology)) allowed.add(ch);
      }
      if (allowed.size === 0 && !eosAllowed) return null;

      // ── 掩码 + 温度采样 ──
      const logits = r.logits;
      const okIdx = [];
      const okP = [];
      let mx = -Infinity;
      for (let i = 0; i < V; i++) {
        const isOk = (i === NAME_ARCH.EOS) ? eosAllowed : allowed.has(this.vocab[i]);
        if (!isOk) continue;
        if (logits[i] > mx) mx = logits[i];
      }
      let sum = 0;
      for (let i = 0; i < V; i++) {
        const isOk = (i === NAME_ARCH.EOS) ? eosAllowed : allowed.has(this.vocab[i]);
        if (!isOk) continue;
        const p = Math.exp((logits[i] - mx) / temp);
        okIdx.push(i); okP.push(p); sum += p;
      }
      if (!okIdx.length) return null;
      let pickV = rand.next() * sum, chosen = okIdx[okIdx.length - 1];
      for (let k = 0; k < okIdx.length; k++) {
        pickV -= okP[k];
        if (pickV <= 0) { chosen = okIdx[k]; break; }
      }

      if (chosen === NAME_ARCH.EOS) {
        return chars.length >= 3 ? chars.join('') : null;
      }
      const ch = this.vocab[chosen];
      if (!ch || ch.length !== 1) return null;
      chars.push(ch);
      charIdx = chosen;
      if (suffixStr !== null) suffixStr += ch;
      else if (suffixFirstSet(ideology).has(ch)) suffixStr = ch;
    }
    return null;   // 超长未停 → 废弃重试
  },

  // UI 预览批采样（创造工坊「掷名」按钮等）
  preview(race, ideology, n = 5) {
    const out = [];
    for (let k = 0; k < n; k++) {
      const nm = this.generate(race, ideology, {});
      if (nm) out.push(nm);
    }
    return out;
  },
};

// ── 对外单一入口：神经优先，旧词池兜底（civs.js / workshop.js 共用） ──
export function nnCivName(race, ideology, opts = {}) {
  if (state.nnNaming !== false) {
    const nm = NameNeural.generate(race, ideology, opts);
    if (nm) return nm;
  }
  return null;
}

// 掷名（无论引擎是否就绪都能出名字）：神经 → 旧词池
export function rollCivName(race, ideology, rand = Math.random) {
  const nn = nnCivName(race, ideology);
  if (nn) return nn;
  const pool = NAME_POOLS[race] || NAME_POOLS.human;
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const base = rand() < 0.35 ? pick(pool) + pick(pool) : pick(pool);
  return base + pick(IDEO_SUFFIX[ideology] || ['国']);
}
