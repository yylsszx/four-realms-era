# v7「州府经纬 · 兵符拓疆」设计书

> 本轮四大主题：军团前置定律（扩张须军队到位+军团战斗决出占领）、地方政府系统（州府制）、
> Rust/WASM 性能核心、军团战术神经网 v2。基调：**要稳，要精细，不求快。**

## 基线（2026-12-26 实测，headless 2500 回合 / 10 文明 / 1600×1000）

| 阶段 | 耗时占比 | 说明 |
| --- | --- | --- |
| coloniesTick | **80.7%**（2.5ms/回合） | 34 殖民地 × 每 checkInterval 各跑 90 层 BFS（Set+数组，目标不可达时跑满全程） |
| armiesTick | 8.3% | 45 军峰值，computePath 每 BFS 分配 Int16Array+Int32Array |
| economy/ai/loyalty | ~8% | 正常 |

**总 3.04 ms/turn → 目标 ≤1.0 ms/turn**（JS 修复 + WASM）。

---

## 一、军团前置定律（扩张必须军团到位）

### 1.1 开拓型扩张（`attemptExpansion` 改造）

现状：选中无主格直接 `setOwner`，军队不参与。
新（`state.armySystem.enabled` 时）：

1. 选中目标格 `best` 后不直接易帜；若本方军团距 `best` ≤2 格 → 军团护垦，立即拓殖（旧速度）。
2. 否则发起**拓殖远征**：从「非作战、非玩家锁定」的军团中选距目标最近者 → 任务转 `colonize`，
   `target=best`，BFS 行军。无军团可派 → 扩张失败（欲望不消耗，军团稀缺成为扩张瓶颈）。
3. `colonize` 任务执行：军团抵近（≤1 格）→ 停留 `settleTurns`（默认 10）回合屯垦
   （`army._settle` 进度）→ 完成后 `setOwner(best)` + 播报 + 任务转 `defend`。
   屯垦期间可被野战袭击（会战规则不变）。
4. 军队系统关闭时保留旧行为（向后兼容，开关即回退）。

### 1.2 战争型扩张（占格必须军团在场）

现状：军队层推进/围攻走 `resolveAttack`（军团在场），但抽象引擎 `militaryTick` 兜底也能占格。
新（`state.armySystem.enabled` 时）：

1. `resolveAttack` 增加**在场检查**：目标格 3×3 邻域内无攻方军团 → 拒绝占格。
2. 抽象引擎（无野战军的战争）改为**消耗对峙**：不占格，仅小幅军力磨损与战果分波动，
   播报「两军对峙，斥候交锋」。跨海/不可达战争不再凭空丢地。
3. 军队系统关闭时抽象引擎恢复旧行为。

### 1.3 守军驱逐定律（军与军决出土地）

现状：军团野战只互掉兵力，守方军团永不「让出」格子；攻方对守军所在格可直接概率占格。
新：

1. `pickSiegeTarget` 跳过**有守方军团驻守**（目标格或其 3×3 内）的格子（contested 格）。
2. 推进军团贴近守军 → 每回合 `fieldBattle`（连续会战），直到一方：
   - 兵力 < 峰值×0.35 或士气 < 0.3 → **败逃**（`mission=retreat`，向本土撤，沿途被追击加损）
   - 兵力 ≤6 → **全灭**（解散）
3. 守军败逃/全灭后，该格**敞开**：攻方军团（在场）获得 `breakthrough` 占领窗口 → `resolveAttack` 占领。
4. 败逃军撤回首都/本格失守；追击战：胜方 advance 至败退军同格 → 额外 20% 损耗。
5. 播报：「X军 击破 Y军于Z，敌军溃逃」「X军 全歼 Y军」「X军 屯垦拓土于Y」。

### 1.4 参数（天机阁·军团页）

`colonizeTurns`（屯垦回合 4-30）、`contestedCheck`（守军判定半径 1-2）、
`pursueBonus`（追击损耗 0-0.5）、`abstractAttrition`（对峙磨损 0-1）。

---

## 二、地方政府系统（州府制）

### 2.1 数据结构

```js
state.provinces = [{
  id, civ, name, seat,          // 州府格
  cells: Set,                    // 格集合（另有 grid.province Int32Array 快查）
  governor: { name, admin, loyalty, born },   // 总督（民政/军政能力、忠诚）
  autonomy,                      // 自治度 0..1（= f(距首都, 中央集权)）
  taxRate,                       // 上缴率
  militia,                       // 民兵组织度 0..1
  unrest,                        // 骚乱 0..1
  founded,
}]
state.grid.province = Int32Array(n)   // 格 → 州 id（0=无州/京畿）
```

### 2.2 建州与维护

- 触发：领土 ≥14 格起自动建州；每州目标 8-20 格（连通分块：从最远未编州格 BFS）。
- 京畿（首都周围）不设州（中央直辖）。
- 增量：新占格并入相邻州或建新州；失格即从州移除；州空 → 撤销。
- 每 400 回合全量重划一次（防碎片）；州数上限 = `maxProvinces`（默认 6/civ，天机阁可调）。
- 州名：神经国名引擎生成（复用 name_neural，无则词池）。

### 2.3 治理

- **中央集权度** `centralization`（天机阁全局 0-1， ideology 偏移）：
  高集权 → 税率+、远州忠诚-（距离惩罚放大）；低集权 → 税-、忠诚+、州叛乱基率+。
