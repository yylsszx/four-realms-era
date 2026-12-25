// ═══════════════════════════════════════════════════════════
// main.js — 引导 / 固定时步主循环 / 回合编排 / 热键
// ═══════════════════════════════════════════════════════════
import { CONFIG, state, Bus, addEvent, U } from './core.js';
import { initSetup, startNewGame } from './setup.js';
import { initCamera, cam, cameraFrame, keyPan, zoomStep, fitWorld, worldToScreen } from './camera.js';
import { initRender, render, rebuildWorld } from './render.js';
import { initUI, uiTick, initChronicleFilter } from './ui.js';
import { initTools } from './tools.js';
import { initSaveLoad, autosaveTick } from './saveload.js';
import { civsEconomyTick, purgeDeleted, coloniesTick, figuresTick } from './civs.js';
import { loyaltyTick, fragmentationCheck, cultureTick } from './loyalty.js';
import { aiTick, brainStats, AI } from './ai.js';
import { Neural } from './ai_neural.js';
import { NameNeural } from './name_neural.js';
import { militaryTick, occupationTick, checkAnnexations } from './military.js';
import { armiesTick, initArmies } from './armies.js';
import { provincesTick, initProvinces, serializeProvinces, deserializeProvinces } from './provinces.js';
import { diplomacyTick, updateContacts } from './diplomacy.js';
import { pressureTick, techWaveTick, cycleTick, issueTick, memeticsTick, riftsTick, snapshotTick, randomEventsTick, dominanceTick } from './global.js';
import { wondersTick } from './wonders.js';
import { openWorkshop } from './workshop.js';
import { P } from './params.js';
import './nn_tactical.js';   // v6：军团战术神经网（自加载自校验，失败回落规则教师）
import { Wasm } from './wasm.js';   // v7：WASM 性能核心（失败自动 JS 引擎）

let $ = (id) => document.getElementById(id);
let lastFrame = 0, acc = 0, uiAcc = 0, fpsAcc = 0, fpsCount = 0;
let gameRunning = false;

// ─────────────────────────── 回合编排 ───────────────────────────
function doTick() {
  state.gameTime++;
  const t = state.gameTime;

  civsEconomyTick();         // 经济 / 民心 / 领袖 / CE
  loyaltyTick();             // 省份忠诚（轮转分块）
  aiTick();                  // 文明决策（错峰）
  armiesTick();              // v5 可视集团军（开关关闭时为空跑）
  militaryTick();            // 战争结算（预算限流）
  occupationTick();          // 占领阶段推进
  if (t % 10 === 0) provincesTick();   // v7 地方政府（州府治理）
  diplomacyTick();          // 关系漂移 / 条约 / 贸易
  coloniesTick();            // 殖民地补给
  figuresTick();             // 伟人

  if (t % 2 === 0) cultureTick();            // 文化渗透
  if (t % 5 === 0) wondersTick();            // 伟业工程（v4）
  if (t % 10 === 0) updateContacts();        // 接触探测
  if (t % 15 === 0) {                       // 分裂检查（错峰）
    for (const civ of state.civs) {
      if ((civ.id + t) % 15 === 0) fragmentationCheck(civ);
    }
  }
  if (t % 20 === 0) { checkAnnexations(); purgeDeleted(); }

  // 全球系统
  pressureTick();
  techWaveTick();
  cycleTick();
  issueTick();
  if (t % 2 === 0) memeticsTick();
  if (t % 5 === 0) riftsTick();
  snapshotTick();
  randomEventsTick();
  if (t % 45 === 0 || t % CONFIG.historyInterval === 0) dominanceTick();  // 史笔采样需每 60 回合触发（内部自幂等）
  autosaveTick();
}

// ─────────────────────────── 主循环 ───────────────────────────
function frame(ts) {
  requestAnimationFrame(frame);
  const dt = Math.min(100, ts - lastFrame);
  lastFrame = ts;

  // FPS
  fpsAcc += dt; fpsCount++;
  if (fpsAcc >= 500) {
    const fps = Math.round(1000 / (fpsAcc / fpsCount));
    const el = $('topFps');
    if (el) el.textContent = fps + ' fps';
    fpsAcc = 0; fpsCount = 0;
  }

  // 模拟（固定时步）
  if (gameRunning && !state.paused && state.speed > 0) {
    const tps = CONFIG.speeds[state.speed] || 10;
    acc += dt;
    const step = 1000 / tps;
    let steps = 0;
    while (acc >= step && steps < 6) {
      doTick();
      acc -= step;
      steps++;
      if (acc > step * 6) acc = 0; // 脱帧保护
    }
  }

  // 渲染
  cameraFrame(dt / 1000);
  if (gameRunning) render(dt);

  // UI 节流刷新
  uiAcc += dt;
  if (uiAcc >= 500) {
    uiAcc = 0;
    if (gameRunning) uiTick();
  }
}

