// ═══════════════════════════════════════════════════════════
// params.js — 全局参数注册表（天机阁·法则页签数据层）v6
//
// 设计：
//   · 声明式 PARAM_GROUPS：所有可热改参数的唯一登记处
//   · key 为深路径（CONFIG.xxx / state.xxx），P.set 写即生效
//   · 「默认值」= 本局开局快照（P.snapshotDefaults 在 gameStarted 时调用）
//   · 导入导出 JSON（与工坊预设互通）；单项/分组/全部重置
//   · UI 由 tools.js 消费（P.groups / P.get / P.set / P.exportJSON …）
//
// 原则：只登记引擎内有真实消费点的参数；新增参数必须同步落消费代码。
// ═══════════════════════════════════════════════════════════
import { CONFIG, state } from './core.js';

// 路径根表：key 前缀 → 运行时对象
const ROOTS = { CONFIG, state };

function resolve(key) {
  const parts = key.split('.');
  const root = ROOTS[parts[0]];
  if (!root) return null;
  let obj = root;
  for (let i = 1; i < parts.length - 1; i++) {
    obj = obj[parts[i]];
    if (obj == null) return null;
  }
  return { obj, leaf: parts[parts.length - 1] };
}

// ═══════════════════════════════════════════════════════════
// 参数清单（分组浏览 = 横向；每项滑杆+输入+说明+重置 = 纵深）
// ═══════════════════════════════════════════════════════════
export const PARAM_GROUPS = [
  {
    id: 'endings', name: '结局与纪元', icon: '☯', desc: '世界结局的触发阈值与转场方式',
    params: [
      { key: 'state.endings.enabled', label: '世界结局', type: 'bool', def: true, desc: '关闭后无终局判定，世界永远演化（纯沙盒）' },
      { key: 'state.endings.transcend', label: '结局转场', type: 'bool', def: true, desc: '奇点/统一达成后开启新纪元继续演化，而非终局弹窗' },
      { key: 'CONFIG.globalPressure.maxPressure', label: '压力上限', type: 'num', min: 2000, max: 40000, step: 500, digits: 0, desc: '全球压力封顶值——天倾之灾与奇点检查的触发线' },
      { key: 'CONFIG.globalPressure.singularityTechRequired', label: '奇点科技门槛', type: 'num', min: 200, max: 6000, step: 50, digits: 0, desc: '四界科技总和达到此值且十浪齐奔 → 技术奇点' },
      { key: 'CONFIG.globalPressure.conflictEntropyPerWar', label: '战争熵产', type: 'num', min: 5, max: 80, step: 1, digits: 0, desc: '每场战争每回合产生的全球压力' },
      { key: 'CONFIG.globalPressure.harmonyThreshold', label: '和谐压力线', type: 'num', min: 500, max: 8000, step: 100, digits: 0, desc: '压力低于此线且持续安宁 → 大和谐纪元' },
      { key: 'CONFIG.techWaveConfig.waveInterval', label: '浪潮间隔', type: 'num', min: 60, max: 600, step: 10, digits: 0, desc: '技术浪潮的间隔回合数（改小 → 时代加速）' },
    ],
  },
  {
    id: 'growth', name: '增长与经济', icon: '🌾', desc: '文明发展的动态乘数（实时生效）',
    params: [
      { key: 'state.dynamic.expansion', label: '扩张性', type: 'num', min: 0, max: 3, step: 0.05, digits: 2, desc: '领土扩张倾向倍率' },
      { key: 'state.dynamic.expansionFrequency', label: '扩张频率', type: 'num', min: 0, max: 3, step: 0.05, digits: 2, desc: '扩张尝试的频率倍率' },
      { key: 'state.dynamic.expansionSpeed', label: '扩张速度', type: 'num', min: 0, max: 3, step: 0.05, digits: 2, desc: '单次扩张的幅度倍率' },
      { key: 'state.dynamic.economyGrowth', label: '经济发展', type: 'num', min: 0, max: 3, step: 0.05, digits: 2, desc: '经济产出倍率' },
      { key: 'state.dynamic.strengthGrowth', label: '国力发展', type: 'num', min: 0, max: 3, step: 0.05, digits: 2, desc: '综合国力增速倍率' },
      { key: 'state.dynamic.wisdomGrowth', label: '文明智慧', type: 'num', min: 0, max: 3, step: 0.05, digits: 2, desc: '科技积累倍率' },
      { key: 'state.dynamic.militaryGrowth', label: '军力增长', type: 'num', min: 0, max: 3, step: 0.05, digits: 2, desc: '军事力量增长倍率' },
      { key: 'state.mods.resourceRichness', label: '资源丰度', type: 'num', min: 0.2, max: 3, step: 0.05, digits: 2, desc: '世界资源总量倍率（新格生成时生效）' },
    ],
  },
  {
    id: 'war', name: '战争与外交', icon: '⚔', desc: '战争机器的运转节律',
    params: [
      { key: 'state.dynamic.militaryResponse', label: '军事反应', type: 'num', min: 0, max: 3, step: 0.05, digits: 2, desc: '战争响应与宣战倾向倍率' },
      { key: 'state.dynamic.warFactors.military', label: '宣战·军力权重', type: 'num', min: 0, max: 0.8, step: 0.01, digits: 2, desc: '军力差距对宣战评分的权重' },
      { key: 'state.dynamic.warFactors.economy', label: '宣战·经济权重', type: 'num', min: 0, max: 0.8, step: 0.01, digits: 2, desc: '经济差距对宣战评分的权重' },
      { key: 'state.dynamic.warFactors.stability', label: '宣战·稳定权重', type: 'num', min: 0, max: 0.8, step: 0.01, digits: 2, desc: '目标内部动荡对宣战评分的权重' },
      { key: 'state.dynamic.warFactors.technology', label: '宣战·科技权重', type: 'num', min: 0, max: 0.8, step: 0.01, digits: 2, desc: '科技代差对宣战评分的权重' },
      { key: 'state.dynamic.warFactors.culture', label: '宣战·文化权重', type: 'num', min: 0, max: 0.8, step: 0.01, digits: 2, desc: '文化渗透压力对宣战评分的权重' },
      { key: 'state.dynamic.warFactors.cohesion', label: '宣战·凝聚权重', type: 'num', min: 0, max: 0.8, step: 0.01, digits: 2, desc: '凝聚力差距对宣战评分的权重' },
      { key: 'CONFIG.warFatigue.attackIncrement', label: '进攻疲劳', type: 'num', min: 2, max: 20, step: 1, digits: 0, desc: '每次进攻累积的战争疲劳' },
      { key: 'CONFIG.warFatigue.decayPerTurn', label: '疲劳衰减', type: 'num', min: 0, max: 5, step: 0.5, digits: 1, desc: '每回合自然消解的疲劳值' },
    ],
  },
  {
    id: 'army', name: '军团纪元', icon: '⚑', desc: '常备军团系统的运转参数（v6）',
    params: [
      { key: 'state.armySystem.standingShare', label: '常备占比', type: 'num', min: 0.05, max: 0.5, step: 0.01, digits: 2, desc: '常备军团可动员的军力切片比例' },
      { key: 'state.armySystem.maxPerCiv', label: '军团上限', type: 'num', min: 1, max: 6, step: 1, digits: 0, desc: '每文明集团军数量上限' },
      { key: 'state.armySystem.upkeepMul', label: '维持费倍率', type: 'num', min: 0.25, max: 3, step: 0.05, digits: 2, desc: '军团粮秣维持的总体倍率' },
      { key: 'state.armySystem.suppressGain', label: '维稳增益', type: 'num', min: 0.001, max: 0.012, step: 0.001, digits: 3, desc: '维稳军团每回合抬升的格子忠诚' },
      { key: 'state.armySystem.expDecayEvery', label: '经验衰减周期', type: 'num', min: 30, max: 300, step: 10, digits: 0, desc: '久疏战阵每此回合数损失 1 点经验（演训免疫）' },
      { key: 'state.armySystem.interceptRadius', label: '截击半径', type: 'num', min: 2, max: 10, step: 1, digits: 0, desc: '截击任务搜索敌军的半径（格）' },
      { key: 'state.armySystem.tacticalNet', label: '战术神经网', type: 'bool', def: true, desc: '军团由战术神经网络自主决策（关闭则纯规则驱动；玩家军令始终优先）' },
      { key: 'state.armySystem.colonizeTurns', label: '拓殖屯垦期', type: 'num', min: 4, max: 30, step: 1, digits: 0, desc: 'v7 拓荒军抵近后需屯垦此回合数才易帜（开拓型扩张须军团到位）' },
      { key: 'state.armySystem.contestedRadius', label: '守军判定半径', type: 'num', min: 1, max: 2, step: 1, digits: 0, desc: 'v7 目标格周围此半径内有守军 → 须先会战驱逐（败逃/全灭）后方可占格' },
      { key: 'state.armySystem.pursueLoss', label: '追击损耗', type: 'num', min: 0, max: 0.5, step: 0.02, digits: 2, desc: 'v7 败退军与敌军同格时每回合额外损耗比例' },
    ],
  },
  {
    id: 'province', name: '州府经纬', icon: '⌂', desc: '地方政府（州府制）：中央与地方的平衡',
    params: [
      { key: 'state.provinceSystem.centralization', label: '中央集权度', type: 'num', min: 0, max: 1, step: 0.05, digits: 2, def: 0.55, desc: '高集权→税率高但远土离心；低集权（封建）→地方忠诚但州易自立' },
      { key: 'state.provinceSystem.minTerritory', label: '建州门槛', type: 'num', min: 8, max: 40, step: 2, digits: 0, def: 14, desc: '领土达到此格数的文明开始设州' },
      { key: 'state.provinceSystem.maxProvinces', label: '州数上限', type: 'num', min: 1, max: 10, step: 1, digits: 0, def: 6, desc: '每文明最大州数（含京畿直辖）' },
      { key: 'state.provinceSystem.minSize', label: '州最小格数', type: 'num', min: 4, max: 16, step: 1, digits: 0, def: 8, desc: '每州的最小辖境（小于则废置）' },
      { key: 'state.provinceSystem.maxSize', label: '州最大格数', type: 'num', min: 10, max: 40, step: 2, digits: 0, def: 20, desc: '每州的最大辖境（过大则分设新州）' },
      { key: 'state.provinceSystem.militiaStrength', label: '民兵强度', type: 'num', min: 0, max: 2, step: 0.05, digits: 2, def: 1, desc: '州民兵组织度倍率：和平期治安（忠诚+叛乱-）与守备微加成' },
      { key: 'state.provinceSystem.rebelBase', label: '州叛乱基率', type: 'num', min: 0, max: 3, step: 0.1, digits: 1, def: 1, desc: '州级独立事件的基率倍率（总督不忠 × 骚乱高时风险陡增）' },
    ],
  },
  {
    id: 'civs', name: '文明生态', icon: '👥', desc: '文明数量与稳定度',
    params: [
      { key: 'state.dynamic.civLimit', label: '文明数上限', type: 'num', min: 2, max: 40, step: 1, digits: 0, desc: '世界文明数量上限' },
      { key: 'state.dynamic.spawnRate', label: '新生速率', type: 'num', min: 0, max: 5, step: 0.1, digits: 1, desc: '蛮荒之地新文明诞生倍率' },
      { key: 'state.dynamic.stabilityMin', label: '稳定度下限', type: 'num', min: 0.01, max: 0.5, step: 0.01, digits: 2, desc: '文明稳定度的护底值' },
      { key: 'state.dynamic.stabilityMax', label: '稳定度上限', type: 'num', min: 0.5, max: 1, step: 0.01, digits: 2, desc: '文明稳定度的封顶值' },
      { key: 'state.mods.eventFrequency', label: '事件频率', type: 'num', min: 0, max: 3, step: 0.1, digits: 1, desc: '随机事件（天灾/贤才/思潮）倍率' },
      { key: 'CONFIG.globalIssueConfig.issueInterval', label: '议题间隔', type: 'num', min: 100, max: 800, step: 20, digits: 0, desc: '全球议题的间隔回合' },
      { key: 'CONFIG.memetics.baseVirulence', label: '模因毒性', type: 'num', min: 0.05, max: 1, step: 0.05, digits: 2, desc: '思潮传播的基础烈度' },
    ],
  },
  {
    id: 'ai', name: '决策 AI', icon: '🧠', desc: '文明决策层的运行时参数',
    params: [
      { key: 'state.aiRuntime.epsilon', label: '探索率 ε', type: 'num', min: 0, max: 0.5, step: 0.01, digits: 2, desc: 'Q 表后端 ε-greedy 的随机探索率' },
      { key: 'state.aiRuntime.alpha', label: '学习率 α', type: 'num', min: 0.01, max: 0.4, step: 0.01, digits: 2, desc: 'Q 表在线学习的步长' },
      { key: 'state.aiRuntime.gamma', label: '折扣 γ', type: 'num', min: 0.7, max: 0.99, step: 0.01, digits: 2, desc: '未来回报折扣因子' },
      { key: 'state.aiRuntime.holdTurns', label: '策略防抖', type: 'num', min: 8, max: 120, step: 4, digits: 0, desc: '换策后至少保持的回合数（防国策抖动）' },
    ],
  },
];

