// web.c — 網頁平台層的 C 部分
// 大部分網頁平台層是 JavaScript（main.js），
// 但核心要求的 platform_log、存檔、時鐘是 C 函式，所以在這裡轉交給 JavaScript。

#include "../../core/platform.h"

// 告訴編譯器：js_log 不在 C 裡，由 JavaScript 在載入 wasm 時提供
// （main.js 裡 imports.env.js_log）
__attribute__((import_module("env"), import_name("js_log")))
void js_log(const char *msg);

void platform_log(const char *msg)
{
    js_log(msg);
}

// 存檔：交給 JavaScript 存在瀏覽器裡（comet.js 的 js_save_read／js_save_write）
__attribute__((import_module("env"), import_name("js_save_read")))
int js_save_read(const char *game_id, int slot, unsigned char *buf, int cap);
__attribute__((import_module("env"), import_name("js_save_write")))
int js_save_write(const char *game_id, int slot, const unsigned char *data, int len);

int platform_save_read(const char *game_id, int slot, unsigned char *buf, int cap)
{
    return js_save_read(game_id, slot, buf, cap);
}

int platform_save_write(const char *game_id, int slot, const unsigned char *data, int len)
{
    return js_save_write(game_id, slot, data, len);
}

// 現實時鐘：JavaScript 回傳本地時間的秒數（comet.js 的 js_clock）。
// 用 double 而不是 int64_t：wasm 和 JavaScript 之間傳 64 位元整數要用 BigInt，比較麻煩；
// double 可以精確表示到 2^53，秒數用不完
__attribute__((import_module("env"), import_name("js_clock")))
double js_clock(void);

int64_t platform_clock(void)
{
    double t = js_clock();
    if (t < 0) return -1;
    return (int64_t)t;
}

// ============================================================
// Pico 實機模式（Studio）：用主機的方式載入遊戲
// ============================================================
// 主機上，遊戲的程式（Lua 位元組碼）、圖片、字型、凍結的表格都放在 Flash 的唯讀區，
// RAM 只留給執行時建立的表格（見 core/luarom.h）。網頁版平常是整個程式都建在 RAM 裡，
// 這時看 Lua 用了多少記憶體，會比主機多出整個程式的大小（Wildkin 約 1 MB），沒辦法和主機比。
// 所以 Pico 模式改成和 Mac 版 --rom 一樣：先編譯成位元組碼，再建進一塊「假的 Flash」，
// 這樣 Lua 的記憶體用量才會接近主機（wasm 和 Pico 都是 32 位元，指標一樣大，物件一樣大）。
//
// 假的 Flash 用 malloc 借一塊，大小和主機的保留區一樣：3 MB 扣掉開頭 4 KB 的安裝紀錄
// （platform/pico/romflash.c）。放不下就代表主機也放不下。
// 和 Mac 版不同的是：wasm 沒有 mprotect，寫到唯讀區不會當掉；但 Lua 那一側
// （凍結的表格不能寫、唯讀區的物件 GC 不碰）行為一樣。

#include <stdio.h>    // snprintf
#include <stdlib.h>
#include <string.h>
#include "lua.h"
#include "lauxlib.h"
#include "../../core/engine.h"
#include "../../core/gfx.h"
#include "../../core/luarom.h"
#include "../../core/script.h"

#define ROM_CAP (3 * 1024 * 1024 - 4096)

static char *rom_base = NULL;     // 假的 Flash（第一次用 Pico 模式時才借）
static size_t rom_used = 0;       // 用到哪裡
static const void *rom_root = NULL;

// 編譯出來的位元組碼先放在這裡（會自己長大的緩衝區），之後再一段一段讀進唯讀區
typedef struct { char *p; size_t len, cap; } Buf;

static int buf_write(void *ud, const void *data, size_t n)
{
    Buf *b = ud;
    if (b->len + n > b->cap) {
        // 不夠就加倍（每次只多一點的話，realloc 要搬很多次）
        size_t cap = b->cap ? b->cap * 2 : 64 * 1024;
        while (cap < b->len + n) cap *= 2;
        char *p = realloc(b->p, cap);
        if (p == NULL) return 1;
        b->p = p;
        b->cap = cap;
    }
    memcpy(b->p + b->len, data, n);
    b->len += n;
    return 0;
}

