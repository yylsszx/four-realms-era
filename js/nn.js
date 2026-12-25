// ═══════════════════════════════════════════════════════════
// nn.js — 神经网络推理运行时 v4（零依赖，PyTorch → ONNX 等价前向）
//
// 实现与 training/model.py (CivPolicyNet) 逐算子一致的前向传播：
//   Linear / SiLU / LayerNorm(ε=1e-5) / 多头自注意力(6×16, 遮蔽=-1e9)
//   / softmax / sigmoid —— 数值策略与 PyTorch CPU 对齐。
//
// v4：架构参数化 —— new Net(bin, archOverride) 可按 manifest 安装 v3/v4 结构
//     （维度变化：selfDim/pairDim/globalDim；其余结构与权重命名不变）
//
// 权重格式 models/*.bin（training/export.py 产出）：
//   [4B magic "FRN1"][u16 version][u16 保留][u32 张量数]
//   每张量: [u32 名长][utf8 名][u32 ndim][ndim×u32 shape][f32 LE 数据]
//
// 参数名与 PyTorch state_dict 完全一致，加载时强制全量校验：
//   缺任何一个张量即抛错（保证结构版本不漂移）。
// ═══════════════════════════════════════════════════════════

export const NN_ARCH = {
  dModel: 96, nHeads: 6, nLayers: 3, dFF: 224, encHid: 160,
  selfDim: 56, pairDim: 22, globalDim: 12, maxOthers: 7, nStrategies: 5, nDoctrines: 5,
  lnEps: 1e-5,
};

// ─────────────────────────── 基础算子 ───────────────────────────
export function silu(x) { return x * (1 / (1 + Math.exp(-x))); }
function sigmoid(x) { return 1 / (1 + Math.exp(-x)); }

// Linear: y = W·x + b，W 以 [out,in] 行主序平铺
export function linear(x, W, b, out, inDim, outDim) {
  for (let o = 0; o < outDim; o++) {
    let s = b[o];
    const row = o * inDim;
    for (let i = 0; i < inDim; i++) s += W[row + i] * x[i];
    out[o] = s;
  }
}

function layerNorm(x, w, b, out, dim) {
  let mean = 0;
  for (let i = 0; i < dim; i++) mean += x[i];
  mean /= dim;
  let variance = 0;
  for (let i = 0; i < dim; i++) { const d = x[i] - mean; variance += d * d; }
  variance /= dim;
  const inv = 1 / Math.sqrt(variance + NN_ARCH.lnEps);
  for (let i = 0; i < dim; i++) out[i] = (x[i] - mean) * inv * w[i] + b[i];
}

export function softmaxInPlace(x, n) {
  let mx = -Infinity;
  for (let i = 0; i < n; i++) if (x[i] > mx) mx = x[i];
  let sum = 0;
  for (let i = 0; i < n; i++) { x[i] = Math.exp(x[i] - mx); sum += x[i]; }
  for (let i = 0; i < n; i++) x[i] /= sum;
}

// ─────────────────────────── 权重容器 ───────────────────────────
class Tensors {
  constructor(map) { this.map = map; }
  get(name) { return this.map[name]; }
  need(names) {
    for (const n of names) if (!this.map[n]) throw new Error(`nn.js: 缺少权重张量 ${n}（模型与运行时版本不匹配）`);
  }
}

export function parseBin(buf) {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'FRN1') throw new Error('nn.js: 非法的模型文件（magic 不匹配）');
  const version = dv.getUint16(4, true);
  if (version !== 1) throw new Error(`nn.js: 不支持的模型版本 ${version}`);
  const n = dv.getUint32(8, true);
  let off = 12;
  const map = {};
  for (let t = 0; t < n; t++) {
    const nameLen = dv.getUint32(off, true); off += 4;
    let name = '';
    for (let i = 0; i < nameLen; i++) name += String.fromCharCode(dv.getUint8(off + i));
    off += nameLen;
    const ndim = dv.getUint32(off, true); off += 4;
    let count = 1;
    for (let d = 0; d < ndim; d++) { const s = dv.getUint32(off, true); off += 4; count *= s; }
    // 名长非 4 字节对齐 → 不能直接视图，用 slice 拷贝（仅加载期一次性开销）
    const f = new Float32Array(buf.slice(off, off + count * 4));
    off += count * 4;
    map[name] = f;
  }
  return new Tensors(map);
}

