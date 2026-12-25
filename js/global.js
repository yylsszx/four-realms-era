// ═══════════════════════════════════════════════════════════
// global.js — 全球压力 / 技术浪潮 / 经济周期 / 全球议题
//          / 模因演化 / 因果律与悖论裂隙 / 随机事件 / 胜利判定
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, rng, addEvent, chronicle, Bus, Rng } from './core.js';
import { cellX, cellY, worldStats, Bus_setDirty } from './world.js';
import { computeCarryingCapacity, civStrength, spawnFigure, createCiv } from './civs.js';
import { makePeace } from './diplomacy.js';
import { isGlobalWonderActive } from './wonders.js';
import { spawnEffect } from './render.js';

const GP = CONFIG.globalPressure;

// ─────────────────────────── 全球压力（熵） ───────────────────────────
export function pressureTick() {
  let ceSum = 0;
  for (const civ of state.civs) ceSum += civ.ceAvg;
  // 增长：随文明活动量（人口+工业，饱和曲线）；基线：轻微回落
  state.globalPressure = U.clamp(state.globalPressure + ceSum * 0.25 - 0.3, 0, GP.maxPressure);

  const p = state.globalPressure;
  if (p > 4500) state.pressureEverHigh = true;
  const old = state.pressurePhase;
  state.pressurePhase = p >= 8600 ? 'critical' : p >= 6500 ? 'crisis' : p >= 4200 ? 'warning' : 'stable';
  if (old !== state.pressurePhase) {
    const labels = { stable: '全球压力回落，四界趋于安定', warning: '全球压力升高，隐忧浮现', critical: '全球压力逼近临界，灾变将至！' };
    if (labels[state.pressurePhase]) addEvent(labels[state.pressurePhase], state.pressurePhase === 'stable' ? '#52b788' : '#e0a052', 'disaster', true);
    if (state.pressurePhase === 'critical') chronicle('全球压力抵达临界点', '#ff2222', 'disaster');
  }

  // 大洪水时刻：压力满溢（附冷却，避免连环末日）
  if (!state.endings?.enabled) return;   // 无结局模式：天倾与奇点全部静默
  if (state.globalPressure >= GP.maxPressure - 1) {
    if (state.gameTime - (state.endings.lastApocalypse ?? -9999) < 500) return;
    if (singularityCheck()) return;
    apocalypse();
    state.endings.lastApocalypse = state.gameTime;
  }

  // 和谐纪元：需世界曾历劫（压力高位回落），且保持安宁 200 回
  if (state.endings?.enabled && state.globalPressure < GP.harmonyThreshold && state.pressureEverHigh) {
    state.harmony.counter++;
    if (state.harmony.counter >= GP.harmonyRequiredTurns && !state.harmony.achieved) {
      state.harmony.achieved = true;
      state.globalPressure = Math.max(0, state.globalPressure - 600);
      addEvent('四界达成大和谐，万物并育而不相害', '#d4a843', 'gold', true);
      chronicle('大和谐纪元降临', '#d4a843', 'gold');
      for (const c of state.civs) { c.economy.stability = U.clamp(c.economy.stability + 0.2, 0, 1); c.cohesion = U.clamp(c.cohesion + 0.15, 0, 1); }
      if (state.endings?.transcend) {
        transcendEnding('harmony', '大和谐纪元', '四界文明放下干戈，全球压力归于安宁。世界迎来了罕见的黄金秩序。', { pressureRelief: 0.25 });
      } else if (!state.victory) {
        showVictory('harmony', null, '大和谐纪元', '四界文明放下干戈，全球压力归于安宁。世界迎来了罕见的黄金秩序。');
      }
    }
  } else {
    state.harmony.counter = Math.max(0, state.harmony.counter - 2);
  }
}

