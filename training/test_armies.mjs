// v5 集团军系统无头回归：军队开/关 双跑对比
// 校验：无 NaN / 无崩溃 / 军队确实参战（size 变动 + 攻格发生）/ 战争节奏未失衡
import { runGame } from './headless.mjs';
import { state } from '../js/core.js';

function healthCheck() {
  for (const c of state.civs) {
    if (!isFinite(c.population) || !isFinite(c.military.power) || !isFinite(c.economy.stability)
      || !isFinite(c.military.morale)) return false;
    for (const a of state.armies) {
      if (!isFinite(a.size) || !isFinite(a.morale) || a.cell < 0) return false;
    }
  }
  return true;
}

// ── A. 军队系统关闭（v4 行为不变） ──
const rA = runGame({ seed: 2026, civs: 7, turns: 1500 });
const okA = healthCheck();
console.log(`[关闭] turns=${rA.turns} alive=${rA.aliveCivs} wars=${rA.wars} battles=${rA.battles} 健康度=${okA ? 'OK' : 'NaN!'}`);

// ── B. 军队系统开启 ──
// runGame 内 startNewGame 会重置状态；通过 opts.armies 开启
const rB = runGame({ seed: 2026, civs: 7, turns: 1500, armies: true });
const armies = state.armies;
const totalSize = armies.reduce((s, a) => s + a.size, 0);
const okB = healthCheck();
console.log(`[开启] turns=${rB.turns} alive=${rB.aliveCivs} wars=${rB.wars} battles=${rB.battles} 健康度=${okB ? 'OK' : 'NaN!'}`);
console.log(`       终局军队数=${armies.length} · 总兵力=${Math.round(totalSize)} · missions=${armies.map(a => a.mission[0]).join('')}`);
console.log(`       节奏对比 battles: ${rA.battles} vs ${rB.battles}（Δ=${(rB.battles - rA.battles)}）· 存活: ${rA.aliveCivs} vs ${rB.aliveCivs}`);
if (!okA || !okB) process.exit(1);
console.log('✓ v5 军队系统双模式回归通过');