// ─────────────────────────── 网络前向 ───────────────────────────
function requiredNames(A) {
  const names = [];
  const addMLP = (p) => { names.push(`${p}.0.weight`, `${p}.0.bias`, `${p}.2.weight`, `${p}.2.bias`); };
  addMLP('enc_self'); addMLP('enc_pair'); addMLP('enc_glob');
  names.push('macro_emb.weight');
  for (let li = 0; li < A.nLayers; li++) {
    const p = `blocks.${li}`;
    names.push(`${p}.ln1.weight`, `${p}.ln1.bias`, `${p}.q.weight`, `${p}.q.bias`,
      `${p}.k.weight`, `${p}.k.bias`, `${p}.v.weight`, `${p}.v.bias`,
      `${p}.proj.weight`, `${p}.proj.bias`, `${p}.ln2.weight`, `${p}.ln2.bias`,
      `${p}.ffn.0.weight`, `${p}.ffn.0.bias`, `${p}.ffn.2.weight`, `${p}.ffn.2.bias`);
  }
  names.push('ln_f.weight', 'ln_f.bias');
  addMLP('head_macro'); addMLP('head_war'); addMLP('head_doctrine'); addMLP('head_policy'); addMLP('head_expand');
  return names;
}

export class Net {
  /**
   * @param buf        FRN1 权重（ArrayBuffer 或已解析 Tensors）
   * @param archOverride  manifest.arch 覆盖（v3/v4 结构参数；缺省 = NN_ARCH v4）
   */
  constructor(buf, archOverride = null) {
    this.A = { ...NN_ARCH, ...(archOverride || {}) };
    this.T = buf instanceof Tensors ? buf : parseBin(buf);
    this.T.need(requiredNames(this.A));
    const A = this.A, D = A.dModel, H = A.nHeads, dh = D / H, N = 9; // 实体数 = 自身+7邻邦+全球
    this.D = D; this.H = H; this.dh = dh; this.N = N;
    // 预分配工作区（零 GC）
    this.tokens = new Float32Array(N * D);
    this.h = new Float32Array(N * D);
    this.qBuf = new Float32Array(N * D);
    this.kBuf = new Float32Array(N * D);
    this.vBuf = new Float32Array(N * D);
    this.attScore = new Float32Array(N);
    this.mhaOut = new Float32Array(N * D);
    const EH = A.encHid, DH = Math.max(A.dFF, 96, 64);
    this.tmp = new Float32Array(Math.max(EH, DH, A.selfDim, 256));
    this.tmp2 = new Float32Array(Math.max(D, 256));
    this.scratch = new Float32Array(D);
    this.hidden = new Float32Array(EH);   // 编码器中间层专用
    // 权重引用缓存：前向热路径零字符串拼接/零 Map 查找
    this.W = {};
    for (const name of requiredNames(A)) this.W[name] = this.T.get(name);
  }

  // 实体编码：MLP(dim→encHid→dModel)
  _encode(x, dim, prefix, outTok) {
    const EH = this.A.encHid, W = this.W;
    linear(x, W[`${prefix}.0.weight`], W[`${prefix}.0.bias`], this.hidden, dim, EH);
    for (let i = 0; i < EH; i++) this.hidden[i] = silu(this.hidden[i]);
    linear(this.hidden, W[`${prefix}.2.weight`], W[`${prefix}.2.bias`], outTok, EH, this.D);
  }

