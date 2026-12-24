// ═══════════════════════════════════════════════════════════
// gen_name_corpus.mjs — 神经国名引擎训练语料生成
//
// 产出 training/corpus_names.jsonl：{"name","race","ideology"} × ~36k
// 语料分布 = 旧版国名法（词池+政体后缀）+ 扩展字池 + 前缀，
// 与 js/name_data.js 单一事实源绑定（直接 import，禁止漂移）。
// ═══════════════════════════════════════════════════════════
import { writeFileSync } from 'fs';
import { NAME_POOLS, NAME_EXT, NAME_PREFIXES, IDEO_SUFFIX } from '../js/name_data.js';

// 独立 RNG（mulberry32，与 core.js 同族）——固定种子保证语料可复现
function mulberry32(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261224);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];

const RACES = ['human', 'calamity', 'nether', 'end'];
const IDEOS = Object.keys(IDEO_SUFFIX);
const PER_RACE = 9000;
const PREFIX_P = 0.12;    // 前缀概率（大/圣/玄/天…）
const TWO_CHAR_P = 0.45;  // 双本字概率

const rows = [];
const seen = new Set();

for (const race of RACES) {
  const pool = NAME_POOLS[race];
  const ext = NAME_EXT[race] || [];
  const all = pool.concat(ext);
  let made = 0, guard = 0;
  while (made < PER_RACE && guard < PER_RACE * 30) {
    guard++;
    const prefix = rand() < PREFIX_P ? pick(NAME_PREFIXES) : '';
    const base = rand() < TWO_CHAR_P ? pick(all) + pick(all) : pick(all);
    const ideology = pick(IDEOS);
    const suffix = pick(IDEO_SUFFIX[ideology]);
    const name = prefix + base + suffix;
    if (name.length > 6 || seen.has(name)) continue;
    // 前缀字不得再出现在本字位（避免「大大王朝」式冗余）
    if (prefix && (base[0] === prefix || base[1] === prefix)) continue;
    seen.add(name);
    rows.push({ name, race, ideology });
    made++;
  }
  console.log(`${race}: ${made} 条（去重后）`);
}

// 全体字符必须出现在语料里 ≥ 若干次（词表完整性天然满足——见汇总）
import { fileURLToPath } from 'url';
const OUT = fileURLToPath(new URL('./corpus_names.jsonl', import.meta.url));
writeFileSync(OUT, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
const chars = new Set();
for (const r of rows) for (const ch of r.name) chars.add(ch);
console.log(`合计 ${rows.length} 条 · 唯一字符 ${chars.size} · 最长 ${Math.max(...rows.map(r => r.name.length))} 字`);
