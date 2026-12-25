// ═══════════════════════════════════════════════════════════
// test_v7.mjs — v7 军团前置定律回归
//   1) 抽象引擎：无军团在场 → 不占格（消耗对峙）
//   2) 拓殖调度：ESCORT / DISPATCHED / FAIL 三态
//   3) colonize 任务全流程：行军 → 屯垦 → 易帜
//   4) 守军驱逐：有守军先会战，败逃后可占
// ═══════════════════════════════════════════════════════════
globalThis.document = { readyState: 'complete', getElementById: () => ({ innerHTML: '', style: {}, textContent: '' }), createElement: () => ({ getContext: () => null, style: {} }), addEventListener: () => { }, querySelectorAll: () => [], body: { appendChild: () => { } } };
globalThis.window = { addEventListener: () => { }, devicePixelRatio: 1, innerWidth: 800, innerHeight: 600 };
globalThis.localStorage = { getItem: () => null, setItem: () => { }, removeItem: () => { } };
globalThis.requestAnimationFrame = () => 0;
const base = '/home/z/my-project/four-realms-era/js/';
const { state, Bus } = await import(base + 'core.js');
const { startNewGame } = await import(base + 'setup.js');
const { AI } = await import(base + 'ai.js');
const { initArmies, ensureStanding, dispatchColonizer, defendingArmies, attackerArmyPresent, armyById, DUTIES } = await import(base + 'armies.js');
const { militaryTick } = await import(base + 'military.js');
const { declareWar, relOf } = await import(base + 'diplomacy.js');

let fails = 0;
const ok = (cond, msg) => { console.log((cond ? '  ✓ ' : '  ✗ ') + msg); if (!cond) fails++; };

// 小世界开局
startNewGame({ seed: 77, width: 900, height: 700, initialCivs: 4, richness: 1.4, eventFrequency: 1, terrain: 0.4, raceMods: null });
AI.backend = 'qtable';
initArmies();
state.armySystem.enabled = true; ensureStanding();

const civA = state.civs.find(c => !c.isDeleted), civB = state.civs.filter(c => !c.isDeleted && c !== civA)[0];

// ── 1) 抽象引擎：无军团在场不占格 ──
console.log('[1] 军团在场定律');
{
  const before = civB.territory.length;
  // 清空所有军队 → 抽象引擎对峙模式
  state.armies.length = 0;
  declareWar(civA, civB, 'conquer');
  const rel = relOf(civA.id, civB.id);
  rel.war = true; rel.warSince = state.gameTime;
  // 跑 60 回合军事结算
  for (let k = 0; k < 60; k++) { state.gameTime++; militaryTick(); }
  const after = civB.territory.length;
  ok(after >= before, `无军团 60 回合：${civB.name} 领土 ${before}→${after}（未失地）`);
  // 恢复和平
  rel.war = false;
}

// ── 2) 拓殖调度三态 ──
console.log('[2] 拓殖远征调度');
{
  // 找一个无主可拓格（邻 civA 领土）
  const g = state.grid;
  let target = -1;
  for (const i of civA.territory) {
    const cx = i % g.cols, cy = (i - cx) / g.cols;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      const ni = ny * g.cols + nx;
      if (g.owner[ni] === 0 && g.terrain[ni] !== 4) { target = ni; break; }
    }
    if (target >= 0) break;
  }
  ok(target >= 0, `找到无主目标格 #${target}`);
  if (target >= 0) {
    // 2a: 无军团 → FAIL
    state.armies.length = 0;
    ok(dispatchColonizer(civA, target) === 'FAIL', '无军团时返回 FAIL');
    // 2b: 军团远距 → DISPATCHED（手动放距目标 ≥5 的无主格，避免小世界贴脸）
    ensureStanding();
    const far = state.armies.find(a => a.civ === civA.id);
    ok(!!far, `常备军建立（${far?.name}）`);
    if (far) {
      const g = state.grid;
      const tx = target % g.cols, ty = (target - tx) / g.cols;
      // 找一个距 target ≥5 且非水的格子放军团（优先本国/无主，保证 BFS 可达）
      let spot = -1;
      for (let tries = 0; tries < 4000 && spot < 0; tries++) {
        const i = Math.floor(Math.random() * g.n);
        if (g.terrain[i] === 4) continue;
        const ix = i % g.cols, iy = (i - ix) / g.cols;
        if (Math.abs(ix - tx) + Math.abs(iy - ty) < 5) continue;
        if (g.owner[i] === civA.id || g.owner[i] === 0) spot = i;
      }
      if (spot >= 0) {
        far.mission = 'defend'; far.cell = spot; far.path = [];
        const r = dispatchColonizer(civA, target);
        ok(r === 'DISPATCHED', `远距军团调度 → DISPATCHED（实际 ${r}）`);
        ok(far.mission === 'colonize' && far.target === target, '军团转 colonize 且 target 正确');
      } else {
        console.log('  - 未能找到远距格，跳过 DISPATCHED 断言');
      }
      // 2c: 军团贴脸 → ESCORT
      far.mission = 'defend';
      far.cell = target;   // 贴脸
      ok(dispatchColonizer(civA, target) === 'ESCORT', '贴脸军团 → ESCORT');
    }
  }
}