// ═══════════════════════════════════════════════════════════
// 预设（原动态调节 7 预设迁入 + 2 新预设）
// ═══════════════════════════════════════════════════════════
export const PRESETS = [
  { id: 'balanced', name: '⚖ 平衡', hint: '回到本局开局的默认法则', apply: { } },
  {
    id: 'aggressive', name: '⚔ 侵略纪元', hint: '扩张与战争机器全开',
    apply: { 'state.dynamic.expansion': 2.2, 'state.dynamic.expansionFrequency': 2.0, 'state.dynamic.militaryResponse': 2.2, 'state.dynamic.militaryGrowth': 2.0, 'state.dynamic.spawnRate': 1.5, 'state.dynamic.warFactors.military': 0.4, 'state.dynamic.warFactors.stability': 0.05, 'state.dynamic.warFactors.technology': 0.15 },
  },
  {
    id: 'defensive', name: '🛡 长城纪元', hint: '各国画地为牢，军事自持',
    apply: { 'state.dynamic.expansion': 0.6, 'state.dynamic.militaryResponse': 0.5, 'state.dynamic.militaryGrowth': 1.6, 'state.dynamic.economyGrowth': 1.3, 'state.dynamic.stabilityMin': 0.25, 'state.dynamic.stabilityMax': 0.98, 'state.dynamic.warFactors.military': 0.15, 'state.dynamic.warFactors.stability': 0.3, 'state.dynamic.warFactors.economy': 0.25 },
  },
  {
    id: 'unification', name: '👑 天命归一', hint: '加速走向大一统',
    apply: { 'state.dynamic.expansion': 2.5, 'state.dynamic.expansionFrequency': 2.2, 'state.dynamic.expansionSpeed': 2.5, 'state.dynamic.militaryResponse': 2.0, 'state.dynamic.civLimit': 5, 'state.dynamic.spawnRate': 0.2, 'state.dynamic.stabilityMin': 0.3 },
  },
  {
    id: 'chaos', name: '🔥 群雄逐鹿', hint: '礼崩乐坏，战火不熄',
    apply: { 'state.dynamic.expansion': 2.8, 'state.dynamic.militaryResponse': 3.0, 'state.dynamic.stabilityMin': 0.03, 'state.dynamic.stabilityMax': 0.6, 'state.dynamic.civLimit': 30, 'state.dynamic.spawnRate': 3.5, 'state.dynamic.warFactors.military': 0.45, 'state.dynamic.warFactors.cohesion': 0.03, 'state.dynamic.warFactors.culture': 0.03 },
  },
  {
    id: 'stagnation', name: '🧊 万古长夜', hint: '文明冻结，岁月静好',
    apply: { 'state.dynamic.expansion': 0.2, 'state.dynamic.expansionFrequency': 0.3, 'state.dynamic.economyGrowth': 0.4, 'state.dynamic.strengthGrowth': 0.4, 'state.dynamic.wisdomGrowth': 0.4, 'state.dynamic.militaryResponse': 0.3, 'state.dynamic.spawnRate': 0 },
  },
  {
    id: 'sandbox', name: '♾ 无尽沙盒', hint: '关闭一切终局，世界永续演化',
    apply: { 'state.endings.enabled': false, 'state.endings.transcend': true },
  },
  {
    id: 'legions', name: '⚑ 军团纪元', hint: '常备军团黄金时代：高常备、强战术、慢扩张',
    apply: { 'state.armySystem.standingShare': 0.38, 'state.armySystem.maxPerCiv': 5, 'state.armySystem.suppressGain': 0.006, 'state.dynamic.expansion': 0.7, 'state.dynamic.militaryGrowth': 1.4 },
  },
];

