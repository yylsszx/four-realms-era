// ═══════════════════════════════════════════════════════════
// playtest.mjs — 长程全面游玩测试（无头 · 性能与机制健康度采样）
//   node training/playtest.mjs [turns] [games] [armies=1]
// ═══════════════════════════════════════════════════════════
import { runGame } from './headless.mjs';
import { state } from '../js/core.js';

const TURNS = Number(process.argv[2] || 6000);
const GAMES = Number(process.argv[3] || 3);
const USE_ARMIES = (process.argv[4] ?? '1') !== '0';

function mb(bytes) { return (bytes / 1048576).toFixed(1); }

// 每回合回调：分段计时 + 中途指标采样
function makeSampler(gameNo, result) {
  let segStart = performance.now();
  let lastTurnStart = performance.now();
  let maxTurnMs = 0, slowTurns = 0, turnMsSum = 0, turnMsN = 0;
  return (st, tick) => {
    const now = performance.now();
    const dt = now - lastTurnStart;
    lastTurnStart = now;
    if (dt > maxTurnMs) maxTurnMs = dt;
    if (dt > 20) slowTurns++;
    turnMsSum += dt; turnMsN++;
    // 每 1000 回合打点
    if ((tick + 1) % 1000 === 0) {
      const seg = now - segStart;
      segStart = now;
      const alive = st.civs.filter(c => !c.isDeleted);
      const armies = st.armies ? st.armies.filter(a => !a.disbanded).length : 0;
      const troops = st.armies ? st.armies.filter(a => !a.disbanded).reduce((s, a) => s + a.size, 0) : 0;
      const heap = process.memoryUsage();
      console.log(`[局${gameNo}] t=${tick + 1} 段耗时=${(seg / 1000).toFixed(1)}s 均回合=${(turnMsSum / turnMsN).toFixed(2)}ms 最慢=${maxTurnMs.toFixed(0)}ms 慢回合(>20ms)=${slowTurns} 存活=${alive.length} 军=${armies}(${troops}兵) 压力=${st.globalPressure.toFixed(0)} 堆=${mb(heap.heapUsed)}MB`);
      result.segments.push({ turn: tick + 1, alive: alive.length, armies, troops, pressure: st.globalPressure, heapMb: +mb(heap.heapUsed) });
      turnMsSum = 0; turnMsN = 0; maxTurnMs = 0; slowTurns = 0;
    }
  };
}

const t0 = performance.now();
const games = [];
for (let g = 1; g <= GAMES; g++) {
  const seed = 100000 + g * 7;
  const result = { seed, segments: [], end: null };
  console.log(`\n═══ 局 ${g}/${GAMES} · seed=${seed} · armies=${USE_ARMIES} · ${TURNS}回合 ═══`);
  const g0 = performance.now();
  const r = runGame({
    seed, width: 1200, height: 800, civs: 5,
    turns: TURNS, armies: USE_ARMIES,
    everyTurn: makeSampler(g, result),
  });
  result.end = r;
  const dur = ((performance.now() - g0) / 1000).toFixed(1);
  const civs = state.civs.filter(c => !c.isDeleted);
  const top = civs.map(c => ({ n: c.name, cells: c.cells || c.territory.length, pop: (c.population / 1000).toFixed(0) + 'k', mil: (c.military.power / 1000).toFixed(0) + 'k' }));
  console.log(`[局${g}] 终局(${dur}s): 回合=${r.turns} 结局=${r.victory || '未触发'} 存活=${r.aliveCivs} 生=${r.born} 灭=${r.dead} 战=${r.wars} 约=${r.treaties} 斗=${r.battles} 压力=${(r.pressure || 0).toFixed(0)}`);
  console.log(`[局${g}] 存活文明: ${JSON.stringify(top)}`);
  games.push(result);
}

const totalDur = ((performance.now() - t0) / 1000).toFixed(1);
console.log(`\n═══ 总耗时 ${totalDur}s · 均局 ${(totalDur / GAMES).toFixed(1)}s ═══`);

// 汇总诊断
const allSegs = games.flatMap(g => g.segments);
const heapMax = Math.max(...allSegs.map(s => s.heapMb));
const heapFirst = allSegs[0]?.heapMb, heapLast = allSegs[allSegs.length - 1]?.heapMb;
const endAlive = games.map(g => g.end.aliveCivs);
const endVictory = games.map(g => g.end.victory);
console.log(`\n═══ 健康诊断 ═══`);
console.log(`堆内存: 首=${heapFirst}MB 峰=${heapMax}MB 末=${heapLast}MB → ${heapLast > heapFirst * 1.5 ? '⚠ 增长较快（疑似泄漏）' : '✓ 稳定'}`);
console.log(`终局存活: ${endAlive.join(', ')} · 结局: ${endVictory.map(v => v || '未触发').join(', ')}`);
const zero = games.filter(g => g.end.aliveCivs === 0).length;
if (zero > 0) console.log(`⚠ 有 ${zero} 局文明全灭——检查灭绝速度是否过快`);