function singularityCheck() {
  let techSum = 0;
  for (const c of state.civs) techSum += c.tech;
  if (!(techSum >= GP.singularityTechRequired && state.wave.index >= CONFIG.techWaveConfig.waveNames.length - 1)) return false;
  // 已升维过 → 不再阻断天倾（世界继续演化，apocalypse 可正常发生）
  if (state.endings?.achieved?.some(e => e.type === 'singularity')) return false;
  const title = '技术奇点';
  const desc = '十大浪潮尽数奔涌，四界文明的总智慧越过了奇点之门。存在形式开始升维……';
  if (state.endings?.transcend) {
    transcendEnding('singularity', title, desc, {
      techMul: 0.65,     // 科技重置，新一轮文明循环
      pressureRelief: 0.45,
      waveReset: true,
    });
  } else {
    showVictory('singularity', null, title, desc);
  }
  return true;
}

// ── 纪元转场（v6）：结局不再是终点，而是新纪元的开启 ──
// 玩家长程游玩的核心：世界永续演化，每次大结局都是「转场」而非「关闹」
function transcendEnding(type, title, desc, fx = {}) {
  const e = state.endings;
  e.era += 1;
  e.lastTranscend = state.gameTime;
  e.achieved.push({ type, turn: state.gameTime, era: e.era });

  // 通用转场效果
  state.globalPressure = Math.max(0, state.globalPressure * (1 - (fx.pressureRelief ?? 0.4)));
  state.pressureEverHigh = false;
  state.harmony = { counter: 0, achieved: false };

  if (fx.techMul != null) for (const c of state.civs) { if (c.isDeleted) continue; c.tech *= fx.techMul; }
  if (fx.waveReset) { state.wave.index = 0; state.wave.active = false; state.wave.timer = CONFIG.techWaveConfig.waveInterval; }
  if (fx.rebels) {
    // 新王朝：播下分裂种子
    const g = state.grid;
    for (const civ of state.civs) {
      if (civ.isDeleted) continue;
      for (const i of civ.territory) g.loyalty[i] = Math.max(0.05, g.loyalty[i] - fx.rebels);
      civ.economy.stability = Math.max(0.05, civ.economy.stability - fx.rebels * 0.6);
    }
  }
  if (fx.reborn) {
    // 洪荒再启：废土上文明重生
    for (let k = 0; k < fx.reborn; k++) { try { createCiv({}); } catch (_) {} }
  }

  const eraName = { singularity: '升维纪元', unification: '新王朝', harmony: '黄金秩序纪元', extinct: '洪荒再启' }[type] || '新纪元';
  addEvent(`【${eraName}】第 ${e.era - 1} 纪元落幕——“${title}”。四界翻开了新的一页`, '#d4a843', 'gold', true);
  chronicle(`第 ${e.era} 纪元开启（${title}）`, '#d4a843', 'gold');
  Bus.emit('eraTranscended', { type, era: e.era });
}

function apocalypse() {
  addEvent('全球压力满溢——天倾之灾降临四界！', '#ff2222', 'disaster', true);
  chronicle('天倾之灾：全球压力满溢', '#ff2222', 'disaster');
  for (const c of [...state.civs]) {
    c.population = Math.max(1, c.population * rng.range(0.3, 0.6));
    c.economy.stability = U.clamp(c.economy.stability - 0.3, 0.02, 1);
    c.military.power = Math.max(2, c.military.power * 0.6);
    c.resources.food *= 0.5; c.resources.materials *= 0.5;
    for (const i of c.territory) if (rng.chance(0.06)) state.grid.loyalty[i] = Math.max(0.05, state.grid.loyalty[i] - 0.3);
  }
  state.globalPressure = 5200;
  // 灾后瘟疫裂隙
  for (let k = 0; k < 3; k++) spawnRiftRandom();
}

// ─────────────────────────── 技术浪潮 ───────────────────────────
export function techWaveTick() {
  if (state.wave.timer > 0) { state.wave.timer--; return; }
  triggerWave();
}

export function triggerWave() {
  const TW = CONFIG.techWaveConfig;
  if (state.wave.index >= TW.waveNames.length - 1) { state.wave.timer = 1e9; return; }
  state.wave.index++;
  state.wave.active = true;
  state.wave.timer = TW.waveInterval;
  const name = TW.waveNames[state.wave.index];
  addEvent(`🌊 第${state.wave.index + 1}次技术浪潮——【${name}】席卷四界！`, '#90caf9', 'tech', true);
  chronicle(`技术浪潮【${name}】来临`, '#90caf9', 'tech');
  for (const c of state.civs) {
    c.resources.techRes += 25;
    c.tech += rng.range(2, 6);
    if (rng.chance(0.3)) spawnFigure(c.id, 'sage');
  }
  Bus.emit('wave', state.wave.index);
}

