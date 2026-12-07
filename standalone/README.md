# Desk Pet Copilot 独立版 2.0.0

生活、办公、游戏全场景陪伴小宠的 Windows 独立软件实现。与旧 DSH 插件并行，配置目录、进程和发布版本完全独立。

## 当前已实现

- Electron 托盘、透明桌宠小窗、独立配置窗口；不监听 localhost 端口。
- 配置/状态分离、原子写与备份恢复、safeStorage/DPAPI 保存 API Key。
- Alt+V 剪贴板问答、Alt+X 打字提问、Ctrl+Alt+H 显隐小窗；托盘退出。
- OpenAI 兼容 `/chat/completions` 文字与看图问答（流式接收，答案边生成边上屏、边合成语音）。
- PowerShell 前台窗口元数据、UI Automation 输入焦点检测、PrintWindow 精确窗口截图；Electron 截屏兜底。
- 自动发言隐私门禁（仅在输入框聚焦时闭嘴，不限定游戏/窗口）、帧哈希去重、失败熔断、每小时额度持久化。
- 可选 Python 辅助进程：Caps Lock 低级钩子、受监督语音进程、提示音串行队列、ASR 懒加载、SAPI/Edge TTS。
- 日志轮转、协议心跳、辅助进程退避重启、单实例锁。

## 环境要求

