// ═══════════════════════════════════════════════════════════
// warfare.js — 战争学说 / 战争目标 / 和约谈判
//
// v4「战争与伟业」核心：把战争从「格子互相吞」升级为有策略、
// 有阶段、有可谈判结局的完整体系：
//
//   · 战争学说（每场战争、每个参战方独立选择，可战中换策）
//     闪电战 / 消耗战 / 围攻 / 战略防御 / 游击战 —— 实际调制
//     攻防算式、疲劳增速、目标选择、连锁占领与占领消化速度。
//   · 战争目标（宣战时确定，决定和约走向）
//     征服（割地） / 迫附（附庸） / 惩戒（赔款速和）。
//   · 和约谈判（makePeace 'auto'）
//     依战果差距自动生成白平 / 赔款 / 割地 / 附庸条款，
//     割地复用边境 BFS 块迁移，地图上可见领土变更。
//
// 学说存储于 relation（docA / docB 双方各自独立），Q 表决策层
// 与神经 doctrine 头（v3）共用 doctrineOf() 取值。
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, U, rng, addEvent, chronicle, Bus } from './core.js';
import { setOwner, cellX, cellY } from './world.js';
import { civStrength } from './civs.js';

// ─────────────────────────── 战争学说定义 ───────────────────────────
// apMul        攻方算式乘数（对敌方格进攻）
// dpMul        守方防御乘数（被进攻时；作用于对方攻击我时的 dp）
// attFatMul    我方每战疲劳增速乘数
// defFatMul    敌方（承受方）每战疲劳增速乘数
// blitzMul     连锁占领（闪电追击）概率乘数
// freqMul      进攻频率乘数（militaryTick nAttacks）
// decayBonus   每回合额外疲劳恢复（纯守势）
export const WAR_DOCTRINES = [
  {
    key: 'BLITZ', name: '闪电战', icon: '⚡', color: '#ffd166',
    desc: '开战 90 回合内攻势 +28%，连锁占领概率大增；此后后劲衰减，疲劳积累更快',
    apMul: 1.0, openingApMul: 1.28, dpMul: 0.92, attFatMul: 1.22, defFatMul: 1.0,
    blitzMul: 1.6, lateBlitzMul: 0.5, freqMul: 1.0, decayBonus: 0,
  },
  {
    key: 'ATTRITION', name: '消耗战', icon: '☠', color: '#9c8460',
    desc: '攻势 -8%，但敌方每战疲劳 ×2.1、士气受蚀；适合国力雄厚者的长期绞磨',
    apMul: 0.92, dpMul: 1.0, attFatMul: 0.85, defFatMul: 2.1,
    blitzMul: 0.5, freqMul: 1.0, decayBonus: 0,
  },
  {
    key: 'SIEGE', name: '围攻', icon: '⟠', color: '#e0856b',
    desc: '对敌方京畿要地攻势 +32%（攻普通格 -8%）；夺地消化快，敌稳定度受蚀',
    apMul: 0.92, capitalApMul: 1.32, dpMul: 1.0, attFatMul: 1.0, defFatMul: 1.0,
    blitzMul: 0.7, freqMul: 0.9, decayBonus: 0,
  },
  {
    key: 'DEFENSE', name: '战略防御', icon: '⛨', color: '#6fa8dc',
    desc: '攻势 -45%，防御 +35%，疲劳恢复 +0.6/回；以逸待劳反噬强敌',
    apMul: 0.55, dpMul: 1.35, attFatMul: 0.9, defFatMul: 0.9,
    blitzMul: 0.2, freqMul: 0.6, decayBonus: 0.6,
  },
  {
    key: 'GUERRILLA', name: '游击战', icon: '✧', color: '#8fbf7f',
    desc: '攻势 -15%，守御 +12%；每克一地，敌境周邻忠诚与稳定俱损，蚕食鲸吞',
    apMul: 0.85, dpMul: 1.12, attFatMul: 0.95, defFatMul: 1.0,
    blitzMul: 0.6, freqMul: 0.9, decayBonus: 0.2,
  },
];
export const DOCTRINE_IDX = { BLITZ: 0, ATTRITION: 1, SIEGE: 2, DEFENSE: 3, GUERRILLA: 4 };