// ─────────────────────────── 经济周期 ───────────────────────────
export function cycleTick() {
  const EC = CONFIG.economicCycleConfig;
  state.cycle.timer++;
  const length = EC.cycleLength * rng.range(0.85, 1.15);
  if (state.cycle.timer < length) {
    // 泡沫累积
    if (state.cycle.phase === 'prosperity') {
      const tradeBoost = (state.tradeRoutes || []).reduce((a, t) => a + t.strength, 0);
      state.cycle.bubble += 0.002 + tradeBoost * 0.001;
      if (state.cycle.bubble > EC.bubbleThreshold) {
        state.cycle.phase = 'recession';
        state.cycle.timer = 0;
        addEvent('泡沫破裂，四界经济转入衰退', '#e0a052', 'disaster', true);
      }
    }
    return;
  }
  state.cycle.timer = 0;
  const order = ['prosperity', 'recession', 'depression', 'recovery'];
  let idx = order.indexOf(state.cycle.phase);
  if (state.cycle.phase === 'prosperity' && state.cycle.bubble > EC.bubbleThreshold * 0.7) idx = 0; // 高泡沫直接崩
  state.cycle.phase = order[Math.min(3, idx + 1)];
  state.cycle.bubble = Math.max(0, state.cycle.bubble * 0.5);
  if (state.cycle.phase === 'prosperity') {
    state.cycle.bubble = 0;
    addEvent('四界经济全面复苏，步入繁荣', '#52b788', 'gold');
  }
}

// ─────────────────────────── 全球议题 ───────────────────────────
export function issueTick() {
  if (state.issue) {
    const G = CONFIG.globalIssueConfig;
    // 贡献累积
    for (const c of state.civs) {
      const mods = c._mods || {};
      const contribution = (0.05 + c.economy.stability * 0.12 + (mods.diplomacy || 1) * 0.06) * (c.race === 'end' ? 1.3 : 1);
      state.issue.contributed += contribution;
    }
    if (state.issue.contributed >= state.issue.needed) {
      state.globalPressure = Math.max(0, state.globalPressure - G.successPressureReduction);
      addEvent(`🌍 「${state.issue.type}」议题协商成功，四界共渡难关`, '#52b788', 'disaster', true);
      chronicle(`全球议题【${state.issue.type}】协商成功`, '#52b788', 'diplo');
      state.causality.points = Math.min(CONFIG.causality.maxPoints, state.causality.points + 3);
      state.issue = null;
    } else if (state.gameTime > state.issue.expires) {
      state.globalPressure = Math.min(GP.maxPressure, state.globalPressure + G.failurePressureIncrease);
      addEvent(`「${state.issue.type}」议题协商破裂，四界各自承受苦果`, '#e05252', 'disaster', true);
      chronicle(`全球议题【${state.issue.type}】协商失败`, '#e05252', 'disaster');
      // 协商破裂 → 关系恶化
      for (const [, r] of state.relations) r.score = U.clamp(r.score - 4, -100, 100);
      state.issue = null;
    }
    return;
  }
  state.issueTimer--;
  if (state.issueTimer <= 0) {
    triggerIssue();
  }
}

export function triggerIssue() {
  const G = CONFIG.globalIssueConfig;
  const type = rng.pick(G.issueTypes);
  const strengthSum = state.civs.reduce((a, c) => a + civStrength(c), 0);
  const needed = Math.max(40, strengthSum * 0.12 * G.cooperationThreshold);
  state.issue = {
    type, started: state.gameTime, needed, contributed: 0,
    expires: state.gameTime + G.issueDuration,
  };
  state.issueTimer = G.issueInterval;
  addEvent(`🌍 全球议题【${type}】浮现，四界亟需携手应对`, '#ff9800', 'disaster', true);
  chronicle(`全球议题【${type}】浮现`, '#ff9800', 'disaster');
}

