// ═══════════════════════════════════════════════════════════
// diplomacy.js — 邦交关系 / 战争状态 / 条约体系 / 贸易路线
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, rng, addEvent, chronicle, Bus } from './core.js';
import { setOwner, cellX, cellY, T_WATER } from './world.js';
import { civStrength } from './civs.js';
import { WAR_DOCTRINES, WAR_GOALS, pickDoctrineHeuristic, pickWarGoal, negotiatePeaceTerms, enforcePeaceTerms, warGoalOf } from './warfare.js';
import { isGlobalWonderActive } from './wonders.js';

const relKey = (a, b) => a < b ? a + '_' + b : b + '_' + a;

export function relOf(aId, bId) {
  if (aId === bId) return null;
  const key = relKey(aId, bId);
  let r = state.relations.get(key);
  if (!r) {
    r = {
      a: Math.min(aId, bId), b: Math.max(aId, bId),
      score: 0, war: false, warSince: null, lastBattle: -999,
      warScoreA: 0, warScoreB: 0, contact: false,
      docA: -1, docB: -1, goal: null, goalBy: null, docASince: 0, docBSince: 0,
    };
    state.relations.set(key, r);
  }
  return r;
}

export function adjustRel(aId, bId, delta) {
  const r = relOf(aId, bId);
  if (!r) return;
  r.score = U.clamp(r.score + delta, -100, 100);
}

export function relLabel(r) {
  if (!r) return { text: '—', cls: 'neutral' };
  if (r.war) return { text: '交战', cls: 'war' };
  if (r.score >= 60) return { text: '亲密', cls: 'alliance' };
  if (r.score >= 25) return { text: '友好', cls: 'trade' };
  if (r.score <= -60) return { text: '宿敌', cls: 'war' };
  if (r.score <= -25) return { text: '敌视', cls: 'war' };
  return { text: '中立', cls: 'neutral' };
}

export function hasTreaty(aId, bId, type) {
  for (const t of state.treaties) {
    if (t.type === type && ((t.a === aId && t.b === bId) || (t.a === bId && t.b === aId))) return t;
  }
  return null;
}

export function treatiesOf(civId) { return state.treaties.filter(t => t.a === civId || t.b === civId); }

// ─────────────────────────── 战争状态 ───────────────────────────
export function declareWar(aId, bId, reason = '', opts = {}) {
  const a = state.civsMap.get(aId), b = state.civsMap.get(bId);
  if (!a || !b || a.isDeleted || b.isDeleted) return false;
  const r = relOf(aId, bId);
  if (r.war) return false;
  // 互不侵犯检查
  const nap = hasTreaty(aId, bId, 'non_aggression');
  if (nap) {
    if (rng.chance(CONFIG.treatyConfig.nonAggressionBreakChance * 8)) {
      state.treaties = state.treaties.filter(t => t !== nap);
      addEvent(`${a.name} 撕毁互不侵犯条约，天下哗然`, '#e05252', 'diplo');
    } else return false;
  }
  r.war = true; r.warSince = state.gameTime;
  r.warScoreA = 0; r.warScoreB = 0;
  r.score = U.clamp(r.score - 40, -100, 100);
  // ── 战争学说与目标初始化（v4）──
  r.docA = (opts.doctrine >= 0 && opts.doctrine < WAR_DOCTRINES.length) ? opts.doctrine : pickDoctrineHeuristic(a, b);
  r.docB = pickDoctrineHeuristic(b, a);
  r.goal = opts.goal && WAR_GOALS[opts.goal] ? opts.goal : pickWarGoal(a, b);
  r.goalBy = aId;
  r.docASince = r.docBSince = state.gameTime;
  a.stats.wars++; state.stats.wars++;
  state.globalPressure = Math.min(CONFIG.globalPressure.maxPressure, state.globalPressure + CONFIG.globalPressure.conflictEntropyPerWar * 0.4);
  const goal = WAR_GOALS[r.goal];
  addEvent(`⚔ ${a.name} 向 ${b.name} 宣战（${goal.name}）——「${reason ? reason + '」' : ''}${WAR_DOCTRINES[r.docA].name}起兵`, '#e05252', 'war', true);
  chronicle(`${a.name} 向 ${b.name} 宣战（${goal.name}）`, '#e05252', 'war');
  Bus.emit('war', { a: aId, b: bId });
  // 盟友参战
  for (const t of [...state.treaties]) {
    if (t.type !== 'alliance') continue;
    if (t.a === aId && !hasTreaty(t.b, bId, 'alliance')) joinWar(t.b, bId, aId);
    else if (t.b === aId && !hasTreaty(t.a, bId, 'alliance')) joinWar(t.a, bId, aId);
  }
  // 附庸参战
  for (const c of state.civs) {
    if (c.overlord === aId && c.id !== bId && !relOf(c.id, bId).war) declareWar(c.id, bId, '履行附庸义务');
  }
  return true;
}

