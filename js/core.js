// ═══════════════════════════════════════════════════════════
// core.js — 配置 / 随机数 / 工具 / 全局状态 / 事件与编年史
// 四界纪元 · 文明模拟器
// ═══════════════════════════════════════════════════════════

// ─────────────────────────── 配置 ───────────────────────────
// 全部数值沿用原版调参结果，并按重构架构扩展
export const CONFIG = {
  cellSize: 12,
  speeds: { 1: 2, 2: 4, 3: 6, 4: 8, 5: 10, 6: 13, 7: 16, 8: 20, 9: 25, 10: 30 }, // 滑块档位 → 每秒模拟回合
  maxCivsDefault: 15,
  maxColoniesPerCiv: 3,

  performance: {
    maxEvents: 90,          // 事件日志 DOM 上限
    maxChronicle: 2400,    // 编年史上限
    maxEffects: 90,         // 同屏特效上限
    maxMemes: 18,
    maxFigures: 48,
    snapshots: 5,          // 因果回溯快照环
  },

  races: ['human', 'calamity', 'nether', 'end'],
  ideologies: ['shanrang', 'shixi', 'shenquan', 'buluo', 'gonghe'],

  // 种族色相锚点：同族文明在色相带内展开，保证「族性可辨 + 国国可分」
  raceHue: { human: 145, calamity: 13, nether: 285, end: 210 },

  raceTraits: {
    human:    { stability: 1.2, growthRate: 1.1, military: 1.0, diplomacy: 1.2, assimilationPower: 0.9, mobility: 1.0, tradeBonus: 1.1, colonyChance: 0.015, aggression: 0.5, resilience: 1.2, adaptability: 1.1, defenseBase: 1.2, defenseRecovery: 1.1 },
    calamity: { stability: 0.8, growthRate: 1.3, military: 1.4, diplomacy: 0.7, assimilationPower: 0.7, mobility: 1.1, tradeBonus: 0.8, colonyChance: 0.008, aggression: 1.0, resilience: 1.0, adaptability: 0.9, defenseBase: 1.0, defenseRecovery: 0.9 },
    nether:   { stability: 0.9, growthRate: 1.2, military: 1.1, diplomacy: 0.8, assimilationPower: 1.1, mobility: 1.2, tradeBonus: 0.9, colonyChance: 0.01, aggression: 0.8, resilience: 0.9, adaptability: 1.4, defenseBase: 0.9, defenseRecovery: 1.3 },
    end:      { stability: 1.3, growthRate: 0.9, military: 1.0, diplomacy: 1.3, assimilationPower: 0.8, mobility: 0.8, tradeBonus: 1.3, colonyChance: 0.012, aggression: 0.3, resilience: 1.4, adaptability: 1.3, defenseBase: 1.3, defenseRecovery: 1.2 },
  },

  raceColors: { human: '#4caf50', calamity: '#f44336', nether: '#9c27b0', end: '#2196f3' },
  raceNames: { human: '人类', calamity: '灾厄', nether: '下界', end: '末地' },
  raceGlow: { human: '#7bd88f', calamity: '#ff7a68', nether: '#c77dff', end: '#6ec6ff' },   // 种族高亮色（UI 徽标/标签）

  ideologyEffects: {
    shanrang: { stability: 1.2, growthRate: 1.0, military: 0.9, diplomacy: 1.2, trade: 1.1, positiveTrait: '平等决策', negativeTrait: '扩张反噬' },
    shixi:    { stability: 0.9, growthRate: 1.0, military: 1.3, diplomacy: 0.8, trade: 0.9, positiveTrait: '军事动员', negativeTrait: '继承危机' },
    shenquan: { stability: 1.1, growthRate: 1.1, military: 1.0, diplomacy: 1.1, trade: 1.0, positiveTrait: '精神凝聚', negativeTrait: '改革阻力' },
    buluo:    { stability: 0.8, growthRate: 1.2, military: 1.1, diplomacy: 0.9, trade: 0.8, positiveTrait: '灵活适应', negativeTrait: '规模瓶颈' },
    gonghe:   { stability: 1.3, growthRate: 0.8, military: 1.0, diplomacy: 1.3, trade: 1.2, positiveTrait: '法治参与', negativeTrait: '决策缓慢' },
  },
  ideologyNames: { shanrang: '禅让制', shixi: '世袭制', shenquan: '神权制', buluo: '部落制', gonghe: '共和制' },

  // 文明阶段：科技阈值 / 名称 / 图标
  stages: [
    { tech: 0,   name: '采集时代', icon: '✧' },
    { tech: 25,  name: '农耕时代', icon: '❋' },
    { tech: 80,  name: '工业时代', icon: '⚙' },
    { tech: 180, name: '信息时代', icon: '⌘' },
    { tech: 350, name: '生态时代', icon: '❀' },
    { tech: 600, name: '星域时代', icon: '✦' },
  ],

  attackSystem: {
    baseAttackPower: 1.0, militaryPowerMultiplier: 0.1, strengthPowerMultiplier: 0.05,
    technologyPowerMultiplier: 0.02, destructionMultiplier: 0.3, interceptionResistanceBase: 0.5,
    techInterceptionBonus: 0.01, maxAttackRangeBase: 5, rangeStrengthMultiplier: 0.1,
    rangeTechMultiplier: 0.05, baseAttackFrequency: 0.8, frequencyAggressionMultiplier: 0.2,
    frequencyStrengthMultiplier: 0.1, warDesperationBonus: 0.3, multiAttackBaseChance: 0.1,
    multiAttackStrengthBonus: 0.05, criticalHitChance: 0.05, criticalHitMultiplier: 2.0,
    moraleBonus: 0.2, surpriseAttackChance: 0.1, siegeEffectiveness: 0.4,
    blitzkriegEffectiveness: 0.6, capitalDefenseBonus: 2.0,
  },

  treatyConfig: { defaultDuration: 500, allianceDefenseChance: 0.8, nonAggressionBreakChance: 0.02, techShareBoost: 0.1 },
  treatyNames: {
    whole: '整块割让', dispersed: '分散割让', capital: '割让首都', colony: '割让殖民地', border: '割让首都周边',
    vassal: '附庸条约', reparation: '战争赔款', military_access: '军事通行权', alliance: '军事联盟',
    non_aggression: '互不侵犯', tech_share: '科技共享', resource_aid: '资源援助',
    cultural_exchange: '文化交流', economic_union: '经济同盟',
  },

  colonyConfig: { minStrength: 50, minTerritory: 20, maxDistance: 15, resourceTransfer: 0.2, cooldown: 100, minDistanceFactor: 12 },
  supplyConfig: { checkInterval: 5, isolationDecay: 0.1, rebellionThreshold: 0.3, garrisonFactor: 0.01 },

  globalPressure: {
    maxPressure: 10000, ecoFootprintPerCapita: 0.001, ecoFootprintPerIndustry: 0.005,
    carryingCapacityBase: 3000, carryingCapacityPerTech: 50, carryingCapacityPerReform: 200,
    conflictEntropyPerWar: 30, harmonyThreshold: 2000, harmonyRequiredTurns: 200,
    singularityTechRequired: 1200,
  },

  techWaveConfig: {
    waveInterval: 240,
    waveNames: ['蒸汽革命', '电力革命', '信息革命', 'AI革命', '生物革命', '量子革命', '纳米觉醒', '星域跃迁', '维度飞升', '永恒之道'],
    waveBonuses: [1.25, 1.35, 1.55, 1.85, 2.2, 2.6, 3.0, 3.5, 4.0, 4.5],
  },

  economicCycleConfig: {
    prosperityGrowth: 1.2, recessionGrowth: 0.7, depressionGrowth: 0.4,
    recoveryGrowth: 0.95, cycleLength: 100, bubbleThreshold: 1.5, crashThreshold: 0.4,
  },
  cycleNames: { prosperity: '繁荣', recession: '衰退', depression: '萧条', recovery: '复苏' },

  globalIssueConfig: {
    issueInterval: 300, issueTypes: ['气候变化', '资源枯竭', '全球瘟疫', '小行星威胁', '生态崩溃'],
    cooperationThreshold: 0.5, successPressureReduction: 600, failurePressureIncrease: 400, issueDuration: 220,
  },

  causality: {
    timelineInterval: 60, pointsPerBreakthrough: 3, pointsPerPeaceResolution: 3,
    pointsPerGoldenAge: 4, pointsPerDiplomaticSuccess: 2,
    revertCost: 5, eraseCost: 30, reformCost: 10, techBoostCost: 8, purgeCost: 10,
    maxPoints: 99,
  },

  memetics: { baseVirulence: 0.25, baseMutationRate: 0.02, hybridizationThreshold: 0.75, hybridizationBonus: 1.2 },

  warFatigue: { maxFatigue: 100, attackIncrement: 8, defenseIncrement: 2, decayPerTurn: 1, thresholdHigh: 60, thresholdCritical: 80 },

  culturalPenetration: { baseRate: 0.008, resistanceFactor: 0.5, threshold: 1.0, decay: 0.002 },

  figures: {
    types: [
      { key: 'sage',       name: '贤者',   color: '#b44cd4', effect: { techRate: 0.3 } },
      { key: 'general',    name: '名将',   color: '#e05252', effect: { military: 0.25, morale: 0.1 } },
      { key: 'statesman',  name: '政治家', color: '#d4a843', effect: { stability: 0.15, diplomacy: 0.2 } },
      { key: 'tycoon',     name: '富商',   color: '#ff9800', effect: { economy: 0.25, trade: 0.2 } },
      { key: 'philosopher',name: '思想家', color: '#52b788', effect: { culture: 0.3, memeChance: 0.2 } },
    ],
    lifespanMin: 80, lifespanMax: 150, spawnBaseChance: 0.0012,
  },

  loyalty: {
    updateChunk: 6,        // 每回合更新每个文明 1/6 的格子（轮转）
    checkInterval: 15,     // 分裂检查间隔
    baseScale: 1.0,        // 阈值基准
    rebelThresh: 0.22, civilThresh: 0.15, collapseThresh: 0.10, autoThresh: 0.30,
  },

  victory: { unificationShare: 0.7 },

  eventInterval: 40,        // 随机事件基础间隔（回合）
  historyInterval: 60,      // 世界统计采样间隔
  autosaveInterval: 900,    // 自动存档间隔（回合）
};

