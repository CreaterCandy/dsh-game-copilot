import { EventEmitter } from 'node:events';

export class AutoSpeaker extends EventEmitter {
  constructor({ getConfig, getState, capture, ask, apiReady, logger }) {
    super(); this.getConfig = getConfig; this.getState = getState; this.capture = capture; this.ask = ask; this.apiReady = apiReady; this.log = logger;
    this.timer = null; this.running = false; this.lastHash = ''; this.failures = 0; this.circuitUntil = 0; this.notified = false; this.lastReason = '尚未开始';
  }
  start() { this.stop(); this.timer = setInterval(() => this.tick().catch(e => this.log?.warn('auto', 'tick_error', { error: e.message })), 2000); this.tick(); }
  stop() { clearInterval(this.timer); this.timer = null; }
  skip(reason) { this.lastReason = reason; this.getState().patch({ lastSkipReason: reason }); return { skipped: reason }; }
  canRun(meta) {
    const c = this.getConfig(), s = this.getState();
    if (!c.auto.enabled) return '自动发言已关闭';
    if (s.autoPausedUntil > Date.now()) return '自动发言已临时暂停';
    if (!c.auto.consent) return '尚未同意自动发言隐私说明';
    if (!this.apiReady()) return 'API 尚未配置';
    if (!c.api.vision) return '模型看图开关已关闭';
    if (!c.auto.anyWindow && !c.auto.games.length) return '允许窗口列表为空';
    if (meta.isOwnProcess) return '当前是助理自身窗口';
    if (meta.minimized) return '前台窗口已最小化';
    const processName = String(meta.processName || '').toLowerCase();
    // 白名单一旦填了就以它为准，哪怕「任何窗口」勾着——
    // 旧逻辑里 anyWindow 会盖掉白名单，填了也不生效，等于给了一个假开关。
    if (c.auto.games.length) {
      // 两边都去掉 .exe 再比：用户可能填 chrome 也可能填 chrome.exe，
      // 进程名也可能带也可能不带扩展名，不归一化就会出现「明明填了还是不生效」。
      const proc = processName.replace(/\.exe$/, '');
      const hit = c.auto.games.some(g => String(g).toLowerCase().replace(/\.exe$/, '') === proc);
      if (!hit) return '当前窗口不在允许列表';
    }
    // 老大 12-05 的明确选择：任何场景都允许在她操作电脑时开口。
    // 所以「系统空闲 5 秒」不再是门槛——打游戏、看剧时手一直在动，
    // 旧逻辑等于「只在你离开键盘时陪你」，和陪伴定位相反。
    // 只保留一条真正的打扰保护：焦点落在输入框里时不说话。
    if (meta.inputLikely) return '前台焦点像是输入框，先不打扰';
    if (meta.inputDetectionAvailable === false || meta.idleMs < 0) {
      // 拿不到输入焦点信息时不能直接禁言：游戏窗口的 UIAutomation 经常检测失败，
      // 一刀切禁言 = 打游戏时永远不开口。退化为用系统空闲兜底（至少 3 秒）。
      if ((meta.idleMs || 0) < Math.max(3000, c.auto.idleSec * 1000)) return '拿不到输入焦点信息，且刚有键鼠活动';
    }
    if (Date.now() < this.circuitUntil) return '失败熔断中';
    if (s.clockRollback) return '系统时钟回拨，自动发言暂停';
    // 这里不能再查 this.running：tick() 调用 canRun() 之前已经把 running=true，
    // 旧代码等于自己把自己锁死，自动发言永远返回「已有问答或语音任务进行中」。
    // 并发保护由 tick() 开头的 `if (this.running) return` 负责。
    if (this.ask.current) return '已有问答或语音任务进行中';
    return null;
  }
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const meta = await this.capture.meta();
      const reason = this.canRun(meta);
      if (reason) return this.skip(reason);
      const c = this.getConfig();
      const elapsed = Date.now() - (this.lastRunAt || 0);
      if (elapsed < c.auto.intervalSec * 1000) return this.skip(`等待下次发言（${Math.ceil((c.auto.intervalSec * 1000 - elapsed) / 1000)} 秒）`);
      const state = this.getState();
      // 整屏模式（老大 12-04 选的范围）必须和手动问答走同一条截图路径：
      // 旧的 allowedCapture 只抓前台单窗口，还带两次严格前台断言——
      // 前台一变（提示气泡、助理自己的窗口）就整张丢弃，连丢三次直接熔断，
      // 表现就是「自动发言开了却永远不说话」。
      const shot = c.api.captureScope === 'screen'
        ? await this.capture.screenShot()
        : await this.capture.allowedCapture({ hwnd: meta.hwnd, rect: meta.rect });
      if (shot.hash === this.lastHash) return this.skip('画面没有变化');
      const quota = state.reserveAutoQuota(c.auto.maxPerHour);
      if (!quota.ok) return this.skip(quota.reason);
      this.lastRunAt = Date.now();
      // 把前台程序名和窗口标题一起交给问答层：整屏画面里可能同时有游戏、
      // 浏览器、命令行，模型需要一句「主人现在在干什么」才不会认错主角。
      const res = await this.ask.submit({
        mode: 'auto', image: shot,
        context: { app: meta.processName, title: meta.title },
      });
      this.lastHash = shot.hash; this.failures = 0; this.notified = false;
      // 静默是自动陪伴的正常结果（看过了，没什么可说的）。
      // 记录成「运行中」会让人以为它一直在滔滔不绝。
      this.lastReason = res && res.silent ? '刚看过，没什么要说的' : '自动发言运行中';
      state.patch({ lastForegroundProcess: meta.processName, lastSkipReason: this.lastReason });
    } catch (e) {
      this.failures++;
      this.lastReason = `自动发言失败：${e.message}`;
      // 失败原因以前只写 state，日志里一点痕迹都没有：连着三次失败进入熔断后，
      // 用户只看到「失败熔断中」，根本不知道第一次到底为什么失败。
      this.log?.warn('auto', 'failed', { error: e.message, failures: this.failures });
      this.getState().patch({ lastSkipReason: this.lastReason });
      if (this.failures >= 3) {
        this.circuitUntil = Date.now() + 15 * 60000;
        if (!this.notified) { this.notified = true; this.emit('notice', '自动发言连续失败，已暂停 15 分钟'); }
      }
    } finally { this.running = false; }
  }
}
