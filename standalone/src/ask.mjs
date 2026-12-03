import { EventEmitter } from 'node:events';

export class AskService extends EventEmitter {
  constructor({ llm, capture, getConfig, getText, logger }) {
    super(); this.llm = llm; this.capture = capture; this.getConfig = getConfig; this.getText = getText; this.log = logger;
    this.current = null; this.history = []; this.lastAnswer = ''; this.status = 'idle';
  }
  _set(status, fields = {}) { this.status = status; this.emit('state', { askStatus: status, ...fields }); }
  cancel(reason = '已取消') {
    if (!this.current) return;
    this.current.controller.abort(); this.current = null; this._set('idle', { bubble: '', bubbleKind: 'info', notice: reason });
  }
  async submit({ mode, text, image = null }) {
    if (!['clipboard', 'type', 'voice', 'auto'].includes(mode)) throw new Error('无效问答来源');
    this.cancel(mode === 'auto' ? '手动问答已接管' : '已开始新的问答');
    const cfg = this.getConfig();
    const controller = new AbortController();
    const run = { mode, controller }; this.current = run;
    this._set('thinking', { bubble: mode === 'auto' ? '正在看看画面…' : '正在思考…', bubbleKind: 'info' });
    try {
      let prompt = typeof text === 'string' ? text.trim() : '';
      if (mode === 'clipboard') prompt = (await this.getText()) || '';
      if (mode === 'clipboard' && !prompt) throw new Error('剪贴板为空');
      if (mode === 'voice' && !prompt) throw new Error('没有识别到语音内容');
      if (prompt.length > 12000) { prompt = prompt.slice(0, 12000); this.emit('notice', '文字过长，已截断到前 12000 字'); }
      if (mode !== 'auto' && !prompt) throw new Error('请输入问题');
      let shot = image;
      if (!shot && cfg.api.vision && mode !== 'voice') {
        if (mode === 'type') {
          // 打字提问时焦点已经在小窗上，事后再抓前台只能抓到自己。
          // 画面由主进程在抢焦点之前预取，这里拿不到就退回纯文字回答。
          this.emit('notice', '未能获取当前画面，已按纯文字回答');
        } else {
          const meta = await this.capture.meta();
          if (meta.isOwnProcess) throw new Error('当前焦点是助理窗口，请切回游戏后再问');
          shot = await this.capture.allowedCapture({ hwnd: meta.hwnd, rect: meta.rect });
        }
      }
      if (mode === 'auto' && !shot) throw new Error('自动发言需要有效画面');
      const messages = [...this.history, { role: 'user', content: prompt || '观察当前画面，给出一条简短、可操作的《幸福工厂》提示；如果无需打扰就不要重复建议。' }];
      const result = await this.llm.chat({ messages, image: shot, signal: controller.signal });
      if (this.current !== run) return null;
      this.lastAnswer = result.text;
      this.history.push({ role: 'user', content: prompt }, { role: 'assistant', content: result.text });
      const limit = Math.max(0, cfg.memory.limit) * 2;
      if (this.history.length > limit) this.history = this.history.slice(-limit);
      this._set('speaking', { bubble: result.text, bubbleKind: 'answer', lastAnswer: result.text });
      this.emit('answer', { mode, text: result.text, usage: result.usage });
      return result;
    } catch (e) {
      if (this.current !== run || e.code === 'cancelled') return null;
      const message = e.code === 'foreground-changed' ? e.message : `问答失败：${e.message}`;
      this._set('idle', { bubble: message, bubbleKind: 'error' });
      this.emit('error', { mode, code: e.code || 'ask-failed', message });
      throw e;
    } finally {
      if (this.current === run) {
        this.current = null;
        // 成功时保留 speaking；失败时保留 idle + 错误气泡，避免刚显示就被清空。
        if (this.status === 'thinking') this._set('idle');
      }
    }
  }
}