function joinWar(allyId, enemyId, bossId) {
  const ally = state.civsMap.get(allyId);
  if (!ally || ally.isDeleted) return;
  if (rng.chance(CONFIG.treatyConfig.allianceDefenseChance)) {
    declareWar(allyId, enemyId, `响应盟邦${state.civsMap.get(bossId)?.name || ''}`);
  }
}

export function makePeace(aId, bId, terms = null) {
  const r = relOf(aId, bId);
  if (!r.war) return false;
  const a = state.civsMap.get(aId), b = state.civsMap.get(bId);
  // ── 和约谈判（v4）：'auto' 依战果自动拟定条款（先谈判再清字段）；'reparation' 强制赔款；null 白平 ──
  let peaceTerms = null;
  if (terms === 'auto') peaceTerms = negotiatePeaceTerms(aId, bId);
  r.war = false;
  r.score = U.clamp(r.score + 25, -100, 100);
  const duration = r.warSince ? state.gameTime - r.warSince : 0;
  r.warSince = null;
  r.docA = -1; r.docB = -1; r.goal = null; r.goalBy = null;
  if (a) a.military.fatigue = Math.max(0, a.military.fatigue - 30);
  if (b) b.military.fatigue = Math.max(0, b.military.fatigue - 30);
  addEvent(`🕊 ${a?.name || '?'} 与 ${b?.name || '?'} 罢兵休战（历时${duration}回合）`, '#52b788', 'war', true);
  chronicle(`${a?.name} 与 ${b?.name} 达成和平`, '#52b788', 'war');
  state.causality.points = Math.min(CONFIG.causality.maxPoints, state.causality.points + CONFIG.causality.pointsPerPeaceResolution);
  if (terms === 'auto') {
    enforcePeaceTerms(peaceTerms);
  } else if (terms === 'reparation' && a && b) {
    addTreaty(aId, bId, 'reparation', true);
  }
  Bus.emit('peace', { a: aId, b: bId });
  return true;
}

// ─────────────────────────── 条约 ───────────────────────────
// AI 对提议的接受度（0..1）
function acceptance(aId, bId, type) {
  const a = state.civsMap.get(aId), b = state.civsMap.get(bId);
  if (!a || !b) return 0;
  const r = relOf(aId, bId);
  const pw = civStrength(a) / Math.max(1, civStrength(b));
  let acc = r.score / 130 + 0.35;
  switch (type) {
    case 'alliance': acc = r.score / 100 - 0.05; break;
    case 'non_aggression': acc = r.score / 160 + 0.3; break;
    case 'tech_share': acc = r.score / 150 + 0.25; break;
    case 'resource_aid': acc = r.score / 140 + 0.3; break;
    case 'cultural_exchange': acc = r.score / 150 + 0.35; break;
    case 'economic_union': acc = r.score / 110 + 0.1; break;
    case 'military_access': acc = r.score / 120 + 0.25; break;
    case 'reparation': acc = r.war ? (r.warScoreA - r.warScoreB) / 30 : 0; break; // 战败方接受
    case 'vassal': acc = r.war ? (pw > 2.2 ? (pw - 2) * 0.4 : 0) : 0; break;
    default: acc = r.war ? (pw > 1.8 ? 0.7 : 0) : 0; // 割让类：战胜方强推
  }
  return U.clamp(acc, 0, 0.98);
}