// ─────────────────────────── 模因演化 ───────────────────────────
const MEME_KINDS = {
  ark: { names: ['共生之道', '兼爱非攻', '众生平等论'], color: '#52b788', label: '共生' },
  predator: { names: ['丛林法则', '铁血秩序', '弱肉强食论'], color: '#e05252', label: '掠食' },
  transcend: { names: ['超验主义', '硅基崇拜', '飞升思潮'], color: '#5fa8d3', label: '超验' },
};

export function memeticsTick() {
  // 新模因诞生
  if (state.memes.length < CONFIG.performance.maxMemes && state.civs.length && rng.chance(0.004 * state.mods.eventFrequency)) {
    const civ = rng.pick(state.civs.filter(c => !c.isDeleted && c.culture > 0.4));
    if (civ && !state.memes.some(m => m.hosts.has(civ.id))) {
      birthMeme(civ);
    }
  }
  // 虚空之门（伟业全局效果）：思潮毒力涌动
  const gateBoost = isGlobalWonderActive('gate') ? 1.5 : 1;
  // 传播与变异
  for (let k = state.memes.length - 1; k >= 0; k--) {
    const meme = state.memes[k];
    if (state.gameTime - meme.born > 1400 && meme.hosts.size <= 1) { state.memes.splice(k, 1); continue; }
    // 变异
    if (rng.chance(CONFIG.memetics.baseMutationRate * 5 * gateBoost)) {
      meme.virulence = U.clamp(meme.virulence + rng.range(-0.08, 0.1), 0.08, 0.75);
    }
    // 感染：接壤或贸易的文明
    for (const civ of state.civs) {
      if (civ.isDeleted || meme.hosts.has(civ.id)) continue;
      const resilience = raceResilience(civ);
      let exposure = 0;
      for (const h of meme.hosts) {
        if (h === civ.id) continue;
        const r = state.relations.get(h < civ.id ? h + '_' + civ.id : civ.id + '_' + h);
        if (!r) continue;
        if (r.contact) exposure += 0.5;
        if (r.war) exposure += 0.7; // 战争传播更快
      }
      for (const tr of (state.tradeRoutes || [])) {
        if ((tr.a === civ.id && meme.hosts.has(tr.b)) || (tr.b === civ.id && meme.hosts.has(tr.a))) exposure += 0.8;
      }
      if (exposure <= 0) continue;
      const p = meme.virulence * exposure * (1.2 - resilience * 0.5) * 0.02;
      if (rng.chance(Math.min(0.4, p))) {
        meme.hosts.add(civ.id);
        addEvent(`「${meme.name}」思潮传入 ${civ.name}`, meme.color, 'gold');
        // 杂交机会
        tryHybridize(civ);
      }
    }
  }
}

function birthMeme(civ) {
  const kinds = Object.keys(MEME_KINDS);
  let kind = rng.pick(kinds);
  if (civ.race === 'calamity') kind = rng.chance(0.5) ? 'predator' : kind;
  if (civ.race === 'end') kind = rng.chance(0.4) ? 'transcend' : kind;
  const info = MEME_KINDS[kind];
  const meme = {
    id: U.id('meme'), kind, name: rng.pick(info.names), color: info.color,
    virulence: CONFIG.memetics.baseVirulence * rng.range(0.8, 1.3),
    hosts: new Set([civ.id]), born: state.gameTime, origin: civ.name,
  };
  state.memes.push(meme);
  addEvent(`💡 新思潮「${meme.name}」诞生于 ${civ.name}`, meme.color, 'gold', true);
  chronicle(`思潮「${meme.name}」诞生于${civ.name}`, meme.color, 'tech');
}

function tryHybridize(civ) {
  const hosted = state.memes.filter(m => m.hosts.has(civ.id));
  if (hosted.length < 2 || state.memes.length >= CONFIG.performance.maxMemes) return;
  if (!rng.chance(CONFIG.memetics.hybridizationThreshold * 0.06)) return;
  const [a, b] = [hosted[0], hosted[1]];
  const meme = {
    id: U.id('meme'), kind: 'hybrid', name: a.name.slice(0, 2) + b.name.slice(-2) + '论',
    color: '#b44cd4', virulence: Math.min(0.7, (a.virulence + b.virulence) * 0.5 * CONFIG.memetics.hybridizationBonus),
    hosts: new Set([civ.id]), born: state.gameTime, origin: civ.name,
  };
  state.memes.push(meme);
  addEvent(`🧬 思潮杂交：「${meme.name}」在 ${civ.name} 出现`, '#b44cd4', 'gold', true);
}

