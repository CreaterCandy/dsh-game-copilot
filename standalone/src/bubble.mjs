/**
 * 气泡文案状态。
 *
 * 为什么不能只把文案跟着单次事件传：
 * 主进程每收到一个状态变化都会给渲染层推一次全量状态，
 * 只要其中某一次没带 bubble 字段，渲染层就会把气泡清空。
 * 语音还在念、文字却先消失，就是这么来的。
 * 所以气泡必须由主进程长期持有，每次推送都带上。
 */
export class BubbleState {
  constructor({ autoHideMs = 12000, onChange = null } = {}) {
    this.bubble = '';
    this.bubbleKind = 'info';
    this.autoHideMs = autoHideMs;
    this.timer = null;
    this.onChange = onChange;
  }

  set(text, kind = 'info') {
    this.bubble = typeof text === 'string' ? text : '';
    this.bubbleKind = kind || 'info';
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    // 错误气泡 12 秒后自动收起；回答气泡留着，直到下一次提问把它覆盖掉。
    if (this.bubble && this.bubbleKind === 'error' && this.autoHideMs > 0) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.bubble = '';
        this.bubbleKind = 'info';
        this.onChange?.();
      }, this.autoHideMs);
      this.timer.unref?.();
    }
    return this;
  }

  /** 只处理带 bubble 的补丁；缺字段的补丁不动气泡。 */
  patch(patch) {
    if (!patch || typeof patch !== 'object' || !('bubble' in patch)) return this;
    return this.set(patch.bubble, patch.bubbleKind);
  }

  snapshot() {
    return { bubble: this.bubble, bubbleKind: this.bubbleKind };
  }

  dispose() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }
}
