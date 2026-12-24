// v5 存档往返测试：军队序列化/反序列化 + 旧档（无 armies 字段）兼容
import { state, rng } from '../js/core.js';
const { runGame } = await import('./headless.mjs');
const { serialize, deserialize } = await import('../js/saveload.js');

rng.s = 42;
const r = runGame({ seed: 42, civs: 6, turns: 200, armies: true });
const { declareWar } = await import('../js/diplomacy.js');
// 用 everyTurn 回调在 tick 30 时强制宣战，确保军队成型
rng.s = 43;
const r2 = runGame({
  seed: 43, civs: 7, turns: 600, armies: true, everyTurn: (st, tick) => {
    if (tick === 30) {
      const alive2 = st.civs.filter(c => !c.isDeleted).sort((a, b) => b.territory.length - a.territory.length);
      if (alive2.length >= 2) declareWar(alive2[0].id, alive2[1].id, '天命之争');
    }
    return true;
  },
});
const armiesBefore = state.armies.map(a => ({ id: a.id, size: Math.round(a.size), cell: a.cell, morale: +a.morale.toFixed(2) }));
console.log(`跑 600 回合：wars=${r2.wars} battles=${r2.battles} 军队=${armiesBefore.length}`);

// 序列化 → 反序列化
const data = JSON.parse(JSON.stringify(serialize()));
console.log(`存档版本=${data.version} 军队字段=${data.armies ? data.armies.list.length + ' 支' : '无'}`);
deserialize(data);
const after = state.armies.map(a => ({ id: a.id, size: Math.round(a.size), cell: a.cell, morale: +a.morale.toFixed(2) }));
let ok = after.length === armiesBefore.length;
for (let i = 0; i < Math.min(after.length, armiesBefore.length); i++) {
  const a = armiesBefore[i], b = after[i];
  if (a.id !== b.id || a.size !== b.size || a.cell !== b.cell || a.morale !== b.morale) ok = false;
}
console.log(`读档后军队=${after.length} · 数值一致=${ok ? '✓' : '✗'}`);
console.log(`armySystem.enabled 恢复=${state.armySystem.enabled ? '✓ 开' : '✗ 关'}`);

// 旧档兼容：v4 存档（无 armies 字段）
const v4 = { ...data, version: 4 };
delete v4.armies;
deserialize(v4);
console.log(`v4 旧档（无 armies）读档：军队=${state.armies.length}（应为 0）· enabled=${state.armySystem.enabled}（应为 false）`);
const okAll = ok && state.armies.length === 0 && !state.armySystem.enabled;
console.log(okAll ? '✓ 存档往返测试通过' : '✗ 失败');
process.exit(okAll ? 0 : 1);
