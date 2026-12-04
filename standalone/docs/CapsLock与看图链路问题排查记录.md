# CapsLock 与看图链路问题排查记录

> 日期：2026-12-04　｜　项目：独立版 2.0.0（`standalone/`，DSH 游戏助理）
> 对应提交：`03d1145`（**本地提交，未 push / 未打包**）
> 关联备忘录：`本地实测问题备忘录.md` 第 22 节
> 现象来源：2026-12-03 晚间真机复测

---

## 一、一句话结论

三个现象、三个独立根因，但**没有一个是「模型不支持看图」，也没有一个是「用户操作不对」**：

| 现象 | 根因 | 性质 |
|---|---|---|
| 软件一打开，大写锁定再也切不回来 | `CallNextHookEx` 的参数位置传错，下游收到畸形事件，系统收不到一次完整的 CapsLock 按下 | 代码 bug，且**旧单测断言的正是这个错误行为**，等于把 bug 焊死在测试里 |
| 打字问答，模型说看不到屏幕 | `openTypeAsk()` 先 `focus()` 抢焦点、后预取，而预取第一步的前台断言必然失败 | **100% 必然失败的竞态**，与用户操作无关 |
| 语音问答，模型说看不到屏幕 | 前台窗口被助理自己占了，`isOwnProcess` 判定为真后直接放弃截图；而这条降级提示**在主进程里没有任何监听者** | 策略错误 + 反馈缺失，双重失灵 |

---

## 二、现象与排查时间线

| 阶段 | 做了什么 | 得到什么 |
|---|---|---|
| 记录 | 老大反馈三条现象，当时只写进备忘录第 22 节，没动代码 | 记下了三个怀疑方向：状态卡死 / 回放无效 / 前台被自己占了 |
| 排除版本 | 查老大昨晚的真实日志 | `llm/request_ok {"imageBytes":140149,"streamed":true}` —— **数字型 imageBytes + streamed** 这两个指纹只有 `66ea5d4` 之后的代码才有（旧代码记的是 Buffer 对象，日志行长这样：`{"0":255,"1":216,...}`）。确认跑的是新代码，**不是版本没对上** |
| 排除配置 | 读磁盘 `config.json` + 过一遍 `validateConfig` + 写探针 | `api.vision = true`，三处一致；截图逻辑确实会被执行 |
| 排除代码逻辑 | 写 `probe-voice-path.mjs`，用真实配置 + 真实 `CaptureService` + 真实 `AskService`（只把 LLM 换成假的）跑一次语音问答 | **普通 Node 进程下同一条路径完全正常**：`capture/captured bytes=111985`、`isOwnProcess=false`、总耗时 1544ms。→ 问题不在代码分支本身，在 Electron 环境 / 焦点状态 |
| 抓日志 | 解析昨晚 app.log 的完整时间线 | 两次 `capture/type_prefetch_failed {"error":"捕获期间前台窗口已变化，已丢弃本轮画面"}`，紧跟两次 `llm/request_ok imageBytes: 0` |
| 抓矛盾 | 语音路径 transcript→request 只隔 75ms | 装不下一次前台查询（实测 203ms），一度得出「根本没进截图分支」的结论 —— **这个结论是错的**，见 3.4 |
| 隔离实验 | `hwnd_owner.cjs`：Electron 环境下测前台窗口的 pid 归属 | 主进程 pid=29672、**前台窗口 pid=29672**、hwnd=460258 == `BrowserWindow.getNativeWindowHandle()` → **Electron 的原生 HWND 归主进程**，判定本身是对的 |
| 定位 | 逐条比对「有 request_ok + imageBytes=0 + 无 ask_capture_failed」三个条件 | 只有 `isOwnProcess===true` 分支能同时满足 → **语音路径是前台被助理自己占了** |
| 修复 | 改 5 个源文件 + 3 个诊断脚本 | 见第五节 |
| 验收 | 真实 Electron + 真实 DeepSeek 跑 `scripts/e2e-vision.mjs` | 打字 `imageBytes=83141`、语音 `97181`、前台为助理窗口 `113787`；`type_prefetch_failed` 不再出现 |

---

## 三、证据链

