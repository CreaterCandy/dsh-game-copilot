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

## 运行

```powershell
cd standalone
npm install
npm start
```

首次使用在配置窗口填写 API 地址、模型和 Key，并点击“测试连接”。自动发言开关默认开，但必须同时满足隐私同意、API 已配置、窗口白名单、系统空闲且焦点不是输入框才会截图。

## 语音环境

文字和看图不依赖 Python。启用 Caps Lock 按住说话前运行：

```powershell
powershell -ExecutionPolicy Bypass -File tools/setup.ps1
```

或使用 `-NoVoice` 明确跳过语音安装。venv 位于 `%LOCALAPPDATA%\GamePetCopilot\runtime\venv`，不会复制基础 `python.exe`。

ASR 模型需放在 `%APPDATA%\GamePetCopilot\models\small`。可运行 `powershell -ExecutionPolicy Bypass -File tools/fetch-model.ps1` 下载固定 Release 资产、校验压缩包与四个模型文件的 SHA256。未安装模型时语音会返回明确错误，不影响文字功能。

## 验证

```powershell
npm test
powershell -ExecutionPolicy Bypass -File scripts/win-meta.ps1
```

打包：

```powershell
powershell -ExecutionPolicy Bypass -File tools/pack.ps1
```

## 尚未完成

- ASR 模型下载器的真实网络下载与断点续传验收。
- 真实麦克风、独占全屏、混合 DPI、Edge 网络和 Caps Lock 钩子的真机验收。
- 安装包签名、自动更新（非目标）与最终发布资产。