function raceResilience(civ) {
  const mods = civ._mods || {};
  return (mods.culture || 1) * (civ.culture || 0.5);
}

// ─────────────────────────── 因果律 ───────────────────────────
export function snapshotTick() {
  const C = CONFIG.causality;
  if (state.gameTime - state.causality.lastSnap >= C.timelineInterval) {
    state.causality.lastSnap = state.gameTime;
    state.causality.snapshots.push(makeSnapshot());
    if (state.causality.snapshots.length > CONFIG.performance.snapshots) state.causality.snapshots.shift();
  }
}

export function makeSnapshot() {
  const g = state.grid;
  return {
    turn: state.gameTime,
    owner: g.owner.slice(),
    loyalty: Float32Array.from(g.loyalty).map(x => Math.round(x * 100) / 100),
    civs: state.civs.map(c => snapshotCiv(c)),
    relations: [...state.relations.entries()].map(([k, r]) => ({ k, ...r })),
    pressure: state.globalPressure,
    cycle: { ...state.cycle, phase: state.cycle.phase, timer: 0 },
    wave: { ...state.wave },
    issue: state.issue ? { ...state.issue } : null,
    memes: state.memes.map(m => ({ ...m, hosts: [...m.hosts] })),
    stats: { ...state.stats },
  };
}

function snapshotCiv(c) {
  return {
    id: c.id, name: c.name, race: c.race, ideology: c.ideology, born: c.born,
    territory: [...c.territory], capitalIdx: c.capital.idx,
    population: c.population, tech: c.tech, stage: c.stage,
    resources: { ...c.resources }, stability: c.economy.stability, happiness: c.economy.happiness,
    military: { ...c.military }, culture: c.culture, cohesion: c.cohesion, wisdom: c.wisdom,
    leader: { ...c.leader }, policies: { ...c.policies }, reforms: c.reforms,
    colonies: c.colonies.map(col => ({ ...col })), overlord: c.overlord,
    goldenAge: c.goldenAge, ceAvg: c.ceAvg, ceHistory: [...c.ceHistory],
    racePolicy: { ...c.racePolicy }, forcedAssimilation: c.forcedAssimilation,
    color: c.color,
  };
}

export function restoreSnapshot(snap) {
  if (!snap || !snap.owner) return false;
  const g = state.grid;
  // 恢复网格
  for (let i = 0; i < g.n; i++) g.owner[i] = snap.owner[i];
  g.loyalty.set(snap.loyalty);
  g.occPhase.fill(0); g.occTimer.fill(0); g.penetration.fill(0); g.penTarget.fill(0);
  // 恢复文明
  state.civs = [];
  state.civsMap.clear();
  state.nextCivId = 1;
  for (const sc of snap.civs) {
    const civ = {
      ...sc,
      capital: { idx: sc.capitalIdx, x: cellX(sc.capitalIdx), y: cellY(sc.capitalIdx) },
      territory: [], territorySet: new Set(),
      borderDirty: true, centroidDirty: true, cacheDirty: true, isDeleted: false,
      _border: [], _centroid: { x: 0, y: 0 }, _mods: null, _occPenalty: 1,
      economy: { stability: sc.stability, happiness: sc.happiness, gdpRate: 1 },
      military: { ...sc.military },
      ai: { strat: -1, stratSince: 0, lastObs: -1, lastAct: -1, base: null, warLast: null, warBase: null, polLast: null, polBase: null, lastTreatyTry: 0, lastPolicyShift: 0, lastReformTry: 0 },
      stats: { wars: 0, battlesWon: 0, battlesLost: 0, cellsTaken: 0, cellsLost: 0 },
      buffs: [],
      colonies: sc.colonies || [],
    };
    delete civ.capitalIdx;
    state.civs.push(civ);
    state.civsMap.set(civ.id, civ);
    state.nextCivId = Math.max(state.nextCivId, civ.id + 1);
  }
  for (let i = 0; i < g.n; i++) {
    const o = g.owner[i];
    if (o) { const c = state.civsMap.get(o); if (c) { c.territory.push(i); c.territorySet.add(i); } }
  }
  for (const c of state.civs) { c.borderDirty = true; c.cacheDirty = true; }
  // 恢复其他状态
  state.relations = new Map(snap.relations.map(r => { const { k, ...rest } = r; return [k, rest]; }));
  state.globalPressure = snap.pressure;
  state.cycle = { ...snap.cycle };
  state.wave = { ...snap.wave };
  state.issue = snap.issue ? { ...snap.issue } : null;
  state.memes = snap.memes.map(m => ({ ...m, hosts: new Set(m.hosts) }));
  state.stats = { ...snap.stats };
  state.selectedCivId = null;
  Bus.emit('worldRebuilt');
  addEvent('因果回溯——时间线被重写', '#ff00ff', 'gold', true);
  return true;
}