typedef struct { const char *p; size_t left; } BufReader;

static int buf_read(void *ud, void *dst, size_t n)
{
    BufReader *r = ud;
    if (n > r->left) return 1;
    memcpy(dst, r->p, n);
    r->p += n;
    r->left -= n;
    return 0;
}

// luarom_build 用的「依序寫入」和「讀回」：唯讀區其實就是一般記憶體，直接複製
static int rom_write(void *ud, size_t off, const void *data, size_t n)
{
    (void)ud;
    memcpy(rom_base + off, data, n);
    return 0;
}

static void rom_read(void *ud, size_t off, void *dst, size_t n)
{
    (void)ud;
    memcpy(dst, rom_base + off, n);
}

// 接在後面放（圖片、字型、凍結的表格）：位址先對齊 align，放不下回傳 NULL
static void *rom_append(const void *data, size_t len, size_t align)
{
    size_t at = (rom_used + align - 1) / align * align;
    if (at + len > ROM_CAP) return NULL;
    memcpy(rom_base + at, data, len);
    rom_used = at + len;
    return rom_base + at;
}

static const uint8_t *rom_store(const uint8_t *data, size_t len)
{
    return rom_append(data, len, 4);
}

// script_load 的 loader：程式已經在唯讀區，只要做一個閉包指向它
static int rom_loader(lua_State *L, void *ud)
{
    (void)ud;
    luarom_push_main(L, rom_root);
    return LUA_OK;
}

// 用主機的方式載入。回傳值和 engine_load 一樣（0 成功）；編譯失敗、唯讀區放不下回傳 1
int web_load_rom(const char *src, size_t len)
{
    char err[512];
    if (rom_base == NULL) {
        rom_base = malloc(ROM_CAP);
        if (rom_base == NULL) { platform_log("Pico 模式：記憶體不夠，借不到唯讀區"); return 1; }
    }
    // 舊遊戲的程式就在唯讀區裡：先把它關掉，才能從頭覆寫
    engine_unload();

    // 1. 編譯成位元組碼（語法錯誤在這裡發現）
    Buf code = { NULL, 0, 0 };
    lua_State *T = luaL_newstate();   // 暫時借用的 Lua 環境：編譯、建唯讀區都要一個
    if (T == NULL) { platform_log("Pico 模式：記憶體不夠"); return 1; }
    int r = luarom_compile(T, src, len, "=game", buf_write, &code, err, sizeof err);
    // 2. 一段一段建進唯讀區
    if (r == 0) {
        RomWriter w = { rom_base, ROM_CAP, 0, rom_write, rom_read, NULL };
        BufReader rd = { code.p, code.len };
        r = luarom_build(T, buf_read, &rd, &w, &rom_root, err, sizeof err);
        rom_used = w.used;
        if (r != 0) snprintf(err + strlen(err), sizeof err - strlen(err), "（Pico 的唯讀區 %d KB）", ROM_CAP / 1024);
    }
    lua_close(T);
    free(code.p);
    if (r != 0) {
        platform_log(err);
        return 1;
    }
    // 3. 告訴引擎：唯讀區在哪、怎麼載入、圖片和凍結的表格往哪放
    luarom_activate(rom_base, ROM_CAP);
    luarom_set_append(rom_append);
    gfx_set_rom_store(rom_store);
    script_set_loader(rom_loader, NULL);
    return engine_load(src, len);
}

// 回到一般載入方式（關掉 Pico 模式之後，下一次載入前呼叫）。
// 借來的唯讀區留著給 freeze() 用：luarom 已經記住它的範圍，換回 luarom 自己的那塊會出錯
void web_rom_off(void)
{
    script_set_loader(NULL, NULL);
    gfx_set_rom_store(NULL);
    rom_used = 0;   // 新遊戲凍結的表格從頭放（舊遊戲在 engine_load 時就關掉了）
}

// 唯讀區用了多少（bytes）：Studio 顯示「Flash xx / 3068 KB」
uint32_t web_rom_used(void) { return (uint32_t)rom_used; }
uint32_t web_rom_cap(void) { return ROM_CAP; }