  // Transformer 块 ×2（预归一化）
  _block(li) {
    const W = this.W, { D, N, H, dh } = this, tokens = this.tokens, h = this.h;
    const p = `blocks.${li}`;
    const A = this.A;
    for (let t = 0; t < N; t++) {
      layerNorm(tokens.subarray(t * D, t * D + D), W[`${p}.ln1.weight`], W[`${p}.ln1.bias`], h.subarray(t * D, t * D + D), D);
    }
    // Q/K/V（三个独立投影，各自缓冲）
    const qB = this.qBuf, kB = this.kBuf, vB = this.vBuf;
    for (let t = 0; t < N; t++) {
      const hh = h.subarray(t * D, t * D + D);
      linear(hh, W[`${p}.q.weight`], W[`${p}.q.bias`], qB.subarray(t * D, t * D + D), D, D);
      linear(hh, W[`${p}.k.weight`], W[`${p}.k.bias`], kB.subarray(t * D, t * D + D), D, D);
      linear(hh, W[`${p}.v.weight`], W[`${p}.v.bias`], vB.subarray(t * D, t * D + D), D, D);
    }
    // 注意力（逐目标逐头），遮蔽键 = 邻邦槽位 mask==0（实体 1..7）
    const mhaOut = this.mhaOut, score = this.attScore, mask = this.entityMask;
    const scale = 1 / Math.sqrt(dh);
    for (let t = 0; t < N; t++) {
      for (let head = 0; head < H; head++) {
        const qOff = t * D + head * dh;
        for (let s = 0; s < N; s++) {
          let sc = 0;
          const kOff = s * D + head * dh;
          for (let i = 0; i < dh; i++) sc += qB[qOff + i] * kB[kOff + i];
          sc *= scale;
          if (mask[s] === 0) sc = -1e9;      // 与 torch masked_fill(-1e9) 一致
          score[s] = sc;
        }
        softmaxInPlace(score, N);
        const oOff = t * D + head * dh;
        for (let i = 0; i < dh; i++) mhaOut[oOff + i] = 0;
        for (let s = 0; s < N; s++) {
          const pAtt = score[s];
          if (pAtt === 0) continue;
          const vOff = s * D + head * dh;
          for (let i = 0; i < dh; i++) mhaOut[oOff + i] += pAtt * vB[vOff + i];
        }
      }
    }
    // 投影 + 残差
    const proj = this.tmp;
    for (let t = 0; t < N; t++) {
      linear(mhaOut.subarray(t * D, t * D + D), W[`${p}.proj.weight`], W[`${p}.proj.bias`], proj, D, D);
      for (let i = 0; i < D; i++) tokens[t * D + i] += proj[i];
    }
    // FFN + 残差
    const ffn1 = this.tmp, ffn2 = this.tmp2;
    for (let t = 0; t < N; t++) {
      const tk = tokens.subarray(t * D, t * D + D);
      layerNorm(tk, W[`${p}.ln2.weight`], W[`${p}.ln2.bias`], this.scratch, D);
      linear(this.scratch, W[`${p}.ffn.0.weight`], W[`${p}.ffn.0.bias`], ffn1, D, A.dFF);
      for (let i = 0; i < A.dFF; i++) ffn1[i] = silu(ffn1[i]);
      linear(ffn1, W[`${p}.ffn.2.weight`], W[`${p}.ffn.2.bias`], ffn2, A.dFF, D);
      for (let i = 0; i < D; i++) tokens[t * D + i] += ffn2[i];
    }
  }

  _head(name, x, inDim, hiddenDim, outDim, outBuf) {
    const W = this.W, t1 = this.tmp;
    linear(x, W[`${name}.0.weight`], W[`${name}.0.bias`], t1, inDim, hiddenDim);
    for (let i = 0; i < hiddenDim; i++) t1[i] = silu(t1[i]);
    const out = outBuf || new Float32Array(outDim);
    linear(t1, W[`${name}.2.weight`], W[`${name}.2.bias`], out, hiddenDim, outDim);
    return out;
  }