// ─────────────────────────── 引导 ───────────────────────────
function boot() {
  const canvas = $('worldCanvas');
  const minimap = $('minimapCanvas');
  minimap.style.display = 'none';

  // 神经决策模型：异步加载（加载完成前 Q 表后端自然兜底）
  Neural.load().then(() => Bus.emit('aiBackend'));
  // v7 WASM 性能核心：异步加载（失败自动 JS 引擎）
  Wasm.load();
  // 神经国名引擎：异步加载（未就绪期间自动用旧词池）
  NameNeural.load().then(() => Bus.emit('nnNamingReady'));
  // v5 可视集团军：Bus 事件挂接（宣战动员/停战复员/灭国收兵）
  initArmies();
  initProvinces();   // v7 地方政府（Bus 挂接）
  // v5 创造工坊：开局页入口（boot 期即可用，无需先开局）
  $('setupWorkshopBtn').addEventListener('click', () => openWorkshop());

  initSetup((opts) => {
    startNewGame(opts);
    // v6：参数快照（本局默认基准——重置/导入导出的锚点）
    try { P.snapshotDefaults(); } catch (_) {}
    if (!gameRunning) {
      // 首次开局：初始化渲染与交互
      initRender(canvas, minimap);
      initCamera(canvas);
      initUI();
      initChronicleFilter();
      initTools();
      initSaveLoad();
      try { deserializeProvinces(null); } catch (_) {}   // v7：新档初始化 state.provinces
      gameRunning = true;
      // v6 性能模式偏好恢复
      try {
        const prefs = JSON.parse(localStorage.getItem('fourRealms_devPrefs') || '{}');
        if (prefs.perf) document.body.classList.add('perf');
      } catch (_) {}
    } else {
      // 重开新世界
      rebuildWorld();
      fitWorld(true);
      state.selectedCivId = null;
      Bus.emit('selectCiv', null);
    }
    $('gameSetup').style.display = 'none';
    $('minimapCanvas').style.display = 'block';
    fitWorld(true);
    addEvent('四界之门开启，诸族竞逐', '#d4a843', 'gold', true);
    requestAnimationFrame((ts) => { lastFrame = ts; });
  });

// 速度控制（v6：滑杆移至底部时间坞，逻辑不变）
  $('speedControl').addEventListener('input', (e) => {
    state.speed = +e.target.value;
    $('speedValue').textContent = state.speed;
  });
  $('pauseBtn').addEventListener('click', () => {
    state.paused = !state.paused;
    $('pauseBtn').textContent = state.paused ? '▶ 继续' : '⏸ 暂停';
    $('pauseBtn').classList.toggle('paused', state.paused);
  });
  $('pauseBtn').textContent = '⏸ 暂停';

  // 视角按钮
  $('zoomIn').addEventListener('click', () => zoomStep(1.35));
  $('zoomOut').addEventListener('click', () => zoomStep(1 / 1.35));
  $('moveUp').addEventListener('click', () => keyPan(0, 1));
  $('moveDown').addEventListener('click', () => keyPan(0, -1));
  $('moveLeft').addEventListener('click', () => keyPan(1, 0));
  $('moveRight').addEventListener('click', () => keyPan(-1, 0));
  $('fitViewBtn').addEventListener('click', () => fitWorld(false));

  // 热键
  window.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    switch (e.code) {
      case 'Space': e.preventDefault(); $('pauseBtn').click(); break;
      case 'ArrowUp': keyPan(0, 1); break;
      case 'ArrowDown': keyPan(0, -1); break;
      case 'ArrowLeft': keyPan(1, 0); break;
      case 'ArrowRight': keyPan(-1, 0); break;
      case 'Equal': case 'NumpadAdd': zoomStep(1.3); break;
      case 'Minus': case 'NumpadSubtract': zoomStep(1 / 1.3); break;
      case 'KeyF': fitWorld(false); break;
      case 'KeyH': $('toggleUI').click(); break;
      case 'KeyG': $('devModeBtn').click(); break;   // v6：天机阁热键
    }
  });

  requestAnimationFrame((ts) => { lastFrame = ts; requestAnimationFrame(frame); });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();

// 调试与自动化测试接口
window.__fourRealms = { state, CONFIG, Bus, cam, worldToScreen, brainStats, AI, Neural };


// 全局错误收集（便于排查，不阻塞）
window.addEventListener('error', (e) => {
  console.error('[四界纪元]', e.message, e.filename, e.lineno);
});