### 3.1 先排除三件事（别一上来就改代码）

老大反馈「模型看不到屏幕」时，最容易犯的错是直接去调模型或提示词。这次先排掉了三个方向，因为它们**各自都能单独解释全部现象**：

1. **跑的是不是新代码** —— 用日志里的指纹判定（数字型 `imageBytes` + `streamed`）。本轮只本地 commit、没 push、没打包、没重新安装，本来「版本没对上」是完全合理的怀疑。
2. **配置是不是把 vision 关了** —— `ask.mjs` 整段截图逻辑挂在 `if (!shot && cfg.api.vision && mode !== 'auto')` 下，关掉就永远纯文字。磁盘值、归一化逻辑、探针三处对齐才敢下结论。
3. **代码分支本身是不是错的** —— 探针在普通 Node 进程里跑通了同一条路径。如果这里也失败，那就是代码写错了，跟 Electron 无关。

排除完这三个，范围才缩到「Electron 环境下前台窗口是谁」这一个问题上。

### 3.2 CapsLock：一次注入的对照实验

先确认「注入 CapsLock 能不能切换大写锁定状态」这个前提本身成立：

```
初始状态: 0
点按一次后: 1
再点一次后: 0
```

（`scripts/caps_input.py tap` / `state`）

**结论**：40 字节 `INPUT` 结构体在本机有效，注入 CapsLock 确实会翻转大写锁定 → 因此钩子里的回放逻辑（已单测覆盖）在真机上**确实能切**。这把「注入机制不行」这条可能直接排除。

### 3.3 打字：日志里那两条 `type_prefetch_failed`

```
15:42:34  capture/type_prefetch_failed {"error":"捕获期间前台窗口已变化，已丢弃本轮画面"}
15:42:34  llm/request_ok {"imageBytes":0,...}
15:42:53  capture/type_prefetch_failed {"error":"捕获期间前台窗口已变化，已丢弃本轮画面"}
15:42:53  llm/request_ok {"imageBytes":0,...}
```

**两次必现，且错误信息完全一致** —— 这不是偶发竞态，是**每次都失败**。对应代码路径：

```js
// 旧 openTypeAsk()
overlayWindow.focus();          // ① 先抢焦点，前台变成小窗自己
...
startTypeShot(target);          // ② 后预取
  → prefetchForeground(meta)
    → await this.assertForeground(m.hwnd, m.rect)   // ③ 重新查一次前台
       此时前台已是小窗自己 → now.isOwnProcess / hwnd 不匹配 → 抛错
```

`assertForeground` 里 `now.isOwnProcess` 这一项是**致命的**：它不是「窗口变了」，而是「前台变成了我自己」。这个断言在「抢焦点之后立刻预取」的顺序下，**没有任何一种用户操作能让它通过**。

### 3.4 语音：一个 75ms 的时间线陷阱

语音路径的日志时间线是：

```
15:37:59  voice_worker transcript_ready characters:14 durationSec:1.734
15:38:00  llm/request_ok {"imageBytes":0, "ms":702}
```

`ms` 是 fetch 到流结束，往回推 fetch 起始于 `15:37:59.770`，而 transcript 日志写在 `15:37:59.695` —— 中间只有 **75ms**。

而 `fgMeta()`（Python ctypes 冷启动）实测 **185ms**、热态 **203ms**。

> ⚠️ **75ms 装不下任何一次前台查询。** 一度据此断定「语音路径根本没进截图分支」——**这个结论是错的。**

错在哪：**日志的写入顺序 ≠ 事件发生的顺序**。`voice_worker.py` 第 730 行**先发** `voice.transcript` 消息，第 733 行**才写** `transcript_ready` 日志。截图分支是有时间执行的。

真相是：截图代码执行了，但在中途某处提前返回，**且没有产生任何错误日志**。能同时满足「有 request_ok」「imageBytes=0」「无 ask_capture_failed」的分支只有一个 —— `isOwnProcess === true` 时的直接跳过。

对照组佐证：**剪贴板路径（23:34）成功了**（`imageBytes=140149`），它走的是**同一段 else 分支**。唯一区别就是前台窗口是谁：剪贴板时前台是游戏/浏览器，语音时前台变成了助理自己的窗口。

