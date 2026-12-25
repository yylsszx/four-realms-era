// ═══════════════════════════════════════════════════════════
// wasm_core — 四界纪元 v7 WASM 性能核心（统一 BFS 寻路引擎）
//
// 语义与 js/armies.js 的 bfs() 完全一致：
//   可通行 = 非水 且 (owner == 0 | owner == civ | civ 与 owner 交战)
//   四邻扩展（曼哈顿），max_steps 截断
// 返回 dist/prev 视图（JS 端直接读线性内存）。
//
// civ id 压缩：JS 端把活跃文明 id 映射为 slot（1..63），owner 数组存 slot。
//   → warMask 固定 64×64 静态矩阵。
//
// 构建：cargo build --release --target wasm32-unknown-unknown
//   产物 target/wasm32-unknown-unknown/release/wasm_core.wasm → wasm/wasm_core.wasm
// ═══════════════════════════════════════════════════════════
#![allow(static_mut_refs)]

const MAX_N: usize = 262_144;   // 256K 格上限（1600×1000 世界 ≈ 11K 格，余量充足）
const MAX_SLOTS: usize = 64;

// ── 静态工作区（BSS，不占产物体积）──
static mut OWNER: [u8; MAX_N] = [0; MAX_N];       // slot id（0 = 无主）
static mut WATER: [u8; MAX_N] = [0; MAX_N];
static mut WAR: [u8; MAX_SLOTS * MAX_SLOTS] = [0; MAX_SLOTS * MAX_SLOTS];
static mut DIST: [i32; MAX_N] = [0; MAX_N];
static mut PREV: [i32; MAX_N] = [0; MAX_N];
static mut QUEUE: [u32; MAX_N] = [0; MAX_N];
static mut N: usize = 0;
static mut COLS: u32 = 0;
static mut INITED: bool = false;

#[no_mangle]
pub unsafe extern "C" fn fr_owner_ptr() -> *mut u8 { OWNER.as_mut_ptr() }
#[no_mangle]
pub unsafe extern "C" fn fr_water_ptr() -> *mut u8 { WATER.as_mut_ptr() }
#[no_mangle]
pub unsafe extern "C" fn fr_war_ptr() -> *mut u8 { WAR.as_mut_ptr() }
#[no_mangle]
pub unsafe extern "C" fn fr_dist_ptr() -> *const i32 { DIST.as_ptr() }
#[no_mangle]
pub unsafe extern "C" fn fr_prev_ptr() -> *const i32 { PREV.as_ptr() }

/// 世界尺寸初始化（返回 1 成功 / 0 超容量）
#[no_mangle]
pub unsafe extern "C" fn fr_setup(n: u32, cols: u32, rows: u32) -> u32 {
    if n as usize > MAX_N || cols.checked_mul(rows) != Some(n) { return 0; }
    N = n as usize;
    COLS = cols;
    for i in 0..N {
        DIST[i] = -1;
        PREV[i] = -1;
    }
    INITED = true;
    1
}

/// BFS 主入口：start/civ 均为 slot id（civ=0 视为无主通行方——JS 不应这样调用）
/// mode 0 = 无主+本国+交战；mode 1 = 仅本国（溃退寻路语义）
/// 返回本次访问的节点数；返回 0 表示参数错误。
#[no_mangle]
pub unsafe extern "C" fn fr_bfs(start: u32, civ: u32, max_steps: u32, mode: u32) -> u32 {
    if !INITED { return 0; }
    if start as usize >= N || civ as usize >= MAX_SLOTS { return 0; }
    let n = N;
    let cols = COLS as usize;
    // 重置工作区（fill 亚微秒级；不用队列脏标记，保持代码直白）
    DIST[0..n].fill(-1);
    PREV[0..n].fill(-1);
    let start = start as usize;
    let civ = civ as usize;
    let max_steps = max_steps as i32;
    let home_only = mode == 1;

    let mut head = 0usize;
    let mut tail = 0usize;
    QUEUE[tail] = start as u32;
    tail += 1;
    DIST[start] = 0;

    let war_base = WAR.as_ptr().add(civ * MAX_SLOTS);
    let owner = OWNER.as_ptr();
    let water = WATER.as_ptr();

    while head < tail {
        let cur = QUEUE[head] as usize;
        head += 1;
        let cd = DIST[cur];
        if cd >= max_steps { continue; }
        let cx = cur % cols;
        let cy = cur / cols;
        // 左
        if cx > 0 {
            let nb = cur - 1;
            if DIST[nb] < 0 {
                let o = *owner.add(nb) as usize;
                let ok = *water.add(nb) == 0 && if home_only { o == civ } else { o == 0 || o == civ || *war_base.add(o) != 0 };
                if ok {
                    DIST[nb] = cd + 1;
                    PREV[nb] = cur as i32;
                    QUEUE[tail] = nb as u32;
                    tail += 1;
                }
            }
        }
        // 右
        if cx + 1 < cols {
            let nb = cur + 1;
            if DIST[nb] < 0 {
                let o = *owner.add(nb) as usize;
                let ok = *water.add(nb) == 0 && if home_only { o == civ } else { o == 0 || o == civ || *war_base.add(o) != 0 };
                if ok {
                    DIST[nb] = cd + 1;
                    PREV[nb] = cur as i32;
                    QUEUE[tail] = nb as u32;
                    tail += 1;
                }
            }
        }
        // 上
        if cy > 0 {
            let nb = cur - cols;
            if DIST[nb] < 0 {
                let o = *owner.add(nb) as usize;
                let ok = *water.add(nb) == 0 && if home_only { o == civ } else { o == 0 || o == civ || *war_base.add(o) != 0 };
                if ok {
                    DIST[nb] = cd + 1;
                    PREV[nb] = cur as i32;
                    QUEUE[tail] = nb as u32;
                    tail += 1;
                }
            }
        }
        // 下
        if cy + 1 < (N / cols) {
            let nb = cur + cols;
            if DIST[nb] < 0 {
                let o = *owner.add(nb) as usize;
                let ok = *water.add(nb) == 0 && if home_only { o == civ } else { o == 0 || o == civ || *war_base.add(o) != 0 };
                if ok {
                    DIST[nb] = cd + 1;
                    PREV[nb] = cur as i32;
                    QUEUE[tail] = nb as u32;
                    tail += 1;
                }
            }
        }
    }
    tail as u32
}

/// 产物版本戳（奇偶校验用）
#[no_mangle]
pub extern "C" fn fr_version() -> u32 { 7 }