// ── 3) colonize 全流程：行军 → 屯垦 → 易帜 ──
console.log('[3] 拓殖全流程');
{
  const g = state.grid;
  // 重新找目标
  let target = -1;
  for (const i of civA.territory) {
    const cx = i % g.cols, cy = (i - cx) / g.cols;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      const ni = ny * g.cols + nx;
      if (g.owner[ni] === 0 && g.terrain[ni] !== 4) { target = ni; break; }
    }
    if (target >= 0) break;
  }
  if (target < 0) { console.log('  - 世界无空地，跳过'); }
  else {
    const army = state.armies.find(a => a.civ === civA.id) || ensureStanding();
    army.mission = 'colonize'; army.target = target; army._settle = 0; army.manualUntil = 0;
    // 贴近目标（距离1）加速测试
    const tx = target % g.cols, ty = (target - tx) / g.cols;
    const nearCell = (() => {   // 找 target 邻近的本国格放军团
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = tx + dx, ny = ty + dy;
        if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
        const ni = ny * g.cols + nx;
        if (g.terrain[ni] !== 4) return ni;
      }
      return army.cell;
    })();
    army.cell = nearCell;
    const ownerBefore = g.owner[target];
    const settleNeed = state.armySystem.colonizeTurns ?? 10;
    // 屯垦 settleNeed+2 回合（调 armiesTick 太重——直接手动推进 colonize 逻辑等价模拟：
    // 这里调用 armiesTick 的私有逻辑不可行，改跑完整 armiesTick 若干回合）
    const { armiesTick } = await import(base + 'armies.js');
    for (let k = 0; k < settleNeed + 3; k++) { state.gameTime++; armiesTick(); }
    ok(g.owner[target] === civA.id, `屯垦 ${settleNeed}+ 回合后拓土成功（${ownerBefore}→${g.owner[target]}）`);
    ok(army.mission !== 'colonize', `拓荒完成后任务转常备（现 ${DUTIES[army.mission]?.label || army.mission}）`);
  }
}

// ── 4) 守军驱逐 ──
console.log('[4] 守军驱逐定律');
{
  const g = state.grid;
  // 在 civA 领土中央放一支守军，验证 defendingArmies 与 attackerArmyPresent
  const cell = civA.capital.idx;
  state.armies.length = 0;
  const defender = { id: 1, civ: civA.id, name: '测甲军', cell, size: 120, sizePeak: 120, morale: 0.9, exp: 10, mission: 'defend', enemy: -1, target: -1, path: [], cooldown: 0, bornAt: state.gameTime, standing: true, manualUntil: 0, _lastCombatT: -999, _lastDrillT: -999, px: 0, py: 0, _battleT: 0, _battleFlash: 0 };
  state.armies.push(defender);
  state.armySystem.nextId = 2;
  const defs = defendingArmies(civA.id, cell);
  ok(defs.length === 1 && defs[0] === defender, 'defendingArmies 找到守军');
  ok(attackerArmyPresent(civA.id, cell) === true, 'attackerArmyPresent 在场判定');
  const far = civB.capital.idx;
  ok(attackerArmyPresent(civA.id, far) === false, 'attackerArmyPresent 远离判定 false');
}

console.log(fails ? `\n✗ ${fails} 项失败` : '\n✓ v7 军团前置定律全部通过');
process.exit(fails ? 1 : 0);