- **总督**：admin 能力给州产出 ±15%；忠诚 <0.35 且州 unrest 高 → 州级叛乱（整州独立成国）。
- **民兵**：和平期治安（州内格忠诚恢复 +，叛乱概率-，弱于军团）；战时给守方微弱防御加成。
- **税**：州格产出 × (1 - autonomy×0.3) 归中央；留成养民兵与总督。
- 军管期格（occPhase>0）不属于任何州，归化后并入。

### 2.4 与忠诚/维稳联动（loyalty.js）

- `updateCellLoyalty` 距离项改为 `max(首都距离, 州府距离×0.6)`（地方治理缓冲）；
- 州民兵 >0.6 → 州内格忠诚 +0.002/回合；suppress 军团驻州 → 州 unrest -0.02/回合。
- 州平均忠诚 <0.30 → 州级叛乱（比 borderRebellion 结构化：整州独立，州府变首都）；
  <0.18 → 总督携州独立（大事件）。

### 2.5 渲染/UI

- 州府小城图标（⌂ 金圈）；州界虚线（显示选项，默认关）。
- 文明面板「疆域」页：州列表（名/督/自治/税/民兵/骚乱）。
- 天机阁「经纬阁」页：中央集权、建州阈值、州上限、总督俸禄、民兵强度、州叛乱基率。

---

## 三、性能重构

### 3.1 JS 层（先行，独立生效）

- coloniesTick：每文明每 checkInterval **一次 BFS、全部殖民地共享 dist**；
  Set+数组 → typed array 环形队列。预计 coloniesTick -85%。

### 3.2 Rust/WASM 核心（`rust-core/` → `wasm/wasm_core.wasm` + `js/wasm.js`）

范围（纯计算、typed array 边界、每回合一次批量调用）：
1. `bfs_batch`：军团寻路批量（passable 规则同 `passableFor`，每军团一次 BFS →
   多军团共享「同 civ+同 passable 域」的结果缓存；上限 90 步）。
2. `cell_scan`：忠诚/占领格子循环（O(n) 扫描，typed array 进出）。
3. `province_rebuild`：州全量重划的连通分块。
4. `colony_supply_batch`：殖民地补给 BFS 批量（3.1 的 WASM 版）。

接口：JS 每回合上传 grid 快照（owner/terrain/loyalty/occPhase）一次 → WASM 计算 →
回写结果数组。加载失败/未编译 → **逐函数 JS fallback**（feature detect，行为零差异）。
构建：`cargo build --target wasm32-unknown-unknown --release` + 手写 ~120 行绑定（零依赖）。
预算：wasm <60KB。校验：`training/test_wasm_parity.mjs`（JS↔WASM 同输入同输出）。

### 3.3 渲染层（浏览器）

- 军团药丸已批量（v5.1）；检查主渲染视口裁剪与脏区。

---

## 四、军团战术网 v2（fourrealms_tactical_v2）

痛点：BC 学简单教师（上限=教师）；argmax 全军趋同；分布窄。
方案（训练链路不变，三处升级）：

1. **教师 v2**（armies.js `teacherDecide` 重写）：
   - 三维评估：威胁（敌军 size/morale/exp/距离）× 价值（目标格 fertility/战略位）× 补给（距本土）。
   - 协同：附近友军 ≥2 且敌弱 → 集群推进；孤立军 → 收缩。
   - 预期战损不利时先撤（不等 rout 阈值）；warScore 领先且敌都暴露 → siege 优先。
   - 带参扰动采集（不同 `fieldDmg/routRatio` 教师）→ 分布更宽。
2. **推理混合仲裁**（运行时）：NN 输出 top-3 概率动作 → 每候选跑一步前瞻规则评分
   → `score = prob^0.6 × ruleScore` 取最高。消除 NN 低级错误，保留 NN 多样性。
3. **重训 v2**：教师 v2 采集 8 局 × 4000 回合（seed/世界/参数扰动）→ 12 epochs →
   奇偶校验 → 浏览器加载。`decideEvery` 4→3。

模型结构不变（36→128→128→96→8 SiLU MLP，参数量不变推理成本不变）。

---

## 五、天机阁接入

- 军团页：1.4 参数。
- 经纬阁（地方政府页）：2.5 参数。
- 性能页：WASM 状态/开关、性能模式。
- 存档兼容：v6 档读入 → 州按缺省自动重建；armies 新字段缺省回退。

## 六、验收清单（全部通过 2026-12-26）

- [x] 无头回归 2500 回合 × 3 seed（军队开/关）：数值卫生零 NaN，州 19-32，拓殖/驱逐/州叛乱运转
- [x] `test_v7.mjs`：无军团不占格 / 拓殖三态调度 / colonize 全流程（行军→屯垦→易帜）/ 守军驱逐判定
- [x] `test_wasm_parity.mjs`：WASM↔JS 逐格 dist/prev 一致（104,400 格点）· 单次 BFS 4.9×
- [x] `test_tactical_parity.mjs`：战术网 v2 JS 推理奇偶 1.23e-5
- [x] `test_save_v5.mjs`：v4 旧档读入兼容（无 armies/provinces → 重建）；`test_armies.mjs` 双模式回归
- [x] 浏览器实测：四模型全加载（tactical_v2 / policy_v4 / WASM v7 / name_v1）零报错
- [x] VLM 视觉审查：领土/地形/星徽/战旗/州府金环全部正常，无黑块/错位/溢出
- [x] 性能：3.04 → 0.93 ms/turn（10 文明 1600×1000，3.3×）