### 3.5 平台事实：Electron 的窗口到底归谁

`isOwnProcess` 的判定是 `pid === ownPid`（`ownPid` = Electron 主进程 pid）。这是否可靠，直接决定「前台是不是我自己」判得准不准。实测（`scripts/check-window-owner.cjs`）：

```
主进程 pid = 29672      渲染进程 pid = 34844
前台窗口 pid = 29672   ← 就是主进程
前台 hwnd = 460258  ==  BrowserWindow.getNativeWindowHandle()
```

**Electron 的 BrowserWindow 原生 HWND 归【主进程】所有**，渲染进程只是把合成好的帧发给主进程。

→ 判定逻辑**本身是对的**。错的不是判定，是「一旦判定为是自己就放弃截图」这个**策略**。

---

## 四、根因分析

### 4.1 CapsLock：参数位置传错，导致系统收不到完整按键

`CallNextHookEx` 的签名是 `(hhk, nCode, wParam, lParam)`。旧代码：

```python
self._user32.CallNextHookEx(self._hook, down_message, 0, ctypes.addressof(replayed))
#                        ↑hhk        ↑nCode     ↑wParam
#                        自己的句柄   消息类型❌   0 ❌
```

正确应该是 `nCode = HC_ACTION(0)`、`wParam = 消息类型`。

旧代码把**消息类型塞进了 nCode**、把 **wParam 写成 0**。下游钩子拿到的是 `nCode=WM_KEYDOWN(0x0100)` / `wParam=0` 的畸形事件 —— 由于 `nCode != HC_ACTION`，下游（含系统自身的 CapsLock 处理链）**根本不处理这个事件**。

**结果**：系统永远收不到一次完整的 CapsLock 按下 → 大写锁定状态永远不会变 → 「软件一打开就再也切不回来」。

另外两处旧代码问题：

- `lParam` 指向回调内的临时对象 `replayed`，**回调一返回就失效**（同步调用下来得及，但这是脆弱写法）；
- `_caps_down` 卡死：`if self._caps_down: return "swallow"` —— 若某次 up 被别的软件先吞掉，`_caps_down` 永远为 True，此后每次 down 都被当成「自动重复」吞掉 → CapsLock 彻底没反应。

> ⚠️ **旧单测 `test_short_caps_tap_is_replayed_without_ptt` 断言的正是这个错误行为**（断言 `CallNextHookEx` 以 `(hook, down_message, 0, lparam)` 被调用）。测试全绿，功能却是坏的 —— **先把怀疑对象指向测试本身**。

### 4.2 打字：抢焦点与预取的顺序

见 3.3。核心是 `assertForeground()` 里的 `now.isOwnProcess` 判定与「先 focus 后预取」的顺序**互斥**：

- 顺序改成「先 `fgMeta()` → 后 `focus()`」之后，`fgMeta()` 拿到的是用户正在看的窗口；
- 画面抓取可以放到 `focus()` 之后并行进行 —— 它**按句柄直接抓**那个窗口，不依赖谁是前台。

### 4.3 语音：前台被自己占了，而「放弃」这个决策没人告知用户

`ask.mjs` 旧逻辑：

```js
if (meta.isOwnProcess) {
  this.emit('notice', '当前焦点在助理窗口，已按纯文字回答');
} else { /* 截图 */ }
```

两个问题叠在一起：

1. **策略错误**：前台是助理自己（设置页启动就弹出并抢焦点、小窗被点过、语音识别时冒出气泡），并不意味着「用户正在看的窗口」不可知 —— 它只是**不在前台**了，需要退到「最近一次用过的外部窗口」去补拍。
2. **反馈缺失**：`this.emit('notice', ...)` 在 `main.mjs` 里**没有任何监听者**。用户什么都看不到，只看到模型回答「我看不到你的屏幕」，完全不知道发生了什么。

---

## 五、修复方案

### 5.1 CapsLock（`runtime/system_helper.py`）