// ─────────────────────────── 随机数 ───────────────────────────
export class Rng {
  constructor(seed) { this.s = (seed >>> 0) || 1; }
  next() { // mulberry32
    let t = (this.s += 0x6D2B79F5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  range(min, max) { return min + this.next() * (max - min); }
  int(min, max) { return Math.floor(this.range(min, max + 1)); }
  chance(p) { return this.next() < p; }
  pick(arr) { return arr[Math.floor(this.next() * arr.length)]; }
  // 简单值噪声（用于地形生成）
  noise2(x, y) {
    const n = Math.sin(x * 127.1 + y * 311.7 + this.s * 0.001) * 43758.5453;
    return n - Math.floor(n);
  }
  smoothNoise(x, y) {
    const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
    const a = this.noise2(xi, yi), b = this.noise2(xi + 1, yi), c = this.noise2(xi, yi + 1), d = this.noise2(xi + 1, yi + 1);
    const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
    return a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v;
  }
}
export const rng = new Rng(Date.now() & 0xffffffff);

// ─────────────────────────── 工具 ───────────────────────────
export const U = {
  clamp: (v, lo, hi) => v < lo ? lo : v > hi ? hi : v,
  lerp: (a, b, t) => a + (b - a) * t,
  fmt(n, d = 1) {
    if (!isFinite(n)) return '0';
    if (Math.abs(n) >= 10000) return (n / 10000).toFixed(1) + '万';
    return n.toFixed(d);
  },
  fmtPop(n) { // 人口（万为单位）
    if (n >= 10000) return (n / 10000).toFixed(2) + '亿';
    return n.toFixed(0) + '万';
  },
  pct(n) { return Math.round(n * 100) + '%'; },
  esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); },
  id(prefix) { return prefix + '_' + (++uidCounter); },
  // 颜色工具
  hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  },
  rgba(hex, a) { const [r, g, b] = this.hexToRgb(hex); return `rgba(${r},${g},${b},${a})`; },
  shade(hex, f) { // f>0 变亮, <0 变暗
    const [r, g, b] = this.hexToRgb(hex);
    const t = f > 0 ? 255 : 0, p = Math.abs(f);
    const c = (x) => Math.round(x + (t - x) * p);
    return `rgb(${c(r)},${c(g)},${c(b)})`;
  },
  hash(i) { // 稳定伪随机 0..1（用于格纹变化）
    let t = (i * 2654435761) % 4294967296;
    t = Math.imul(t ^ (t >>> 13), 0x5bd1e995);
    return ((t ^ (t >>> 15)) >>> 0) / 4294967296;
  },
  // HSL → hex（文明个性化配色用）
  hsl(h, s, l) {
    h = ((h % 360) + 360) % 360; s = U.clamp(s, 0, 1); l = U.clamp(l, 0, 1);
    const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2;
    let r, g, b;
    if (h < 60) { r = c; g = x; b = 0; } else if (h < 120) { r = x; g = c; b = 0; }
    else if (h < 180) { r = 0; g = c; b = x; } else if (h < 240) { r = 0; g = x; b = c; }
    else if (h < 300) { r = x; g = 0; b = c; } else { r = c; g = 0; b = x; }
    const to = (v) => ('0' + Math.round((v + m) * 255).toString(16)).slice(-2);
    return '#' + to(r) + to(g) + to(b);
  },
  // 依据种族色相锚点生成可区分度高的文明色（同族同色带、亮度/色相错开）
  civColor(race, seq) {
    const base = CONFIG.raceHue[race] ?? 210;
    // 黄金角序列展开：色相 ±（0, 17, 34, 51…）——7 连色不重叠
    const k = seq % 7;
    const hue = base + [0, 17, -17, 34, -34, 51, -51][k];
    const s = [0.62, 0.55, 0.68, 0.50, 0.60, 0.52, 0.66][k];
    const l = [0.56, 0.48, 0.62, 0.44, 0.52, 0.66, 0.40][k];
    return U.hsl(hue, s, l);
  },
};
let uidCounter = 0;