// ─────────────────────────── 战争目标定义 ───────────────────────────
export const WAR_GOALS = {
  CONQUEST:  { key: 'CONQUEST',  name: '征服战争', icon: '⚑', desc: '以夺取疆土为业，胜后索取边境割让' },
  VASSALIZE: { key: 'VASSALIZE', name: '迫附战争', icon: '♛', desc: '压服对方称臣纳贡，不贪其土' },
  PUNISH:    { key: 'PUNISH',    name: '惩戒战争', icon: '⚖', desc: '有限战争：打出威慑即收兵索赔' },
};

// 开战初始学说启发（宣战时无 Q 声音可用时的先验）
export function pickDoctrineHeuristic(civ, enemy) {
  const ratio = civStrength(civ) / Math.max(1, civStrength(enemy));
  const popAdv = civ.population / Math.max(1, enemy.population);
  const race = civ.race;
  // 灾厄族天生闪击；末地避战；下界灵活游击
  if (race === 'calamity' && ratio >= 1.05) return DOCTRINE_IDX.BLITZ;
  if (race === 'nether' && ratio < 1.25) return DOCTRINE_IDX.GUERRILLA;
  if (ratio >= 1.6) return popAdv >= 1.4 ? DOCTRINE_IDX.ATTRITION : DOCTRINE_IDX.BLITZ;
  if (ratio >= 1.1) return enemy.economy.stability > 0.55 ? DOCTRINE_IDX.SIEGE : DOCTRINE_IDX.ATTRITION;
  if (ratio >= 0.85) return rng.chance(0.5) ? DOCTRINE_IDX.GUERRILLA : DOCTRINE_IDX.DEFENSE;
  return DOCTRINE_IDX.DEFENSE;
}

// 宣战时的战争目标启发
export function pickWarGoal(civ, enemy) {
  const ratio = civStrength(civ) / Math.max(1, civStrength(enemy));
  if (ratio >= 2.2 && !enemy.overlord && enemy.territory.length >= 8) return 'VASSALIZE';
  if (civ.race === 'calamity' || (civ.ai?.strat === 2)) return 'CONQUEST';   // 征伐国策
  if (ratio >= 1.2 && rng.chance(0.45)) return 'PUNISH';
  return rng.chance(0.5) ? 'CONQUEST' : 'PUNISH';
}

// ─────────────────────────── 学说存取（relation 上） ───────────────────────────
// r.docA / r.docB：交战双方各自的学说索引（-1 = 无/未定）
// r.goal：战争目标（发起方） —— 字符串
export function doctrineOf(civId, r) {
  if (!r || !r.war) return -1;
  const v = (r.a === civId) ? r.docA : r.docB;
  return (v === undefined || v === null || v < 0) ? -1 : v;
}
export function warGoalOf(r) { return (r && r.goal && WAR_GOALS[r.goal]) ? r.goal : 'CONQUEST'; }

export function setDoctrine(civId, r, idx, silent = false) {
  if (!r || idx < 0 || idx >= WAR_DOCTRINES.length) return;
  const side = r.a === civId ? 'A' : 'B';
  const cur = side === 'A' ? r.docA : r.docB;
  if (cur === idx) return;
  if (side === 'A') { r.docA = idx; r.docASince = state.gameTime; }
  else { r.docB = idx; r.docBSince = state.gameTime; }
  if (!silent && cur >= 0) {
    const civ = state.civsMap.get(civId);
    const d = WAR_DOCTRINES[idx];
    if (civ) addEvent(`${civ.name} 在战争中改行【${d.name}】之道`, d.color, 'war');
  }
}

// 该文明是否全部战争皆取守势（疲劳恢复加成判定用）
export function allDefensive(civId) {
  let wars = 0, def = 0;
  for (const [, r] of state.relations) {
    if (!r.war) continue;
    if (r.a === civId || r.b === civId) {
      wars++;
      if (doctrineOf(civId, r) === DOCTRINE_IDX.DEFENSE) def++;
    }
  }
  return wars > 0 && wars === def;
}