- 短按改用 **`SendInput` 注入**一次完整的「按下+释放」（可靠，不依赖钩子链的顺序）；
  - x64 的 `INPUT` **必须 40 字节**，联合体要放 `MOUSEINPUT`（放 `KEYBDINPUT` 会算小，`SendInput` 的 `cbSize` 校验直接失败）；代码里按指针宽度加断言。
  - 注入出来的事件会**再经过自己的低级钩子**，钩子必须放行带 `LLKHF_INJECTED(0x10)` 标志的事件，否则「回放进去的按键被同一个钩子再吞一次」等于没按。
- 注入失败才退回转发原始事件（**这次参数放对**：`nCode=HC_ACTION`、`wParam=消息`）。
- 顺带修 `_caps_down` 卡死：加 `CAPS_STALE_SEC = 1.5` 超时复位。

### 5.2 打字（`src/main.mjs`）

```js
const meta = await capture.fgMeta()...   // ① 必须在 focus() 之前
const target = (meta && !meta.isOwnProcess) ? meta : capture.lastForeignMeta();
if (target) startTypeShot(target);        // ② 抓取并行，按句柄直抓，不依赖前台
overlayWindow.focus();                    // ③ 最后才抢焦点
```

并给 `prefetchForeground` 加 `requireForeground` 开关（打字/语音/兜底三条路都传 `false`）。

### 5.3 语音（`src/main.mjs` + `src/ask.mjs`）

- **在 `ptt.down`（按下 CapsLock 的那一刻）就抓好画面** —— 这一刻前台一定是用户正在看的窗口。等识别完再查前台已经晚了，那会儿小窗/设置页可能已抢走焦点。
- `ask.mjs` 的 `isOwnProcess` 分支**不再直接放弃**：退到 `lastForeignMeta()` 补拍。

### 5.4 兜底：Z 序里最近的外部窗口（`runtime/fg_query.py` + `src/capture.mjs`）

`fg_query.py` 新增 `recent` 字段：Z 序里最近的**外部**窗口（排除自己的 pid 与当前前台 pid），带最小尺寸过滤（否则会抓到 1×1 的辅助窗口）。

实测：排除前台 pid 后，`recent` 正确指向 **Satisfactory（《幸福工厂》）** —— 正是老大当时在玩的窗口。

`capture.mjs` 的 `_normalizeFg()` 用 `m.recent` 刷新 `_lastForeignMeta`；`_isOwnWindow()` 在 pid 比对之外，再叠一层原生句柄比对 + `webContents.getOSProcessId()` 双保险。

### 5.5 放弃严格前台断言

语音/剪贴板问答时，从按键到截图之间隔了将近一秒，中间冒出个提示气泡、窗口轻微移动，都足以让「前台是否还是它」的断言失败：

```
capture/ask_capture_failed {"mode":"voice","error":"捕获期间前台窗口已变化，已丢弃本轮画面"}
```

结果是「**明明有画面，却一个字都没发给模型**」。截图本来就是按句柄直接抓那个窗口的，抓到的就是用户当时在看的东西 —— **画面旧一点，远好过完全没有画面**。故 `ask.mjs` 改用 `prefetchForeground(meta, { requireForeground: false })`。

### 5.6 让降级原因可见

接上 `ask.on('notice')` → `emitState({ bubble, bubbleKind:'info' })`。降级时用户至少知道「这次没带画面」，而不是只看到模型说看不到屏幕。

---

## 六、验证

**自动化**（真实 Electron + 真实 DeepSeek，`scripts/e2e-vision.mjs`）：

| 用例 | 结果 |
|---|---|
| 打字提问带图 | ✅ `imageBytes = 83141` |
| 语音提问带图 | ✅ `imageBytes = 97181` |
| 语音提问（前台为助理窗口） | ✅ `imageBytes = 113787` |
| 打字路径不再报 `type_prefetch_failed` | ✅ |
| 排除前台 pid 后 `recent` 指向外部窗口 | ✅ 指向 Satisfactory |

**测试**：Node **24 项** + Python **48 项** 全绿。

**CapsLock 注入对照**：大写锁定状态 `0 → 1 → 0` 翻转。

---

## 七、方法论教训（可复用）

