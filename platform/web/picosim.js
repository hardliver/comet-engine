// picosim.js — Studio 的「Pico 實機模式」：在網頁上模擬 Nova One 主機（Pico 2 W）跑起來的樣子
//
// 電腦比 Pico 快幾十倍，網頁上一幀不管多重都跑得完。主機不是：一幀超過 1/60 秒，
// 畫面就會「跳格」（見 platform/pico/main.c 的主迴圈）。這個檔案用每一幀的「預估 CPU 週期」
// （引擎的運算預算，core/engine.h）算出主機要花多久，照主機主迴圈的規則決定：
//   - 這一次 HDMI 空白期，主機有沒有空跑下一輪
//   - 落後了幾幀，要先「只更新不畫」補幾次（最多 3 次）
//   - 畫面什麼時候才換成新的那一張
// 遊戲邏輯的結果不受影響（主機也一樣：跳格只是少畫幾張，_update 照樣每秒 60 次），只是看起來和主機一樣卡。
//
// 這裡只放「時間怎麼算」，不碰引擎、不碰畫面，所以可以單獨測試（tools/check_picosim.mjs）。

// ---- 主機的數字 ----
// 會變的數字集中在這裡；實機重新量過之後改這裡就好
export const PICO = {
    // CPU 144 MHz ÷ 60 = 一幀 2,400,000 週期（core/engine.h 的 L1_CYCLES_PER_FRAME）。
    // 引擎回報的 load 是「千分比」：1000 = 剛好用完一幀
    // 校正倍數：預估的週期 × 這個數字 = 實機的週期。目前沒有優化後的實機數字，先用 1。
    // （2026-10-24 優化前量過一次：地圖畫面預估 87%、實機約 230%，約 2.6 倍；之後放 RAM、加快 sspr，差距縮小多少還沒量）
    cpuScale: 1,
    // 聲音合成：每一幀約 0.9 ms（路線圖 1-3 實測），引擎的預算沒算到這部分
    audioMs: 0.9,
    // 主迴圈每一輪固定的工作：把畫面複製給 HDMI（76 KB，約 0.5 ms）＋ Flash 快取巡邏（約 0.3 ms）
    loopMs: 0.8,
    // 最多補幾幀（main.c 的 behind > 3 就算了）
    maxBehind: 3,
    // Lua 能用的 RAM（KB）：實機可用堆積約 233 KB（路線圖「記憶體預算」），
    // 扣掉 C 那邊（地圖寫入時複製、聲音、malloc 本身的額外空間）估 33 KB。實機看狀態列的 HEAP 再校正
    luaLimitKB: 200,
    // 垃圾回收門檻：和主機一樣 110%（platform/pico/CMakeLists.txt 的 COMET_GC_PAUSE）
    gcPause: 110,
};

const FRAME_MS = 1000 / 60;

// 一幀（engine.frame() 一次）在主機上要花幾「幀的時間」（1 = 1/60 秒）
export function frameCost(load) {
    return (load / 1000) * PICO.cpuScale + PICO.audioMs / FRAME_MS;
}

// 主機主迴圈的模擬。時間的單位是「幀」（1/60 秒），HDMI 的空白期發生在整數時間 0、1、2…
//
// 主機的主迴圈（簡化）：
//   while (true) {
//       等到 video_frame_count() 和 last 不一樣     ← 已經過了就不用等
//       last = video_frame_count()
//       把上一輪畫好的畫面交給 HDMI                 ← 這時候畫面才換
//       behind = 這次和上次跑遊戲之間多過了幾個空白期（最多 3）
//       只更新不畫 behind 次，再完整跑一幀          ← 花掉 cost 的時間
//   }
//
// 用法：真實時間每過 1/60 秒呼叫一次 vblank(runRound)。
// runRound(behind) 要跑「behind 次只更新 + 1 次完整的一幀」，回傳花了幾幀的時間（用 frameCost 加起來）。
// vblank 回傳這一次主機有沒有交出新畫面（true = 要換成新的那一張）
export function createPicoPacer() {
    let now = 0;        // 現在是第幾個空白期（真實時間）
    let t = 0;          // 主機的 CPU 忙到什麼時候（虛擬時間，可以有小數）
    let last = 0;       // 主迴圈上一輪看到的空白期編號（main.c 的 last）
    let logicVb = -1;   // 上一輪跑遊戲時的空白期編號（main.c 的 logic_vb；-1 = 還沒跑過）
    const stats = { drawn: 0, skipped: 0 };   // 畫出幾幀、跳過（只更新不畫）幾幀

    function vblank(runRound) {
        now += 1;
        let presented = false;
        while (true) {
            // 這一輪什麼時候開始：CPU 忙完的時候；那時還在同一個空白期的話，要等到下一個
            const start = Math.floor(t) === last ? last + 1 : t;
            if (start > now) break;   // 還沒到：下一次 vblank 再說
            last = Math.floor(start);
            presented = true;         // 上一輪畫好的畫面交出去
            let behind = logicVb < 0 ? 0 : last - logicVb - 1;
            if (behind < 0) behind = 0;
            if (behind > PICO.maxBehind) behind = PICO.maxBehind;
            logicVb = last;
            const cost = runRound(behind) + PICO.loopMs / FRAME_MS;
            stats.drawn += 1;
            stats.skipped += behind;
            t = start + cost;
        }
        return presented;
    }

    // 暫停、重新開始時：當作主機剛開機，不要把暫停的時間當成落後一大堆
    function reset() {
        now = 0; t = 0; last = 0; logicVb = -1;
    }

    return { vblank, reset, stats };
}