// ─────────────────────────── 学说战斗修正（military.js 消费） ───────────────────────────
// 返回攻守双方的学说修正包（含闪电战开局判定）
export function doctrineBattleMods(attackerId, defenderId, r, targetNearEnemyCapital) {
  const di = doctrineOf(attackerId, r), dj = doctrineOf(defenderId, r);
  const D = WAR_DOCTRINES, BLITZ_OPENING = 90;
  const warAge = r.warSince != null ? state.gameTime - r.warSince : 0;

  const a = D[di] || null, b = D[dj] || null;
  let apMul = 1, dpMul = 1, attFatMul = 1, defFatMul = 1, blitzMul = 1, freqMul = 1;
  let siege = false, guerrilla = false, attrition = false;

  if (a) {
    apMul *= a.apMul;
    if (a.key === 'BLITZ' && warAge <= BLITZ_OPENING) apMul *= a.openingApMul;
    if (a.key === 'BLITZ') blitzMul = warAge <= BLITZ_OPENING ? a.blitzMul : a.lateBlitzMul;
    else blitzMul = a.blitzMul;
    attFatMul *= a.attFatMul;
    defFatMul *= a.defFatMul;
    freqMul *= a.freqMul;
    if (a.key === 'SIEGE') { siege = true; if (targetNearEnemyCapital) apMul *= a.capitalApMul; }
    if (a.key === 'GUERRILLA') guerrilla = true;
    if (a.key === 'ATTRITION') attrition = true;
  }
  if (b) {
    dpMul *= b.dpMul;      // 守方防御乘数（DEFENSE 1.35 / GUERRILLA 1.12）
  }
  return { apMul, dpMul, attFatMul, defFatMul, blitzMul, freqMul, siege, guerrilla, attrition, warAge };
}

// ─────────────────────────── 游击战占领余波 ───────────────────────────
export function guerrillaAftermath(enemy, targetIdx) {
  const g = state.grid;
  // 敌境周邻忠诚度受蚀
  const cx = cellX(targetIdx), cy = cellY(targetIdx);
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
    const nx = cx + dx, ny = cy + dy;
    if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
    const ni = ny * g.cols + nx;
    if (g.owner[ni] === enemy.id) g.loyalty[ni] = Math.max(0.05, g.loyalty[ni] - 0.07);
  }
  enemy.economy.stability = U.clamp(enemy.economy.stability - 0.006, 0.02, 1);
}

// ─────────────────────────── 和约谈判 ───────────────────────────
// 依战果差距自动拟定条款。返回 null 表示无有效条款（白平）。
// terms = { type: 'cession'|'vassal'|'reparation', cells?: n, winner, loser }
export function negotiatePeaceTerms(aId, bId) {
  const r = aId < bId ? relOfRaw(aId, bId) : relOfRaw(bId, aId);
  if (!r) return null;
  const a = state.civsMap.get(r.a), b = state.civsMap.get(r.b);
  if (!a || !b) return null;
  const leadA = r.warScoreA - r.warScoreB;
  const winner = leadA > 0 ? a : b;
  const loser = leadA > 0 ? b : a;
  const lead = Math.abs(leadA);
  const pw = civStrength(winner) / Math.max(1, civStrength(loser));
  const goal = warGoalOf(r);
  // 发起方视角：goal 决定优先条款
  const initiatorId = r.goalBy ?? r.a;
  const initiatorWin = initiatorId === winner.id;

  if (lead >= 12 && goal === 'CONQUEST' && initiatorWin && loser.territory.length >= 12) {
    return { type: 'cession', cells: Math.min(6 + Math.floor(lead / 4), 14), winner, loser };
  }
  if (lead >= 10 && (goal === 'VASSALIZE' || pw >= 2.6) && !loser.overlord && loser.territory.length >= 6 && loser.territory.length <= 60) {
    return { type: 'vassal', winner, loser };
  }
  if (lead >= 4) {
    return { type: 'reparation', winner, loser };
  }
  return null; // 白平
}

function relOfRaw(aId, bId) {
  const key = aId < bId ? aId + '_' + bId : bId + '_' + aId;
  return state.relations.get(key) || null;
}

