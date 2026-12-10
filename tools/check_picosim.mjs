// check_picosim.mjs — 測試 Studio「Pico 實機模式」的時間模擬（platform/web/picosim.js）
// 不需要 wasm：用假的「每幀花多久」，檢查跳格的規則和主機主迴圈（platform/pico/main.c）一樣。
// 用法：node tools/check_picosim.mjs（make check 會跑）

import { createPicoPacer, PICO } from "../platform/web/picosim.js";

const problems = [];
// 不算主迴圈固定的工作，只看遊戲本身：比較好算
PICO.loopMs = 0;

// 每一幀：_update 花 upd、_draw 花 draw（單位：幀）。只更新不畫的幀只花 upd。
// 跑 n 個空白期，回傳 { logic, drawn, skipped, presented }
function simulate(upd, draw, n) {
    const pacer = createPicoPacer();
    let logic = 0, presented = 0;
    for (let v = 0; v < n; v++) {
        const shown = pacer.vblank((behind) => {
            logic += behind + 1;
            return (behind + 1) * upd + draw;
        });
        if (shown) presented++;
    }
    return { logic, drawn: pacer.stats.drawn, skipped: pacer.stats.skipped, presented };
}

// 1. 輕的遊戲（半幀）：每個空白期都跑一輪、每輪一幀，不跳格
{
    const r = simulate(0.1, 0.4, 600);
    if (r.logic !== 600 || r.skipped !== 0 || r.presented !== 600)
        problems.push(`半幀的遊戲應該每秒 60 幀、不跳格：${JSON.stringify(r)}`);
}
// 2. 一幀 1.5 倍（大部分花在畫）：邏輯還是每秒約 60 次（補幀），畫出來的少於 60
{
    const r = simulate(0.2, 1.3, 600);
    if (Math.abs(r.logic - 600) > 3) problems.push(`1.5 倍的遊戲邏輯應該維持每秒 60 次：${JSON.stringify(r)}`);
    if (!(r.drawn < 600 && r.skipped > 0)) problems.push(`1.5 倍的遊戲應該跳格：${JSON.stringify(r)}`);
}
// 3. 太重（_update 就要 2 倍）：補幀也追不上，最多補 3 幀，所以邏輯變慢（遊戲整個變慢，主機上也是）
{
    const r = simulate(2, 1, 600);
    if (!(r.logic < 300)) problems.push(`5 倍的遊戲邏輯應該變慢（最多補 3 幀）：${JSON.stringify(r)}`);
    if (r.skipped > r.drawn * PICO.maxBehind) problems.push(`一輪補幀不能超過 ${PICO.maxBehind}：${JSON.stringify(r)}`);
}
// 4. 一幀只超過一點點（1.01 倍）：主機已經錯過空白期就不等、直接接著跑下一輪（main.c 的 while 迴圈），
//    所以不會掉到每秒 30 張，而是大約每 100 幀才跳 1 幀
{
    const r = simulate(0.01, 1, 600);
    if (!(r.drawn > 580 && r.skipped >= 1 && r.skipped <= 10))
        problems.push(`1.01 倍的遊戲應該大約每 100 幀跳 1 幀：${JSON.stringify(r)}`);
}

if (problems.length) {
    console.log("Pico 模擬：有問題");
    for (const p of problems) console.log("  - " + p);
    process.exit(1);
}
console.log("Pico 模擬：跳格規則正確");