// ═══════════════════════════════════════════════════════════
// 读写 API
// ═══════════════════════════════════════════════════════════
const _defaults = new Map();     // key → 本局开局值
const _dirty = new Set();       // 修改过的 key（UI · 标记）
const listeners = new Set();

function ensure(key) {
  // 确保深路径中间对象存在（如 state.endings / state.armySystem）
  const parts = key.split('.');
  if (parts[0] !== 'state') return;
  let obj = state;
  for (let i = 1; i < parts.length - 1; i++) {
    if (obj[parts[i]] == null) obj[parts[i]] = {};
    obj = obj[parts[i]];
  }
}

export const P = {
  groups: PARAM_GROUPS,
  presets: PRESETS,

  get(key) {
    const r = resolve(key);
    if (!r) return undefined;
    return r.obj?.[r.leaf];
  },

  set(key, value) {
    const def = P.defOf(key);
    if (!def) return false;
    if (def.type === 'num') {
      value = +value;
      if (!Number.isFinite(value)) return false;
      value = Math.min(def.max ?? value, Math.max(def.min ?? value, value));
    } else if (def.type === 'bool') value = !!value;
    else if (def.type === 'enum') { if (!def.options?.includes(value)) return false; }
    ensure(key);
    const r = resolve(key);
    if (!r) return false;
    const old = r.obj[r.leaf];
    if (old === value) return true;
    r.obj[r.leaf] = value;
    // 与默认一致 → 摘除修改标记
    if (_defaults.has(key) && _defaults.get(key) === value) _dirty.delete(key);
    else _dirty.add(key);
    for (const fn of listeners) { try { fn(key, value); } catch (_) {} }
    return true;
  },

  defOf(key) {
    for (const g of PARAM_GROUPS) for (const p of g.params) if (p.key === key) return p;
    return null;
  },

  isDirty(key) { return _dirty.has(key); },
  dirtyCount() { return _dirty.size; },

  reset(key) {
    if (!_defaults.has(key)) return;
    P.set(key, _defaults.get(key));
    _dirty.delete(key);
  },
  resetGroup(groupId) {
    for (const p of P.groupParams(groupId)) P.reset(p.key);
  },
  resetAll() {
    for (const g of PARAM_GROUPS) P.resetGroup(g.id);
    _dirty.clear();
  },
  groupParams(groupId) {
    const g = PARAM_GROUPS.find(x => x.id === groupId);
    return g ? g.params : [];
  },

  // 本局开局快照（gameStarted 时调用一次；新游戏重开也调用）
  snapshotDefaults() {
    _defaults.clear(); _dirty.clear();
    for (const g of PARAM_GROUPS) for (const p of g.params) {
      if (p.type === 'bool') ensure(p.key);
      const v = P.get(p.key);
      if (v !== undefined) _defaults.set(p.key, p.def !== undefined ? p.def : v);
      else if (p.def !== undefined) { P.set(p.key, p.def); _defaults.set(p.key, p.def); _dirty.delete(p.key); }
    }
  },

  applyPreset(presetId) {
    const ps = PRESETS.find(x => x.id === presetId);
    if (!ps) return;
    // 「平衡」= 全部回默认（其余预设按声明覆盖，未声明项不动）
    if (presetId === 'balanced') { P.resetAll(); }
    for (const [k, v] of Object.entries(ps.apply)) P.set(k, v);
  },

  exportJSON() {
    const out = { _format: 'fourrealms-params', version: 1, params: {} };
    for (const g of PARAM_GROUPS) for (const p of g.params) {
      out.params[p.key] = P.get(p.key);
    }
    return JSON.stringify(out, null, 2);
  },

  importJSON(text) {
    let data;
    try { data = JSON.parse(text); } catch { return { ok: false, error: 'JSON 解析失败' }; }
    const params = data.params || data;   // 兼容纯键值对象
    let applied = 0, skipped = [];
    for (const [k, v] of Object.entries(params)) {
      if (P.defOf(k) && P.set(k, v)) applied++;
      else skipped.push(k);
    }
    return { ok: true, applied, skipped };
  },

  onChange(fn) { listeners.add(fn); },
};