export function causalityAction(type, targetCivId = null) {
  const C = CONFIG.causality;
  const cost = { revert: C.revertCost, erase: C.eraseCost, reform: C.reformCost, tech: C.techBoostCost, purge: C.purgeCost }[type];
  if (state.causality.points < cost) { addEvent('因果律点数不足', '#888', 'gold'); return false; }
  const target = targetCivId ? state.civsMap.get(targetCivId) : null;

  switch (type) {
    case 'revert': {
      const snaps = state.causality.snapshots;
      if (snaps.length < 1) { addEvent('时间线上没有可回溯的锚点', '#888', 'gold'); return false; }
      const snap = snaps.pop();
      if (!restoreSnapshot(snap)) return false;
      break;
    }
    case 'erase': {
      if (!target || target.isDeleted) return false;
      const name = target.name;
      const idxs = [...target.territory];
      // 从历史上抹除
      state.chronicle = state.chronicle.filter(e => !e.text.includes(name));
      target.isDeleted = true;
      for (const i of idxs) { state.grid.owner[i] = 0; Bus_setDirty(i); }
      state.stats.dead++;
      addEvent(`历史重构：${name} 从未存在过。但裂隙出现了……`, '#ff00ff', 'gold', true);
      chronicle(`【因果律】一个文明被从历史中抹除`, '#ff00ff', 'disaster');
      for (let k = 0; k < 3; k++) spawnRiftRandom();
      state.selectedCivId = null;
      break;
    }
    case 'reform': {
      if (!target || target.isDeleted) return false;
      target.reforms += 1;
      target.buffs.push({ kind: 'stability', value: 0.2, expires: state.gameTime + 240 });
      target.cohesion = U.clamp(target.cohesion + 0.2, 0, 1);
      addEvent(`因果律改写制度：${target.name} 焕然一新`, '#d4a843', 'gold', true);
      break;
    }
    case 'tech': {
      if (!target || target.isDeleted) return false;
      target.buffs.push({ kind: 'tech', value: 0.5, expires: state.gameTime + 120 });
      target.tech += 15;
      addEvent(`因果律注入灵感：${target.name} 技术跃进`, '#90caf9', 'gold', true);
      break;
    }
    case 'purge': {
      if (!state.causality.rifts.length) { addEvent('四界并无裂隙', '#888', 'gold'); return false; }
      state.causality.rifts = [];
      addEvent('悖论裂隙被因果律净化，现实恢复平滑', '#d4a843', 'gold', true);
      break;
    }
  }
  state.causality.points -= cost;
  Bus.emit('causality');
  return true;
}

// ─────────────────────────── 悖论裂隙 ───────────────────────────
export function spawnRiftRandom() {
  const g = state.grid;
  for (let t = 0; t < 60; t++) {
    const i = Math.floor(Math.random() * g.n);
    if (g.terrain[i] !== 4) {
      state.causality.rifts.push({ idx: i, x: cellX(i), y: cellY(i), strength: 1, born: state.gameTime });
      return;
    }
  }
}

