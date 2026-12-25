// ═══════════════════════════════════════════════════════════
// test_tactical_parity.mjs — 战术网 v2 JS 推理 ↔ manifest 测试向量奇偶校验
// （复刻 nn_tactical.js _forward：3×Linear+SiLU + 输出 softmax）
// ═══════════════════════════════════════════════════════════
import { readFileSync } from 'node:fs';
globalThis.document = { readyState: 'complete', getElementById: () => ({ innerHTML: '', style: {}, textContent: '' }), createElement: () => ({ getContext: () => null, style: {} }), addEventListener: () => { }, querySelectorAll: () => [], body: { appendChild: () => { } } };
globalThis.window = { addEventListener: () => { }, devicePixelRatio: 1 };
globalThis.localStorage = { getItem: () => null, setItem: () => { }, removeItem: () => { } };

const base = '/home/z/my-project/four-realms-era/js/';
const { parseBin, linear, silu, softmaxInPlace } = await import(base + 'nn.js');

const mj = JSON.parse(readFileSync('/home/z/my-project/four-realms-era/models/fourrealms_tactical_v2.json', 'utf8'));
const bin = readFileSync('/home/z/my-project/four-realms-era/models/fourrealms_tactical_v2.bin');
const T = parseBin(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));

if (mj.dims?.obs !== 36 || mj.dims?.actions !== 8) { console.error('✗ 维度不匹配'); process.exit(1); }

// 层序：net.0 → net.2 → net.4（隐藏）→ net.6（输出）
const W = {};
for (const [name, arr] of Object.entries(T.map)) W[name] = arr;

function forward(obs) {
  let x = Float32Array.from(obs);
  for (let li = 0; li < 3; li++) {
    const w = W[`net.${li * 2}.weight`], b = W[`net.${li * 2}.bias`];
    const out = new Float32Array(w.length / x.length);
    linear(x, w, b, out, x.length, out.length);
    for (let i = 0; i < out.length; i++) out[i] = silu(out[i]);
    x = out;
  }
  const logits = new Float32Array(8);
  linear(x, W['net.6.weight'], W['net.6.bias'], logits, x.length, 8);
  softmaxInPlace(logits, 8);
  return logits;
}

let maxDiff = 0;
let i = 0;
for (const v of mj.testVectors || []) {
  const probs = forward(v.input);
  for (let k = 0; k < probs.length; k++) {
    const d = Math.abs(probs[k] - v.expect[k]);
    if (d > maxDiff) maxDiff = d;
  }
  i++;
}
console.log(`模型 ${mj.version} · ${mj.params.toLocaleString()} 参数 · ${i} 组测试向量`);
console.log(`奇偶校验 max|Δ| = ${maxDiff.toExponential(2)}`);
if (maxDiff > 2e-3) { console.error('✗ 奇偶校验失败'); process.exit(1); }
console.log('✓ 战术网 v2 JS 推理奇偶校验通过');
