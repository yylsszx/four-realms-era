// ═══════════════════════════════════════════════════════════
// nn_name.js — 国名神经网运行时（零依赖，PyTorch GRU 逐算子等价）
//
// 模型：两层 GRU（hidden 96）+ 字符头（与 training/name_model.py 对齐）
//   步输入 L1: x = [onehot(字符 V) | cond(25)]      → in₁ = V+25
//   步输入 L2: x = [h1 | cond(25)]                  → in₂ = H+25
//   输出: h2 → Linear(H→V) → 下一字符 logits
// GRU 单元（PyTorch GRUCell，r,z,n 行序，bias_ih / bias_hh 分离）：
//   gi = W_ih·x + b_ih；gh = W_hh·h + b_hh
//   r = σ(gi[r]+gh[r])；z = σ(gi[z]+gh[z])
//   n = tanh(gi[n] + r·gh[n])；h' = (1-z)·n + z·h
// 权重格式与策略网一致：models/*.bin（FRN1，training/export_name.py 产出）。
// ═══════════════════════════════════════════════════════════
import { parseBin } from './nn.js';

export const NAME_ARCH = {
  hidden: 96,
  condDim: 25,          // race(4) + ideo(5) + seed(16)
  BOS: 0, EOS: 1,
};

function sigmoid(x) { return 1 / (1 + Math.exp(-x)); }

// y = W·x + b；W [out, in] 行主序平铺
function linear(x, W, b, out, inDim, outDim) {
  for (let o = 0; o < outDim; o++) {
    let s = b[o];
    const row = o * inDim;
    for (let i = 0; i < inDim; i++) s += W[row + i] * x[i];
    out[o] = s;
  }
}

// GRUCell：gi/gh 已算好后合流门控（避免 n 门重算）
function gruGates(gi, gh, hPrev, hOut, H) {
  for (let o = 0; o < H; o++) {
    const r = sigmoid(gi[o] + gh[o]);
    const z = sigmoid(gi[H + o] + gh[H + o]);
    const n = Math.tanh(gi[2 * H + o] + r * gh[2 * H + o]);
    hOut[o] = (1 - z) * n + z * hPrev[o];
  }
}

export class NameNet {
  constructor(buf) {
    this.T = (buf && buf.map) ? buf : parseBin(buf);
    for (const n of NameNet.REQUIRED) if (!this.T.map[n]) throw new Error(`nn_name.js: 缺少权重张量 ${n}（模型与运行时版本不匹配）`);
    this.H = NAME_ARCH.hidden;
    const H = this.H;
    this.W = {};
    for (const n of NameNet.REQUIRED) this.W[n] = this.T.map[n];
    // 预分配工作区（零 GC 热路径）
    this.gi1 = new Float32Array(3 * H); this.gh1 = new Float32Array(3 * H);
    this.gi2 = new Float32Array(3 * H); this.gh2 = new Float32Array(3 * H);
    this.x1 = null;        // 惰性：依赖 V
    this.x2 = new Float32Array(H + NAME_ARCH.condDim);
    this.logits = null;
    this.h1 = new Float32Array(H); this.h2 = new Float32Array(H);
  }

  /**
   * 单步前向（batch=1）。同一实例可连续调用（隐态内部滚动）。
   * @param charIdx int   当前输入字符索引
   * @param cond    Float32Array(25)
   * @param V       int  词表大小
   * @param h1in/h2in 可传上次输出的 h（省略 = 复用内部隐态；reset() 归零）
   * @returns {logits: Float32Array(V), h1: Float32Array(H), h2: Float32Array(H)}
   */
  step(charIdx, cond, V, h1in = null, h2in = null) {
    const H = this.H, condDim = NAME_ARCH.condDim;
    if (!this.x1 || this.x1.length !== V + condDim) {
      this.x1 = new Float32Array(V + condDim);
      this.logits = new Float32Array(V);
    }
    if (h1in) this.h1.set(h1in); else if (this._dirty) { this.h1.fill(0); this.h2.fill(0); }
    if (h2in) this.h2.set(h2in);
    this._dirty = true;

    // 第一层输入：[onehot | cond]
    this.x1.fill(0);
    this.x1[charIdx] = 1;
    this.x1.set(cond, V);

    const in1 = V + condDim, in2 = H + condDim;
    // 层1：旧 h1 → 新 h1
    linear(this.x1, this.W['gru1.weight_ih'], this.W['gru1.bias_ih'], this.gi1, in1, 3 * H);
    linear(this.h1, this.W['gru1.weight_hh'], this.W['gru1.bias_hh'], this.gh1, H, 3 * H);
    const newH1 = new Float32Array(H), newH2 = new Float32Array(H);
    gruGates(this.gi1, this.gh1, this.h1, newH1, H);

    // 层2 输入：[新 h1 | cond]（标准堆叠：上层看的是本步更新后的下层输出）
    this.x2.set(newH1, 0);
    this.x2.set(cond, H);
    linear(this.x2, this.W['gru2.weight_ih'], this.W['gru2.bias_ih'], this.gi2, in2, 3 * H);
    linear(this.h2, this.W['gru2.weight_hh'], this.W['gru2.bias_hh'], this.gh2, H, 3 * H);
    gruGates(this.gi2, this.gh2, this.h2, newH2, H);
    this.h1 = newH1; this.h2 = newH2;

    // 字符头
    const out = this.logits;
    linear(this.h2, this.W['head.weight'], this.W['head.bias'], out, H, V);
    return { logits: out, h1: newH1, h2: newH2 };
  }

  reset() { this.h1.fill(0); this.h2.fill(0); this._dirty = false; }
}

NameNet.REQUIRED = [
  'gru1.weight_ih', 'gru1.weight_hh', 'gru1.bias_ih', 'gru1.bias_hh',
  'gru2.weight_ih', 'gru2.weight_hh', 'gru2.bias_ih', 'gru2.bias_hh',
  'head.weight', 'head.bias',
];
