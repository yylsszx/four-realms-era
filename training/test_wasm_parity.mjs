// ═══════════════════════════════════════════════════════════
// test_wasm_parity.mjs — WASM↔JS BFS 引擎奇偶校验 + 性能对比
//   同一世界、同一 passable 语义 → dist/prev 必须逐格一致
// ═══════════════════════════════════════════════════════════
import { readFileSync } from 'node:fs';
globalThis.document = { readyState: 'complete', getElementById: () => ({ innerHTML: '', style: {}, textContent: '' }), createElement: () => ({ getContext: () => null, style: {} }), addEventListener: () => { }, querySelectorAll: () => [], body: { appendChild: () => { } } };
globalThis.window = { addEventListener: () => { }, devicePixelRatio: 1, innerWidth: 800, innerHeight: 600 };
globalThis.localStorage = { getItem: () => null, setItem: () => { }, removeItem: () => { } };
globalThis.requestAnimationFrame = () => 0;
const base = '/home/z/my-project/four-realms-era/js/';
const { state } = await import(base + 'core.js');
const { startNewGame } = await import(base + 'setup.js');
const { AI } = await import(base + 'ai.js');
const { initArmies, ensureStanding } = await import(base + 'armies.js');
const { declareWar } = await import(base + 'diplomacy.js');
const { Wasm } = await import(base + 'wasm.js');

// ── 加载 WASM ──
const bin = readFileSync('/home/z/my-project/four-realms-era/wasm/wasm_core.wasm');
const st = await Wasm.load(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength));
if (st !== 'ready') { console.error('✗ WASM 加载失败'); process.exit(1); }
console.log(`✓ WASM v${Wasm.version} 加载（${bin.byteLength}B）`);

// ── 开局 + 宣战制造复杂 passable 态 ──
startNewGame({ seed: 31, width: 1400, height: 900, initialCivs: 6, richness: 1.3, eventFrequency: 1, terrain: 0.55, raceMods: null });
AI.backend = 'qtable';
initArmies();
state.armySystem.enabled = true; ensureStanding();
const civs = state.civs.filter(c => !c.isDeleted);
declareWar(civs[0], civs[1], 'conquer');
declareWar(civs[2], civs[3], 'conquer');
for (const [, r] of state.relations) if (r.war) r.warSince = state.gameTime;

// JS 参照实现（与 armies.js 旧 bfs 相同语义）
function jsBfs(start, civId, maxSteps) {
  const g = state.grid;
  const dist = new Int32Array(g.n).fill(-1);
  const prev = new Int32Array(g.n).fill(-1);
  const queue = [start];
  dist[start] = 0;
  let head = 0;
  const nb = new Array(4);
  while (head < queue.length) {
    const cur = queue[head++];
    const cd = dist[cur];
    if (cd >= maxSteps) continue;
    const cx = cur % g.cols, cy = (cur - cx) / g.cols;
    const push = (ni) => {
      if (dist[ni] !== -1) return;
      const o = g.owner[ni];
      if (g.terrain[ni] === 4) return;
      if (o !== 0 && o !== civId) {
        const r = state.relations.get(Math.min(civId, o) + ':' + Math.max(civId, o)) || state.relations.get(Math.min(o, civId) + ':' + Math.max(o, civId));
        if (!r || !r.war) return;
      }
      dist[ni] = cd + 1; prev[ni] = cur; queue.push(ni);
    };
    if (cx > 0) push(cur - 1);
    if (cx < g.cols - 1) push(cur + 1);
    if (cy > 0) push(cur - g.cols);
    if (cy < g.rows - 1) push(cur + g.cols);
  }
  return { dist, prev };
}

let fails = 0;
let totalChecked = 0;
// ── 奇偶校验：每文明 × 双 mode ──
for (const civ of civs) {
  for (const maxSteps of [90, 180]) {
    const js = jsBfs(civ.capital.idx, civ.id, maxSteps);
    const wa = Wasm.bfs(civ.capital.idx, civ.id, maxSteps, 0);
    if (!wa) { console.error(`✗ ${civ.name} WASM bfs 失败`); fails++; continue; }
    let diff = 0;
    for (let i = 0; i < state.grid.n; i++) {
      if (js.dist[i] !== wa.dist[i]) { if (diff < 3) console.error(`  dist diff @${i}: js=${js.dist[i]} wasm=${wa.dist[i]}`); diff++; }
      if (js.dist[i] >= 0 && js.prev[i] !== wa.prev[i]) { if (diff < 6) console.error(`  prev diff @${i}: js=${js.prev[i]} wasm=${wa.prev[i]}`); diff++; }
    }
    totalChecked += state.grid.n;
    if (diff) { console.error(`✗ ${civ.name} steps=${maxSteps} 有 ${diff} 处不一致`); fails++; }
    else console.log(`  ✓ ${civ.name.padEnd(6)} steps=${maxSteps} 全 ${state.grid.n} 格 dist/prev 一致`);
  }
}
// mode 1（仅本国）抽查
{
  const civ = civs[0];
  const js = (() => {
    const g = state.grid, dist = new Int32Array(g.n).fill(-1), prev = new Int32Array(g.n).fill(-1), queue = [civ.capital.idx];
    dist[civ.capital.idx] = 0; let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]; const cd = dist[cur];
      if (cd >= 120) continue;
      const cx = cur % g.cols, cy = (cur - cx) / g.cols;
      const push = (ni) => { if (dist[ni] === -1 && g.terrain[ni] !== 4 && g.owner[ni] === civ.id) { dist[ni] = cd + 1; prev[ni] = cur; queue.push(ni); } };
      if (cx > 0) push(cur - 1);
      if (cx < g.cols - 1) push(cur + 1);
      if (cy > 0) push(cur - g.cols);
      if (cy < g.rows - 1) push(cur + g.cols);
    }
    return { dist, prev };
  })();
  const wa = Wasm.bfs(civ.capital.idx, civ.id, 120, 1);
  let diff = 0;
  for (let i = 0; i < state.grid.n; i++) if (js.dist[i] !== wa.dist[i]) diff++;
  console.log(diff ? `✗ mode1 有 ${diff} 处不一致` : '  ✓ mode1（仅本国）一致');
  if (diff) fails++;
}

// ── 性能对比 ──
const ROUNDS = 2000;
let t0 = performance.now();
for (let k = 0; k < ROUNDS; k++) jsBfs(civs[0].capital.idx, civs[0].id, 90);
const jsMs = (performance.now() - t0) / ROUNDS * 1000;
t0 = performance.now();
for (let k = 0; k < ROUNDS; k++) Wasm.bfs(civs[0].capital.idx, civs[0].id, 90, 0);
const waMs = (performance.now() - t0) / ROUNDS * 1000;
console.log(`\n性能：JS ${jsMs.toFixed(1)}µs vs WASM ${waMs.toFixed(1)}µs /次（含快照同步） → ${(jsMs / waMs).toFixed(1)}×`);

console.log(fails ? `\n✗ ${fails} 项失败` : `\n✓ WASM↔JS 奇偶校验全部通过（${totalChecked} 格点）`);
process.exit(fails ? 1 : 0);