- **Node.js 18 或更高版本**（自带 npm）。没装的话先到 [nodejs.org](https://nodejs.org/) 下载 LTS 安装包，或管理员终端执行 `winget install OpenJS.NodeJS.LTS`。装完**重开终端**再继续。
- Windows 10/11，64 位。
- 中国大陆网络下，`npm install` 下载 Electron 二进制（约 100 MB）可能很慢或失败。安装前先在 PowerShell 设国内镜像：

    ```powershell
    $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
    ```

## 运行

```powershell
cd standalone
npm install
npm start
```

首次 `npm install` 会自动下载 Electron 运行时，需要几分钟。看到 `Electron failed to install correctly` 就是这一步没成功，按下面的常见问题处理。

首次使用在配置窗口填写 API 地址、模型和 Key，并点击“测试连接”。自动发言开关默认开，需同意隐私说明、配置 API 并开启看图；只在焦点不在输入框、画面有变化且额度未用完时开口，不再限定游戏或窗口白名单。

## 语音环境

文字和看图不依赖 Python。Caps Lock 采用短按/长按兼容模式：短按正常切换大小写，按住约 0.3 秒开始说话；Ctrl/Shift/Alt 等修饰键始终放行。启用前运行：

```powershell
powershell -ExecutionPolicy Bypass -File tools/setup.ps1
```

默认会依次创建 venv、安装依赖、下载并校验 ASR `small` 模型（约 484 MB），全部成功后语音才标记为就绪。可分别用 `-NoVoice` 跳过整个语音环境，或用 `-NoModel` 只跳过模型下载。venv 位于 `%LOCALAPPDATA%\GamePetCopilot\runtime\venv`，不会复制基础 `python.exe`。

模型位于 `%APPDATA%\GamePetCopilot\models\small`。`setup.ps1` 默认调用 `tools/fetch-model.ps1`：先走 Hugging Face 国内镜像，失败时回落到固定 GitHub Release 资产；四个文件全部校验 SHA256 后才标记就绪。下载支持断点续传，重复运行会跳过已校验文件。若上次只安装了依赖，可单独补跑 `powershell -ExecutionPolicy Bypass -File tools/fetch-model.ps1`，不必重装 venv。

### 音色与合成后端

设置页「语音」区可选择合成后端与音色：

- **自动**：先走 Edge 在线合成（微软晓晓等自然人声），网络不通时回落到 Windows 系统语音。
- **Edge 在线**：只用 Edge，失败同样回落 SAPI。
- **Windows SAPI**：只用本机离线音色，断网可用；本机装有 `Microsoft Xiaoxiao (Natural HD)` 时会优先选它，不会退回机械音。

音色可选晓晓、云希、云健、晓伊、晓北、晓妮等 Edge 音色，默认**晓晓**。Edge 与 SAPI 使用两套语速单位：Edge 是百分比（如 `+50%`），SAPI 是 −10～10 的整数档，设置页的倍率会同时换算。

> ASR 直接把录音读成音频数组交给识别模型，不经过 PyAV 解码，因此不受 PyAV 版本影响。

### 麦克风自检与设备选择

「识别不到语音」有三种完全不同的原因，需要靠设置页「语音」区的两个按钮区分开：

- **录 5 秒测试**：按和正式录音完全一样的链路采集 5 秒，**并画出 16 段电平柱状图**。
  - 点按钮后**一定要对着麦克风说话**——说话时某一格会明显跳起来，这就说明麦克风是通的。
  - 全是平的小灰条 = 设备链路正常，只是这 5 秒没人说话。
  - 一根都没有 = 输入端点真的没数据，检查 Windows 的输入设备选择与占用情况。
- **扫描所有输入设备**：逐个打开系统里的每个输入端点实测电平，标出 ★系统默认、Host API 与实际采样率。
  注意同一个物理麦克风会在多个 Host API 下重复出现（Windows 上实测「G733」会命中 3 个端点），
  程序会优先挑原生率就是 16 kHz 的那个；你也可以手动填「麦克风设备」（设备序号或名称片段，例如 `6` 或 `G733`）。

> 提示：麦克风的底噪大约是 0.003%，所以**自检时必须说话**才测得出真实电平。
> 看到「没收到声音」不代表设备坏了，先对着麦克风说几句再看柱状图。

### 桌宠大小与界面布局

设置页「小窗与高级」区：

- **桌宠大小滑条**：宽高比固定为 340:360，高度由宽度自动推导（240~1100 px）。拖动滑条**桌宠立刻变大变小**，点「保存设置」后持久化，**不需要重启软件**。
- **当前尺寸**：显示的是屏幕上真实生效的像素尺寸。
- **相对屏幕示意**：蓝框是小窗范围，红色虚线框是桌宠人物，斜纹处表示小窗有一部分超出了屏幕。

> DPI 提醒：Windows 缩放不是 100% 时，系统会把请求的像素尺寸量化到物理像素，实际窗口可能比设定值大 1~2 像素。程序内部保存的是设定值（可复现，重启后不会漂移），界面上显示的是实际值。

状态标签（「正在说」「思考中」等）和气泡会自动贴在人物头顶上方，并跟着小窗尺寸一起缩放。

回答气泡会自己收起：开着语音时，等这一轮语音念完再收（文字不会在念之前消失）；
关着语音时，按阅读时长估算自动收起。

## 验证

```powershell
npm test
powershell -ExecutionPolicy Bypass -File scripts/win-meta.ps1
```

界面相关的实测工具（开发用，需先启动应用）：

```powershell
# 动画接触印相：把每段动画铺成一张图，红线=包围盒顶、绿线=实心头顶
npx electron scripts/contact-sheet.mjs
# 小窗布局核对：打印标签与人物的几何关系并截图
npx electron scripts/shoot-overlay.mjs 340 360 tmp/overlay.png
# 尺寸功能端到端验证（需先带 --remote-debugging-port=9224 启动应用）
node scripts/verify-size.mjs
```

打包：

```powershell
powershell -ExecutionPolicy Bypass -File tools/pack.ps1
```

> 打包配置里关掉了 `signAndEditExecutable`：本机非提升进程解压 `winCodeSign` 时会因无法创建符号链接而失败。
> 产出为未签名版本，功能不受影响；Windows 首次运行可能提示“未知发布者”。

看图链路端到端验收（会真连 DeepSeek，需要配置里已有 API Key）：

```bash
node scripts/e2e-vision.mjs
```

Caps Lock 注入与状态查询（用来验证「注入确实会切换大写锁定」）：

```bash
python scripts/caps_input.py state   # 0 关 / 1 开
python scripts/caps_input.py tap     # 注入一次按下+释放
```

## 常见问题

- **模型说「我看不到我的屏幕」**：现在会明确提示降级原因（「当前焦点在助理窗口，已改用最近使用的窗口画面」
  或「未能获取当前画面，已按纯文字回答」）。若提示的是「当前焦点在助理窗口」，说明助理的设置页/小窗正占着前台，
  程序会自动改用最近使用过的那个窗口；仍不成功就把设置页关掉再问一次。
  日志里看 `llm/request_ok` 的 `imageBytes`：**=0** 就是没把图发出去，**>0** 才是模型/提示词问题。
- **Caps Lock 切不回大小写**：短按走的是 `SendInput` 注入一次「按下+释放」，
  注入出来的事件会被同一个低级钩子再遇到，钩子必须放行带 `LLKHF_INJECTED` 的事件，否则等于没按。
  如果仍然切不动，先看日志有没有 `caps_inject_failed`（注入被系统拒绝），再用 `scripts/caps_input.py state` 确认注入本身有效。
- **按住 Caps Lock 提示「没听到声音」**：这是**没收到人声**，不是设备坏了。点设置页「录 5 秒测试」，**对着麦克风说话**——柱状图里某一格跳起来就说明麦克风正常。如果全平，去「扫描所有输入设备」看哪个端点有信号，再把序号填进「麦克风设备」。
- **按住 Caps Lock 提示「识别不出内容」**：收到了声音但没认出文字，说得慢一点、离麦克风近一点再试。
- **自检一直显示「没收到声音」但我明明在说话**：确认 Windows 里没静音输入设备、「设置 → 系统 → 声音 → 输入」选的是 G733 而不是别的设备；同一个麦克风在多个 Host API 下会重复出现，程序已自动择优，也可在「麦克风设备」里直接填序号。
- **「正在说」标签离人物很远**：标签位置是按动画素材实测的头顶坐标算的，跟着小窗尺寸同步缩放。如果仍觉得偏，多半是换了新素材——用 `npx electron scripts/measure-animations.mjs` 重新测一遍，把输出粘回 `ui/overlay/overlay.js` 的 `PET_BOX`。
- **小窗尺寸改了没反应**：确认改的是「桌宠大小」滑条并点了「保存设置」；老版本设置页里的宽高两个输入框已合并成滑条，宽高比固定由程序推导。
- **`npm` 提示"无法识别为 cmdlet/命令"**：本机没装 Node.js，或装完没重开终端。按「环境要求」装 Node.js LTS 后重开 PowerShell。
- **`Electron failed to install correctly`**：Electron 二进制没下载下来。删掉 `node_modules\electron` 目录，设好上面的镜像后重新 `npm install`；或执行 `node node_modules\electron\install.js` 单独补下载。
- **`npm audit` 报一堆漏洞**：都在 devDependencies（electron-builder 依赖链）里，不影响本地运行。不要跑 `npm audit fix --force`，它会升级 Electron 大版本。

## 尚未完成

- ASR 模型下载器的真实网络下载与断点续传验收。
- 真实麦克风、独占全屏、混合 DPI、Edge 网络和 Caps Lock 钩子的真机验收。
  （录音采集链路、提示音时序、失败状态复位均已用真实进程与真实麦克风验证通过；识别端仍受本机麦克风无信号影响。）
- 安装包签名、自动更新（非目标）与最终发布资产。