// 执行割地（从败方边境挖一块给胜方；避开首都本体）
function cedeFrontier(loser, winner, want) {
  const g = state.grid;
  // 候选：败方与胜方接壤的格子（真实战线交割感）
  const frontier = [];
  for (const i of loser.territory) {
    if (i === loser.capital.idx) continue;
    const cx = cellX(i), cy = cellY(i);
    let touch = false;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      if (g.owner[ny * g.cols + nx] === winner.id) { touch = true; break; }
    }
    if (touch) frontier.push(i);
  }
  // 无接壤 → 从最远离败方首都的领土取
  if (!frontier.length) {
    const sorted = [...loser.territory].sort((p, q) =>
      (cellX(q) - loser.capital.x) ** 2 + (cellY(q) - loser.capital.y) ** 2 -
      ((cellX(p) - loser.capital.x) ** 2 + (cellY(p) - loser.capital.y) ** 2));
    frontier.push(...sorted.slice(0, want + 4).filter(i => i !== loser.capital.idx));
  }
  if (!frontier.length) return 0;
  // 从接触点 BFS 扩张成块（紧凑、像真实割地）
  const chunk = new Set();
  const queue = [frontier[rng.int(0, frontier.length - 1)]];
  while (queue.length && chunk.size < want) {
    const cur = queue.shift();
    if (chunk.has(cur)) continue;
    if (g.owner[cur] !== loser.id || cur === loser.capital.idx) continue;
    chunk.add(cur);
    const cx = cellX(cur), cy = cellY(cur);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= g.cols || ny >= g.rows) continue;
      const ni = ny * g.cols + nx;
      if (g.owner[ni] === loser.id && !chunk.has(ni)) queue.push(ni);
    }
  }
  let moved = 0;
  for (const i of chunk) { setOwner(i, winner.id); moved++; }
  return moved;
}

// 和约条款落地 + 戏剧化播报（由 diplomacy.makePeace 调用）
export function enforcePeaceTerms(terms) {
  if (!terms) return 'white';
  const { type, winner, loser } = terms;
  if (type === 'cession') {
    const moved = cedeFrontier(loser, winner, terms.cells);
    if (moved > 0) {
      addEvent(`《${loser.name}割地诏》：${loser.name} 向 ${winner.name} 割让 ${moved} 格疆土`, '#ff9800', 'diplo', moved >= 8);
      chronicle(`《${loser.name}割地诏》：割 ${moved} 格予 ${winner.name}`, '#ff9800', 'diplo');
      return `cession:${moved}`;
    }
    return 'reparation'; // 无地可割 → 降格为赔款
  }
  if (type === 'vassal') {
    if (loser.overlord) return 'reparation';
    loser.overlord = winner.id;
    // 附庸须清独立外交残留
    for (const t of [...state.treaties]) {
      if ((t.a === loser.id || t.b === loser.id) && (t.type === 'alliance' || t.type === 'vassal')) {
        state.treaties.splice(state.treaties.indexOf(t), 1);
      }
    }
    addEvent(`《${winner.name}册封诏》：${loser.name} 俯首称臣，沦为附庸`, '#c8a2c8', 'diplo', true);
    chronicle(`《册封诏》：${loser.name} 臣服于 ${winner.name}`, '#c8a2c8', 'diplo');
    Bus.emit('treaty', { a: winner.id, b: loser.id, type: 'vassal' });
    return 'vassal';
  }
  if (type === 'reparation') {
    // 赔款：败方资源转移 + 赔款条约（条约系统已有 reparation 逻辑，此处直接转移资源）
    const take = { materials: 80, energy: 50, food: 60 };
    for (const k of Object.keys(take)) {
      const amt = Math.min(take[k], loser.resources[k]);
      loser.resources[k] -= amt;
      winner.resources[k] = Math.min(600 + winner.tech * 2, winner.resources[k] + amt * 0.8);
    }
    addEvent(`《${loser.name}赔款诏》：${loser.name} 赔款折粮秣物料若干`, '#e0a052', 'diplo');
    chronicle(`《赔款诏》：${loser.name} 向 ${winner.name} 赔款`, '#e0a052', 'diplo');
    return 'reparation';
  }
  return 'white';
}