export function riftsTick() {
  const rifts = state.causality.rifts;
  // 高压下偶发新裂隙
  if (state.globalPressure > 8000 && rng.chance(0.004)) {
    spawnRiftRandom();
    addEvent('高压现实撕开新的悖论裂隙', '#ff00ff', 'disaster');
  }
  for (let k = rifts.length - 1; k >= 0; k--) {
    const r = rifts[k];
    r.strength -= 0.0012;
    if (r.strength <= 0) { rifts.splice(k, 1); continue; }
    // 裂隙效应：周围忠诚度侵蚀 + 模因变异
    const g = state.grid;
    const cx = r.x, cy = r.y;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      const ni = ny * g.cols + nx;
      if (g.owner[ni] && rng.chance(0.04)) {
        g.loyalty[ni] = Math.max(0.05, g.loyalty[ni] - 0.01);
        g.penetration[ni] = Math.min(CONFIG.culturalPenetration.threshold, g.penetration[ni] + 0.01);
      }
    }
  }
}

// ─────────────────────────── 随机事件（内外因驱动） ───────────────────────────
// 内因：文明自身状态修正概率；外因：全球环境
export function randomEventsTick() {
  if (!state.civs.length) return;
  const base = CONFIG.eventInterval / Math.max(0.1, state.mods.eventFrequency);
  if (state.gameTime % Math.round(base) !== 0) return;
  const civ = rng.pick(state.civs.filter(c => !c.isDeleted));
  if (!civ) return;
  const internal = {
    stability: civ.economy.stability,
    happiness: civ.economy.happiness,
    popRatio: civ.population / Math.max(1, civ.popCap),
  };

  const events = [
    // [权重函数, 执行]
    [() => 2 + internal.stability * 2, () => { // 内因：盛世
      civ.resources.food += 30;
      addEvent(`${civ.name} 风调雨顺，仓廪充盈`, '#52b788', 'civ');
    }],
    [() => internal.stability < 0.35 ? 3 : 0.2, () => { // 内因：动荡
      civ.economy.stability = U.clamp(civ.economy.stability - 0.08, 0.02, 1);
      addEvent(`${civ.name} 城中暴乱，局势动荡`, '#e05252', 'civ');
    }],
    [() => internal.popRatio > 1.0 ? 3 : 0.15, () => { // 内因：人满为患
      civ.economy.happiness = U.clamp(civ.economy.happiness - 0.1, 0.05, 1);
      addEvent(`${civ.name} 人满为患，民怨渐起`, '#e0a052', 'civ');
    }],
    [() => (modsOf(civ).trade || 1) > 1.1 ? 1.6 : 0.4, () => { // 内因：商路兴隆
      civ.resources.materials += 25; civ.resources.energy += 15;
      addEvent(`${civ.name} 商路兴隆，百货云集`, '#ff9800', 'civ');
    }],
    [() => 1.2, () => { // 外因：瘟疫
      civ.population = Math.max(1, civ.population * rng.range(0.85, 0.97));
      addEvent(`${civ.name} 遭遇瘟疫流行`, '#e0a052', 'disaster');
    }],
    [() => 1, () => { // 外因：矿脉发现
      civ.resources.materials += 40;
      addEvent(`${civ.name} 发现新矿脉`, '#ff9800', 'civ');
    }],
    [() => 0.8, () => { // 外因：贤者游历
      civ.wisdom += 8;
      addEvent(`游方贤者造访 ${civ.name}，智慧增长`, '#b44cd4', 'civ');
    }],
    [() => internal.happiness < 0.3 ? 2.5 : 0.1, () => { // 内因：民变前兆
      for (const i of civ.territory) if (rng.chance(0.15)) state.grid.loyalty[i] -= 0.06;
      addEvent(`${civ.name} 民心思变，多地出现骚乱`, '#e05252', 'civ');
    }],
    [() => 0.5, () => { // 外因：异象
      if (rng.chance(0.4)) spawnRiftRandom();
      addEvent(`四界上空出现异象，众说纷纭`, '#ff00ff', 'disaster');
    }],
  ];

  const weights = events.map(([w]) => Math.max(0, w()));
  let sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) return;
  let roll = rng.next() * sum;
  for (let k = 0; k < events.length; k++) {
    roll -= weights[k];
    if (roll <= 0) { events[k][1](); break; }
  }
}
function modsOf(civ) { return civ._mods || {}; }