1. **「单测全绿」不等于功能对。** 先怀疑测试本身 —— 旧单测断言的正是错误行为。测试和实现同时错的时候，测试是最会骗人的那一个。
2. **找最快的分岔判据，别在最后一层打转。** 日志里 `imageBytes` = 0 是「没把图发出去」（代码/配置问题），> 0 才是「模型/提示词问题」。一个数字就把搜索空间砍掉一半。
3. **区分「日志的时间差」和「事件的真实时序」。** 日志写在消息发送**之后**（voice_worker 第 730 行发消息、第 733 行才写日志），75ms 的「矛盾」是日志滞后造成的假象。**先确认日志的写入顺序，再解释时间线。**
4. **助手自己的窗口抢焦点，会让一切基于「当前前台」的逻辑失效。** 凡是「查当前窗口」的逻辑，都必须有「最近一次外部窗口」这个兜底，否则用户一旦点了你的窗口，功能就整体失灵 —— 而且**静默失灵**。
5. **降级路径必须对用户可见。** 悄悄降级比报错更糟：用户以为功能坏了，却得不到任何线索。
6. **合成事件自测 = 自己考自己。** 注入的按键带 `LLKHF_INJECTED` 标志，会被钩子按设计放行，因此**触发不了 PTT**。这条链路只能物理按键人工验收。
7. **对辅助性上下文，「旧一点」优于「没有」。** 严格的时序断言在真实桌面环境里代价极高（一个提示气泡就能整张丢弃），除非是安全场景，否则不值得。

---

## 八、相关文件索引

| 文件 | 作用 |
|---|---|
| `runtime/system_helper.py` | CapsLock 钩子；`_handle_caps` 状态机、`_inject_caps_tap` 注入、`_hook_proc` 放行 INJECTED |
| `runtime/fg_query.py` | 前台窗口查询（~200ms）；新增 `recent` = Z 序最近外部窗口 |
| `src/capture.mjs` | `_isOwnWindow` / `_normalizeFg` / `lastForeignMeta` / `prefetchForeground(requireForeground)` |
| `src/ask.mjs` | 看图分支与降级提示（`emit('notice')`） |
| `src/main.mjs` | `openTypeAsk` 顺序、`startTypeShot`、语音 `startVoiceShot`（ptt.down 抓图）、`ask.on('notice')` 接线 |
| `scripts/caps_input.py` | CapsLock 注入 / 大写锁定状态查询（诊断用） |
| `scripts/check-window-owner.cjs` | 实测 Electron 窗口 HWND 的进程归属（诊断用） |
| `scripts/e2e-vision.mjs` | 看图链路端到端验收（真实模型） |
| `docs/本地实测问题备忘录.md` 第 22 节 | 现象原始记录与验收标准 |

---

## 九、仍需人工验收（自动化覆盖不到）

1. **CapsLock 连按 10 次**看大小写是否不错位；**长按 0.3 秒**是否进 PTT；焦点切换 / 重启后会不会卡死。
2. **物理按住 CapsLock 问一句**，确认 `ptt.down` 那一刻抓的画面真的发给了模型。

两项跑完再打包发布。

---

## 附：本次改动涉及的源文件清单

```
standalone/runtime/system_helper.py    CapsLock 状态机 + SendInput 注入 + INJECTED 放行
standalone/runtime/fg_query.py         recent 字段（Z 序最近外部窗口）
standalone/src/capture.mjs             _isOwnWindow / recent 归一 / requireForeground 开关
standalone/src/ask.mjs                 看图分支 + 兜底 + notice
standalone/src/main.mjs                抢焦点顺序 + ptt.down 抓图 + notice 接线
standalone/src/helpers.mjs             JsonlProcess MaxListeners 提到 64（消掉语音播放时告警）
standalone/ui/overlay/preload.cjs      submit 支持 mode 参数（供端到端脚本驱动）
standalone/test/system_helper_test.py  重写 CapsLock 单测
standalone/test/core.test.mjs          新增看图路径用例
standalone/scripts/{caps_input.py,check-window-owner.cjs,e2e-vision.mjs}   诊断与验收脚本
standalone/docs/本地实测问题备忘录.md   第 22 节补齐根因、证据、修法与实测数据
standalone/README.md                   补常见问题
```
