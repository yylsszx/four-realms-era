// v5 军队系统确定性 A/B 回归（固定全局 rng 种子，双跑同世界流）
import { state, rng } from '../js/core.js';

// 重写 runGame 调用以先钉死全局 rng（headless.mjs 的 startNewGame 用全局 rng）
const { runGame } = await import('./headless.mjs');

function run(seed, armiesOn, turns = 1500) {
  rng.s = seed;                       // 全局事件流钉种子（世界生成为独立 Rng(seed)）
  return runGame({ seed, civs: 7, turns, armies: armiesOn });
}

function snapshot() {
  const armies = state.armies;
  return {
    armies: armies.length,
    size: Math.round(armies.reduce((s, a) => s + a.size, 0)),
    warsNow: [...state.relations.values()].filter(r => r.war).length,
    top: state.civs.filter(c => !c.isDeleted).length,
  };
}

let fail = 0;
for (const seed of [2026, 777]) {
  const rA = run(seed, false);
  const sA = snapshot();
  const rB = run(seed, true);
  const sB = snapshot();
  console.log(`seed=${seed}`);
  console.log(`  [关] wars=${rA.wars} battles=${rA.battles} alive=${rA.aliveCivs}`);
  console.log(`  [开] wars=${rB.wars} battles=${rB.battles} alive=${rB.aliveCivs} 军队=${sB.armies} 总兵力=${sB.size} 现役战争=${sB.warsNow}`);
  // 军队模式下战争必须真的有军队参与过（终局可能停战——检查 battles 显著性即可）
  if (rB.battles === 0 && rB.wars > 0) { console.log('  ✗ 有战争却零战斗'); fail++; }
  for (const c of state.civs) {
    if (!isFinite(c.population) || !isFinite(c.military.power)) { console.log('  ✗ NaN'); fail++; }
  }
  for (const a of state.armies) {
    if (!isFinite(a.size) || !isFinite(a.morale)) { console.log('  ✗ 军队 NaN'); fail++; }
  }
}
console.log(fail ? `✗ ${fail} 项失败` : '✓ 确定性 A/B 回归通过');
process.exit(fail ? 1 : 0);
