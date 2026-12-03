# Game Pet Copilot 独立版 2.0.0

《幸福工厂》游戏助理的 Windows 独立软件实现。与旧 DSH 插件并行，配置目录、进程和发布版本完全独立。

## 当前已实现

- Electron 托盘、透明桌宠小窗、独立配置窗口；不监听 localhost 端口。
- 配置/状态分离、原子写与备份恢复、safeStorage/DPAPI 保存 API Key。
- Alt+V 剪贴板问答、Alt+X 打字提问、Ctrl+Alt+H 显隐小窗；托盘退出。
- OpenAI 兼容 `/chat/completions` 文字与看图问答。
- PowerShell 前台窗口元数据、UI Automation 输入焦点检测、PrintWindow 精确窗口截图；Electron 截屏兜底。
- 自动发言隐私门禁、窗口白名单、空闲检测、帧哈希去重、失败熔断、每小时额度持久化。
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

首次使用在配置窗口填写 API 地址、模型和 Key，并点击“测试连接”。自动发言开关默认开，但必须同时满足隐私同意、API 已配置、窗口白名单、系统空闲且焦点不是输入框才会截图。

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

「识别不到语音」有两种完全不同的原因：软件没采到声音，或者麦克风本身没有信号。设置页「语音」区提供两个按钮直接分辨：

- **录 2 秒测试**：按和正式录音完全一样的链路采集 2 秒，报出峰值与均方根。峰值低于 0.5% 就是几乎没声音。
- **扫描所有输入设备**：逐个打开系统里的每个输入端点实测电平，一眼看出哪个端点真的有信号（Windows 的「默认麦克风」经常指向一个没有信号的端点）。

如果某个设备确实有信号，把它填进「麦克风设备」（填设备序号或名称片段，例如 `6` 或 `G733`）即可指定采集设备。设备端点静音时，Windows 端点本身不会反映出来，只能靠这两个按钮实测。

## 验证

```powershell
npm test
powershell -ExecutionPolicy Bypass -File scripts/win-meta.ps1
```

打包：

```powershell
powershell -ExecutionPolicy Bypass -File tools/pack.ps1
```

## 常见问题

- **按住 Caps Lock 提示「没有识别到有效语音」**：先点设置页「录 2 秒测试」。若报"几乎没有声音"，说明是麦克风侧的问题（设备静音 / 选错端点 / 麦克风没插好），用「扫描所有输入设备」找一个有信号的设备填进「麦克风设备」即可；软件侧无需改动。
- **`npm` 提示"无法识别为 cmdlet/命令"**：本机没装 Node.js，或装完没重开终端。按「环境要求」装 Node.js LTS 后重开 PowerShell。
- **`Electron failed to install correctly`**：Electron 二进制没下载下来。删掉 `node_modules\electron` 目录，设好上面的镜像后重新 `npm install`；或执行 `node node_modules\electron\install.js` 单独补下载。
- **`npm audit` 报一堆漏洞**：都在 devDependencies（electron-builder 依赖链）里，不影响本地运行。不要跑 `npm audit fix --force`，它会升级 Electron 大版本。

## 尚未完成

- ASR 模型下载器的真实网络下载与断点续传验收。
- 真实麦克风、独占全屏、混合 DPI、Edge 网络和 Caps Lock 钩子的真机验收。
  （录音采集链路、提示音时序、失败状态复位均已用真实进程与真实麦克风验证通过；识别端仍受本机麦克风无信号影响。）
- 安装包签名、自动更新（非目标）与最终发布资产。