export function addTreaty(aId, bId, type, forced = false) {
  const a = state.civsMap.get(aId), b = state.civsMap.get(bId);
  if (!a || !b || a.isDeleted || b.isDeleted) return null;
  // 已有同类条约 → 刷新
  const ex = hasTreaty(aId, bId, type);
  if (ex) { ex.expires = state.gameTime + CONFIG.treatyConfig.defaultDuration; return ex; }

  const winner = civStrength(a) >= civStrength(b) ? a : b; // 割让方向由实力决定
  const loser = winner === a ? b : a;
  let data = {};
  let valid = true;

  switch (type) {
    case 'whole': data = cedeTerritory(loser, winner, 'whole'); break;
    case 'dispersed': data = cedeTerritory(loser, winner, 'dispersed'); break;
    case 'capital': data = cedeTerritory(loser, winner, 'capital'); break;
    case 'colony': data = cedeColony(loser, winner); break;
    case 'border': data = cedeTerritory(loser, winner, 'border'); break;
    case 'vassal': loser.overlord = winner.id; break;
    case 'reparation': {
      // 修复：按战果决定赔款流向（战败方付款），而非隐式地由调用参数顺序决定
      const r = relOf(aId, bId);
      const aScore = r.a === aId ? r.warScoreA : r.warScoreB;
      const bScore = r.b === bId ? r.warScoreA : r.warScoreB;
      data = { amount: 40, flow: aScore < bScore ? 'a2b' : 'b2a' };
      break;
    }
    case 'alliance': adjustRel(aId, bId, 20); break;
    case 'non_aggression': adjustRel(aId, bId, 12); break;
    case 'tech_share': break;
    case 'resource_aid': {
      // 修复：援助由强国流向弱国（原实现方向随参数顺序而变）
      data = { flow: civStrength(a) >= civStrength(b) ? 'a2b' : 'b2a' };
      break;
    }
    case 'cultural_exchange': adjustRel(aId, bId, 8); break;
    case 'economic_union': adjustRel(aId, bId, 15); break;
    case 'military_access': break;
    default: valid = false;
  }
  if (!valid) return null;

  const t = { id: U.id('t'), type, a: aId, b: bId, signed: state.gameTime, expires: state.gameTime + CONFIG.treatyConfig.defaultDuration, data };
  state.treaties.push(t);
  state.stats.treaties++;
  addEvent(`📜 ${a.name} 与 ${b.name} 缔结【${CONFIG.treatyNames[type]}】`, '#5fa8d3', 'diplo', true);
  chronicle(`${a.name} 与 ${b.name} 缔结${CONFIG.treatyNames[type]}`, '#5fa8d3', 'diplo');
  state.causality.points = Math.min(CONFIG.causality.maxPoints, state.causality.points + CONFIG.causality.pointsPerDiplomaticSuccess);
  Bus.emit('treaty', t);
  return t;
}

export function proposeTreaty(aId, bId, type) { // AI/玩家提议，可能被拒
  const acc = acceptance(aId, bId, type);
  if (rng.next() < acc) return addTreaty(aId, bId, type);
  addEvent(`${state.civsMap.get(bId)?.name || '?'} 拒绝了 ${state.civsMap.get(aId)?.name || '?'} 的【${CONFIG.treatyNames[type]}】提议`, '#888', 'diplo');
  adjustRel(aId, bId, -3);
  return null;
}

export function breakTreaty(t, silent = false) {
  const i = state.treaties.indexOf(t);
  if (i >= 0) state.treaties.splice(i, 1);
  if (!silent) {
    adjustRel(t.a, t.b, -25);
    addEvent(`「${state.civsMap.get(t.a)?.name}」与「${state.civsMap.get(t.b)?.name}」的条约废止`, '#888', 'diplo');
  }
  if (t.type === 'vassal') {
    const c = state.civsMap.get(t.a)?.overlord === t.b ? state.civsMap.get(t.a) : (state.civsMap.get(t.b)?.overlord === t.a ? state.civsMap.get(t.b) : null);
    if (c) c.overlord = null;
  }
}

