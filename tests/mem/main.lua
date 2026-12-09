-- 記憶體上限測試（make check）：每幀多存一個 1 KB 的字串，
-- 用 --mem-limit 64 跑時，大約 60 幀內一定會用完、出錯 "not enough memory"；
-- 沒有上限時跑完 90 幀都不會出錯。
local keep = {}
function _update()
  keep[#keep + 1] = string.rep(string.char(65 + #keep % 26), 1024) .. #keep
  if frame() == 89 then print("MEM OK " .. #keep) end
end
function _draw()
  cls(1)
  rect(0, 0, #keep, 8, 7)
end