// ─────────────────────────── 支配文明 / 统一判定 ───────────────────────────
export function dominanceTick() {
  const ws = worldStats();
  // 世界历史采样
  if (state.gameTime % CONFIG.historyInterval === 0) {
    state.history.push({
      turn: state.gameTime,
      civs: state.civs.length,
      pressure: Math.round(state.globalPressure),
      wave: state.wave.index + 1,
      ownedShare: +(ws.ownedShare ?? 0).toFixed(3),      // 领土占比
      pop: Math.round(state.civs.reduce((a, c) => a + c.population, 0)),  // 世界人口
      wars: [...state.relations.values()].filter(r => r.war).length,   // 活跃战争数
    });
    if (state.history.length > 400) state.history.shift();
  }
  if (state.gameTime - state.dominant.lastCheck < 45) return;
  state.dominant.lastCheck = state.gameTime;

  let top = null, topTerr = 0;
  for (const c of state.civs) {
    if (c.territory.length > topTerr) { topTerr = c.territory.length; top = c; }
  }
  state.dominant.civId = top ? top.id : null;
  if (top && topTerr / Math.max(1, ws.claimable) > 0.35) {
    // 支配国：树大招风
    if (state.dominant.boost < 1) addEvent(`${top.name} 势力膨胀，四界侧目`, '#d4a843', 'civ');
    state.dominant.boost = 1;
    top.economy.stability = U.clamp(top.economy.stability - 0.02, 0.02, 1); // 大帝国治理负担
  } else state.dominant.boost = 0;

  // 统一判定（v6：转场为新王朝，播下分裂种子；帝国失势后可再次达成）
  const alive = state.civs.filter(c => !c.isDeleted);
  const share = topTerr / Math.max(1, ws.claimable);
  if (state.unified) {
    // 王朝失势：垄断跌回 70% 线以下 → 天下再争
    const topNow = state.civsMap.get(state.unifiedCivId);
    const topNowTerr = topNow && !topNow.isDeleted ? topNow.territory.length : 0;
    if (!topNow || topNow.isDeleted || topNowTerr / Math.max(1, ws.claimable) < CONFIG.victory.unificationShare * 0.7) {
      state.unified = false;
      addEvent('帝国崩解，天下重新列国并立', '#ff8844', 'civ', true);
    }
  }
  if (!state.unified && top && share >= CONFIG.victory.unificationShare) {
    if (state.endings?.transcend) {
      state.unified = true;
      state.unifiedCivId = top.id;
      transcendEnding('unification', `${top.name} 一统四界`,
        `「${top.name}」掌控了四界之地的绝大多数疆域，一个前所未有的世界帝国诞生了。但巨大的疆域也埋藏着分裂的种子……`,
        { pressureRelief: 0.5, rebels: 0.3 });
    } else {
      state.unified = true;
      state.unifiedCivId = top.id;
      showVictory('unification', top.id, `${top.name} 一统四界`,
        `「${top.name}」掌控了四界之地的绝大多数疆域，一个前所未有的世界帝国诞生了。但巨大的疆域也埋藏着分裂的种子……`);
    }
    chronicle(`「${top.name}」一统四界`, '#d4a843', 'gold');
  }
  // 全灭判定（v6：洪荒再启——废土重生文明，而非终局）
  if (alive.length === 0 && !state.victory) {
    if (state.endings?.transcend) {
      transcendEnding('extinct', '四界寂静',
        '最后一个文明的余烬熄灭了。四界之地重归洪荒，但新的火种已在废土上点燃……',
        { pressureRelief: 0.7, reborn: 3 });
    } else {
      showVictory('extinct', null, '四界寂静', '最后一个文明的余烬熄灭了。四界之地重归洪荒，等待下一轮造化。');
    }
  }
}

// ─────────────────────────── 胜利展示 ───────────────────────────
export function showVictory(type, civId, title, desc) {
  if (state.victory) return;
  state.victory = { type, civId, turn: state.gameTime, title, desc };
  Bus.emit('victory', state.victory);
}