// 割让实现
function cedeTerritory(loser, winner, mode) {
  const terr = [...loser.territory];
  let cells = [];
  if (terr.length <= 1) { addEvent(`${loser.name} 已无土可让`, '#888', 'civ'); return { cells: 0 }; }
  if (mode === 'whole') {
    // BFS 从离首都最远的格子开始取 40%
    terr.sort((p, q) => dist2(q, loser.capital) - dist2(p, loser.capital));
    const want = Math.max(1, Math.floor(terr.length * 0.4));
    cells = bfsChunk(loser, terr[0], want);
  } else if (mode === 'dispersed') {
    const want = Math.max(1, Math.floor(terr.length * 0.25));
    for (let i = terr.length - 1; i > 0; i--) { const j = Math.floor(rng.next() * (i + 1)); [terr[i], terr[j]] = [terr[j], terr[i]]; }
    cells = terr.slice(0, want);
  } else if (mode === 'capital') {
    cells = [loser.capital.idx];
  } else if (mode === 'border') {
    const cap = loser.capital.idx, g = state.grid;
    for (const i of terr) {
      if (Math.hypot(cellX(i) - cellX(cap), cellY(i) - cellY(cap)) <= 5) cells.push(i);
    }
  }
  let moved = 0;
  for (const i of cells) { if (state.grid.owner[i] === loser.id) { setOwner(i, winner.id); moved++; } }
  if (mode === 'capital' && moved > 0) relocateCapital(loser);
  addEvent(`${loser.name} 向 ${winner.name} 割让 ${moved} 格疆土`, '#ff9800', 'diplo', moved > 10);
  return { cells: moved };
}

function dist2(i, cap) {
  const g = state.grid;
  return (cellX(i) - cap.x) ** 2 + (cellY(i) - cap.y) ** 2;
}

function bfsChunk(civ, startIdx, size) {
  const g = state.grid, seen = new Set([startIdx]), queue = [startIdx], out = [];
  while (queue.length && out.length < size) {
    const cur = queue.shift();
    out.push(cur);
    const cx = cellX(cur), cy = cellY(cur);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      const ni = ny * g.cols + nx;
      if (!seen.has(ni) && g.owner[ni] === civ.id) { seen.add(ni); queue.push(ni); }
    }
  }
  return out;
}

function cedeColony(loser, winner) {
  if (!loser.colonies.length) return { colonies: 0 };
  const col = loser.colonies.shift();
  winner.colonies.push(col);
  for (const i of col.cells) if (state.grid.owner[i] === loser.id) setOwner(i, winner.id);
  addEvent(`${winner.name} 接收 ${loser.name} 的殖民地「${col.name}」`, '#ff9800', 'diplo', true);
  return { colonies: 1, name: col.name };
}

// 首都陷落后迁都
export function relocateCapital(civ) {
  if (!civ.territory.length) return;
  let best = civ.territory[0], bestLoyal = -1;
  for (const i of civ.territory) {
    const l = state.grid.loyalty[i];
    if (l > bestLoyal) { bestLoyal = l; best = i; }
  }
  civ.capital = { idx: best, x: cellX(best), y: cellY(best) };
  civ.economy.stability = U.clamp(civ.economy.stability - 0.15, 0.02, 1);
  addEvent(`${civ.name} 迁都，政局动荡`, '#ff9800', 'civ', true);
}