// ─────────────────────────── 动态调节默认值 ───────────────────────────
export function defaultDynamic() {
  return {
    expansion: 1.0, expansionFrequency: 1.0, expansionSpeed: 1.0,
    militaryResponse: 1.0, militaryGrowth: 1.0,
    economyGrowth: 1.0, strengthGrowth: 1.0, wisdomGrowth: 1.0,
    stabilityMin: 0.10, stabilityMax: 0.95,
    civLimit: 15, spawnRate: 1.0,
    warFactors: { economy: 0.15, military: 0.25, stability: 0.10, culture: 0.10, cohesion: 0.10, technology: 0.20 },
  };
}

// ─────────────────────────── 全局状态 ───────────────────────────
export const state = {
  phase: 'setup',           // setup | running
  gameTime: 0,
  seed: 0,
  paused: false,
  speed: 5,
  mods: { resourceRichness: 1.0, eventFrequency: 1.0 },
  raceMods: null,           // 玩家自定义种族数值

  civs: [],                 // 存活文明
  civsMap: new Map(),
  nextCivId: 1,
  raceColorSeq: {},         // 种族配色序列（civs.js 个性化配色用）
  grid: null,               // world.js 负责构建

  relations: new Map(),     // "a:b" -> rel
  treaties: [],

  globalPressure: 1800,
  pressurePhase: 'stable',
  causality: { points: 12, snapshots: [], lastSnap: 0, rifts: [] },
  memes: [],
  figures: [],
  wonders: [],             // 伟业工程（v4）：{key, owner, cellIdx, progress, need, done…}
  wave: { index: -1, timer: CONFIG.techWaveConfig.waveInterval, active: false },
  cycle: { phase: 'prosperity', timer: 0, bubble: 0 },
  issue: null,
  issueTimer: CONFIG.globalIssueConfig.issueInterval,

  victory: null,            // {type, civId, turn, title, desc}
  unified: false, unifiedCivId: null,
  dominant: { civId: null, boost: 1.0, lastCheck: 0 },
  harmony: { counter: 0, achieved: false },
  pressureEverHigh: false,  // 压力曾超过高位线（和谐结局的前置条件）
  lastApocalypse: -9999,   // 上次天倾之灾回合（冷却用）

  selectedCivId: null,
  activeTab: 'overview',
  events: [],               // {turn, text, color, kind}
  chronicle: [],
  chronicleFilter: 'all',
  history: [],              // 世界统计采样
  stats: { born: 0, dead: 0, wars: 0, treaties: 0, battles: 0, fragmented: 0, figures: 0, wonders: 0 },
  dynamic: defaultDynamic(),
  devRates: { expansion: 5, attackFrequency: 8 },   // 天机阁滑杆（相对默认值的倍率基准）
  tradeRoutes: [],          // 贸易路线（diplomacy 重建）

  // ── v5 ──
  armies: [],               // 集团军（armies.js；开启后常备存在——战时动员扩编、和平戍边维稳）
  armySystem: {
    enabled: false, nextId: 1,
    // v6 常备军团参数（天机阁·法则注册表接管）
    standingShare: 0.22,     // 常备军力切片比例
    maxPerCiv: 4,            // 每文明军团上限
    upkeepMul: 1.0,          // 维持费倍率
    suppressGain: 0.004,     // 维稳任务每回合抬升的格子忠诚
    expDecayEvery: 60,       // 久疏战阵经验衰减周期（回合）
    interceptRadius: 6,     // 截击任务搜索半径（格）
    tacticalNet: true,       // 战术神经网开关（模型就绪时生效）
  },
  nnNaming: true,           // 神经国名引擎（开发者模式可关；关闭后回旧词池）
  commandMode: null,        // 军令模式：{armyId}（点选军队后点地下达目标）

  // ── v6 ──
  endings: {
    enabled: true,           // 世界结局总开关（关 = 纯沙盒）
    transcend: true,         // 结局达成后转场为新纪元继续演化（而非终局弹窗）
    era: 1,                  // 当前纪元（奇点/大一统转场 +1）
    achieved: [],            // 已达成的结局记录 { type, turn, era }
    lastApocalypse: -9999,
    lastTranscend: -9999,
  },
  aiRuntime: {},             // 决策 AI 运行时参数（params.js 注册表接管；空 = 内置缺省）

  toastQueue: [],
  lastAutosave: 0,
  warnings: 0,
};

