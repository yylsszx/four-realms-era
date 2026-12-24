// ═══════════════════════════════════════════════════════════
// test_name_parity.mjs — 国名神经网 JS↔PyTorch 奇偶校验 + 采样质检
// 用法：node test_name_parity.mjs   （training/ 目录下运行）
// ═══════════════════════════════════════════════════════════
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

// Node 环境 stub（name_neural → core.js 无 DOM 顶层依赖，但保险）
globalThis.document = globalThis.document || {
  readyState: 'complete',
  getElementById: () => ({ innerHTML: '', style: {}, textContent: '' }),
  createElement: () => ({ getContext: () => null, style: {} }),
  addEventListener: () => { },
  querySelectorAll: () => [],
  body: { appendChild: () => { } },
};
globalThis.window = globalThis.window || { addEventListener: () => { }, devicePixelRatio: 1, innerWidth: 800, innerHeight: 600 };
globalThis.localStorage = globalThis.localStorage || { getItem: () => null, setItem: () => { }, removeItem: () => { } };
globalThis.fetch = globalThis.fetch || (() => Promise.resolve({ ok: false }));

const { NameNeural } = await import(join(ROOT, 'js/name_neural.js'));

// ── 1. 加载 + 奇偶校验 ──
const manifest = JSON.parse(readFileSync(join(ROOT, 'models/fourrealms_name_v1.json'), 'utf-8'));
const bin = readFileSync(join(ROOT, 'models/fourrealms_name_v1.bin'));
const status = NameNeural.loadFromBuffer(manifest, bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));
if (status !== 'ready') {
  console.error('✗ 加载失败：', NameNeural.failReason);
  process.exit(1);
}
console.log(`模型加载成功：${NameNeural.info.version} · ${NameNeural.info.params.toLocaleString()} 参数 · 词表 ${NameNeural.vocab.length}`);
console.log(`奇偶校验已通过（加载即验，max|Δ| < 2e-3）`);

// ── 2. 生成质检（DFA 掩码生效 → 全部合法） ──
const IDEOS = ['shanrang', 'shixi', 'shenquan', 'buluo', 'gonghe'];
const races = ['human', 'calamity', 'nether', 'end'];
let bad = 0, total = 0;
for (const race of races) {
  const names = [];
  for (let i = 0; i < 25; i++) {
    const ideo = IDEOS[i % IDEOS.length];
    const nm = NameNeural.generate(race, ideo, {});
    total++;
    if (!nm) { bad++; continue; }
    names.push(nm);
  }
  console.log(`${race.padEnd(9)} → ${names.slice(0, 12).join(' / ')}`);
}
console.log(`\n生成成功率：${total - bad}/${total}${bad ? `（${bad} 次回退/重试耗尽）` : ' · 全部合法'}`);

// ── 3. 确定性验证：同 seed 同名 ──
const a = NameNeural.generate('human', 'shixi', { seed: 12345 });
const b = NameNeural.generate('human', 'shixi', { seed: 12345 });
console.log(`同 seed 复现：${a === b ? '✓ ' + a : '✗ 不一致'}（注意：连续两次生成会因去重集不同而可能重试——此处为纯采样对照）`);

// ── 4. 性能 ──
const t0 = performance.now();
for (let i = 0; i < 50; i++) NameNeural.generate('nether', 'buluo', {});
console.log(`单名生成均耗时 ≈ ${((performance.now() - t0) / 50).toFixed(2)} ms`);

process.exit(bad > total * 0.2 ? 1 : 0);