// ─────────────────────────── 关系自然演化 ───────────────────────────
export function diplomacyTick() {
  // 关系漂移
  for (const [, r] of state.relations) {
    const a = state.civsMap.get(r.a), b = state.civsMap.get(r.b);
    if (!a || !b) continue;
    if (r.war) {
      // 战争中关系缓慢恶化，但大战后厌战情绪累积
      r.score = U.clamp(r.score - 0.08, -100, 100);
      continue;
    }
    // 基线回归 + 种族外交
    let drift = -r.score * 0.004;
    const diplo = (a._mods?.diplomacy || 1) * (b._mods?.diplomacy || 1);
    drift += (diplo - 1) * 0.05;
    // 同族认同
    if (a.race === b.race) drift += 0.02;
    // 贸易与条约增益
    if (hasTreaty(r.a, r.b, 'economic_union')) drift += 0.05;
    if (hasTreaty(r.a, r.b, 'alliance')) drift += 0.03;
    if (hasTreaty(r.a, r.b, 'cultural_exchange')) drift += 0.02;
    r.score = U.clamp(r.score + drift, -100, 100);
  }

  // 条约生命周期
  for (let k = state.treaties.length - 1; k >= 0; k--) {
    const t = state.treaties[k];
    const a = state.civsMap.get(t.a), b = state.civsMap.get(t.b);
    if (!a || !b || a.isDeleted || b.isDeleted) { state.treaties.splice(k, 1); continue; }
    if (state.gameTime > t.expires) {
      if (t.type === 'vassal') {
        // 附庸到期：可能延续或独立
        if (rng.chance(0.5)) { t.expires += CONFIG.treatyConfig.defaultDuration; continue; }
        const c = a.overlord === b.id ? a : (b.overlord === a.id ? b : null);
        if (c) c.overlord = null;
      }
      state.treaties.splice(k, 1);
      addEvent(`「${a.name}」与「${b.name}」的【${CONFIG.treatyNames[t.type]}】到期`, '#888', 'diplo');
      continue;
    }
    // 条约持续效果
    if (state.gameTime % 10 === 0) {
      switch (t.type) {
        case 'reparation': {
          const payer = t.data.flow === 'a2b' ? a : b, payee = t.data.flow === 'a2b' ? b : a;
          const amt = Math.min(t.data.amount, Math.floor(payer.resources.materials * 0.1));
          payer.resources.materials = Math.max(0, payer.resources.materials - amt);
          payee.resources.materials += amt;
          break;
        }
        case 'resource_aid': {
          const giver = t.data.flow === 'a2b' ? a : b, taker = t.data.flow === 'a2b' ? b : a;
          const f = Math.min(6, giver.resources.food * 0.05);
          giver.resources.food -= f; taker.resources.food += f;
          break;
        }
        case 'tech_share': {
          const lead = a.tech >= b.tech ? a : b, lag = a.tech >= b.tech ? b : a;
          if (lead.tech > lag.tech) lag.tech += (lead.tech - lag.tech) * 0.01 * CONFIG.treatyConfig.techShareBoost * 10;
          break;
        }
      }
    }
  }

  // 贸易路线（供渲染 + 收益）
  if (state.gameTime % 30 === 0) rebuildTradeRoutes();
  for (const tr of state.tradeRoutes || []) {
    if (state.gameTime % 15 === 0) {
      const a = state.civsMap.get(tr.a), b = state.civsMap.get(tr.b);
      if (!a || !b) continue;
      const bonus = 0.35 * tr.strength;
      a.resources.materials += bonus; b.resources.materials += bonus;
      a.resources.energy += bonus * 0.7; b.resources.energy += bonus * 0.7;
      if (rng.chance(0.15)) adjustRel(tr.a, tr.b, 0.8);
    }
  }
}

export function rebuildTradeRoutes() {
  state.tradeRoutes = [];
  for (const [, r] of state.relations) {
    if (r.war || !r.contact) continue;
    let strength = r.score > 35 ? (r.score - 35) / 100 : 0;
    if (hasTreaty(r.a, r.b, 'economic_union')) strength += 0.6;
    if (hasTreaty(r.a, r.b, 'resource_aid')) strength += 0.2;
    const a = state.civsMap.get(r.a), b = state.civsMap.get(r.b);
    if (strength <= 0 || !a || !b) continue;
    const tradeM = (a._mods?.trade || 1) * (b._mods?.trade || 1);
    // 世界灯塔（伟业全局效果）：四界商路皆受其惠
    if (isGlobalWonderActive('beacon')) strength += 0.25;
    strength = U.clamp(strength * tradeM, 0, 1.5);
    if (strength > 0.05) state.tradeRoutes.push({ a: r.a, b: r.b, strength });
  }
}

// 检测接触（共边）
export function updateContacts() {
  const g = state.grid;
  for (const [, r] of state.relations) r._touch = false;
  for (const civ of state.civs) {
    for (const i of civ.territory) {
      const cx = cellX(i), cy = cellY(i);
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
        const other = g.owner[ny * g.cols + nx];
        if (other !== 0 && other !== civ.id) {
          const r = relOf(civ.id, other);
          r.contact = true; r._touch = true;
        }
      }
    }
  }
}

export function warsOf(civId) {
  const out = [];
  for (const [, r] of state.relations) {
    if (!r.war) continue;
    if (r.a === civId) out.push({ rel: r, enemy: r.b });
    else if (r.b === civId) out.push({ rel: r, enemy: r.a });
  }
  return out;
}