// ─────────────────────────── 事件总线 ───────────────────────────
const listeners = new Map();
export const Bus = {
  on(type, fn) {
    if (!listeners.has(type)) listeners.set(type, []);
    listeners.get(type).push(fn);
  },
  emit(type, payload) {
    const ls = listeners.get(type);
    if (ls) for (const fn of ls) { try { fn(payload); } catch (e) { console.error('Bus handler error', type, e); } }
  },
};

// ─────────────────────────── 日志 / 编年史 / 通知 ───────────────────────────
export function addEvent(text, color = '#c8cdd4', kind = 'civ', toast = false) {
  const ev = { turn: state.gameTime, text, color, kind };
  state.events.unshift(ev);
  if (state.events.length > CONFIG.performance.maxEvents) state.events.length = CONFIG.performance.maxEvents;
  if (state.chronicle.length < CONFIG.performance.maxChronicle) {
    state.chronicle.push({ turn: ev.turn, text, color, kind });
  }
  if (toast) pushToast(text, color);
  Bus.emit('event', ev);
}

export function chronicle(text, color = '#d4a843', kind = 'gold') {
  if (state.chronicle.length < CONFIG.performance.maxChronicle) {
    state.chronicle.push({ turn: state.gameTime, text, color, kind });
  }
}

export function pushToast(text, color = '#d4a843') {
  state.toastQueue.push({ text, color });
  if (state.toastQueue.length > 4) state.toastQueue.shift();
  Bus.emit('toast');
}

// ─────────────────────────── 文明存取 ───────────────────────────
export function getCiv(id) { return state.civsMap.get(id) || null; }
export function aliveCivs() { return state.civs; }

export function nextTurnLabel() { return '纪元 ' + state.gameTime; }