  /**
   * 前向推理（batch=1）
   * @param selfF   Float32Array(48)
   * @param othersF Float32Array(7×20) 行主序
   * @param maskF   Float32Array(7) 1=有效邻邦
   * @param globalF Float32Array(11)
   * @param macroAct int  已选宏观动作（自回归条件；-1 = 零向量）
   * @returns {macro:Float32Array(5), war:Float32Array(21), doctrine:Float32Array(35),
   *           policy:Float32Array(4), expand:number}
   */
  forward(selfF, othersF, maskF, globalF, macroAct = -1) {
    const { D, N } = this, tokens = this.tokens;
    // ── 实体编码：[自身][邻邦×7][全球] ──
    this._encode(selfF, this.A.selfDim, 'enc_self', tokens.subarray(0, D));
    for (let i = 0; i < this.A.maxOthers; i++) {
      const slot = tokens.subarray((1 + i) * D, (1 + i) * D + D);
      this._encode(othersF.subarray(i * this.A.pairDim, i * this.A.pairDim + this.A.pairDim), this.A.pairDim, 'enc_pair', slot);
    }
    this._encode(globalF, this.A.globalDim, 'enc_glob', tokens.subarray(8 * D, 9 * D));
    this.entityMask = this.entityMask || new Uint8Array(N);
    this.entityMask[0] = 1; this.entityMask[8] = 1;
    for (let i = 0; i < this.A.maxOthers; i++) this.entityMask[1 + i] = maskF[i] >= 0.5 ? 1 : 0;

    // ── Transformer ×n + 末层 LN ──
    for (let li = 0; li < this.A.nLayers; li++) this._block(li);
    const W = this.W;
    for (let t = 0; t < N; t++) {
      layerNorm(tokens.subarray(t * D, t * D + D), W['ln_f.weight'], W['ln_f.bias'], this.scratch, D);
      tokens.set(this.scratch, t * D);
    }

    const selfTok = tokens.subarray(0, D);
    // 宏观头（仅凭观测）
    const macro = this._head('head_macro', selfTok, D, 64, this.A.nStrategies);

    // 自回归条件：ctx = self ⊕ macro_emb
    const ctx = new Float32Array(D);
    if (macroAct >= 0 && macroAct < this.A.nStrategies) {
      const emb = W['macro_emb.weight'];
      for (let i = 0; i < D; i++) ctx[i] = selfTok[i] + emb[macroAct * D + i];
    } else ctx.set(selfTok);

    // 战和头 / 学说头：[ctx ⊕ slot_i] → 3 / 5，7 槽平铺 21 / 35
    const war = this.warOut || (this.warOut = new Float32Array(this.A.maxOthers * 3));
    const doctrine = this.docOut || (this.docOut = new Float32Array(this.A.maxOthers * this.A.nDoctrines));
    const warIn = this.warIn || (this.warIn = new Float32Array(2 * D));
    const wSlot = this.warSlot || (this.warSlot = new Float32Array(3));
    const dSlot = this.docSlot || (this.docSlot = new Float32Array(this.A.nDoctrines));
    for (let i = 0; i < this.A.maxOthers; i++) {
      warIn.set(ctx, 0);
      warIn.set(tokens.subarray((1 + i) * D, (1 + i) * D + D), D);
      this._head('head_war', warIn, 2 * D, 96, 3, wSlot);
      war.set(wSlot, i * 3);
      this._head('head_doctrine', warIn, 2 * D, 96, this.A.nDoctrines, dSlot);
      doctrine.set(dSlot, i * this.A.nDoctrines);
    }

    const policy = this._head('head_policy', ctx, D, 64, 4);
    const expandLogit = this._head('head_expand', ctx, D, 64, 1);
    return { macro, war, doctrine, policy, expand: sigmoid(expandLogit[0]) };
  }
}

