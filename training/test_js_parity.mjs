// test_js_parity.mjs — js/nn.js 前向 vs PyTorch 期望输出（奇偶校验）
// 用法：node training/test_js_parity.mjs
// 断言：4 组测试向量（0/1/3/7 有效邻邦 × 不同宏观条件）max|Δ| < 2e-3
import { readFileSync } from 'node:fs';
import { Net } from '../js/nn.js';

const MODEL = process.argv[2] || 'fourrealms_policy_v4';
const MJ_PATH = new URL(`../models/${MODEL}.json`, import.meta.url);
const BIN_PATH = new URL(`../models/${MODEL}.bin`, import.meta.url);

const mj = JSON.parse(readFileSync(MJ_PATH, 'utf8'));
const binBuf = readFileSync(BIN_PATH);   // Node Buffer
const net = new Net(binBuf.buffer.slice(binBuf.byteOffset, binBuf.byteOffset + binBuf.byteLength), mj.arch);   // v4：架构随 manifest

let worst = 0;
for (const [i, v] of mj.testVectors.entries()) {
  const out = net.forward(
    Float32Array.from(v.input.self),
    Float32Array.from(v.input.others),
    Float32Array.from(v.input.mask),
    Float32Array.from(v.input.global),
    v.input.macroAct,
  );
  let d = 0;
  const cmp = (a, b) => { for (let j = 0; j < a.length; j++) d = Math.max(d, Math.abs(a[j] - b[j])); };
  cmp(out.macro, v.expect.macro);
  cmp(out.war, v.expect.war);
  if (v.expect.doctrine && out.doctrine) cmp(out.doctrine, v.expect.doctrine);
  cmp(out.policy, v.expect.policy);
  d = Math.max(d, Math.abs(out.expand - v.expect.expand));
  worst = Math.max(worst, d);
  console.log(`向量 ${i + 1}（mask=${v.input.mask.join('')}，macroAct=${v.input.macroAct}）: max|Δ| = ${d.toExponential(2)}`);
}

console.log(`\nJS ↔ PyTorch 奇偶校验: max|Δ| = ${worst.toExponential(2)}`);
if (worst < 2e-3) {
  console.log('✓ 通过（< 2e-3）');
} else {
  console.error('✗ 未通过 —— js/nn.js 与 training/model.py 前向不一致！');
  process.exit(1);
}

// 性能：单次前向耗时
const v0 = mj.testVectors[0].input;
const s = Float32Array.from(v0.self), o = Float32Array.from(v0.others),
  m = Float32Array.from(v0.mask), g = Float32Array.from(v0.global);
net.forward(s, o, m, g, 0);   // 预热
const N = 500;
const t0 = performance.now();
for (let i = 0; i < N; i++) net.forward(s, o, m, g, i % 5);
const dt = (performance.now() - t0) / N;
console.log(`单次前向耗时 ≈ ${dt.toFixed(3)} ms（两段式决策 = 2 次前向 ≈ ${(dt * 2).toFixed(2)} ms/决策）`);
// v2 模型 341K 参数：沙盒限速 CPU ~3.5ms，桌面浏览器 ~1ms。
// 门槛 8ms = 桌面 8 倍裕量（奇偶校验通过 + 决策 7ms 仍远低于帧预算）。
if (dt > 8) { console.error('✗ 前向过慢'); process.exit(1); }
