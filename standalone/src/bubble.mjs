/**
 * 气泡文案状态。
 *
 * 为什么不能只把文案跟着单次事件传：
 * 主进程每收到一个状态变化都会给渲染层推一次全量状态，
 * 只要其中某一次没带 bubble 字段，渲染层就会把气泡清空。
 * 语音还在念、文字却先消失，就是这么来的。
 * 所以气泡必须由主进程长期持有，每次推送都带上。
 *
 * 什么时候收起：
 *   · 错误气泡：固定 12 秒；
 *   · 回答气泡：等语音念完（主进程收到 audio.idle 后调 hide()），
 *     没开语音就按阅读时长估算（scheduleHide）。
 *     早先回答气泡是「一直留着，等下一次提问覆盖」，
 *     用户反馈「回答后气泡里的文字一直没有消失」——那是 bug，不是设计。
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
    this.cancelHide();
    // 错误气泡 12 秒后自动收起；回答气泡不自动收起，
    // 它的收起时机由主进程按语音播放进度决定。
    if (this.bubble && this.bubbleKind === 'error' && this.autoHideMs > 0) {
      this.scheduleHide(this.autoHideMs);
    }
    return this;
  }

  /** 定时收起气泡。传 0 或负数等于取消。 */
  scheduleHide(ms) {
    this.cancelHide();
    if (!(ms > 0)) return this;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.bubble = '';
      this.bubbleKind = 'info';
      this.onChange?.();
    }, ms);
    this.timer.unref?.();
    return this;
  }

  cancelHide() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    return this;
  }

  /** 立即收起（语音念完、用户新提问等）。 */
  hide() {
    this.cancelHide();
    if (!this.bubble) return this;
    this.bubble = '';
    this.bubbleKind = 'info';
    this.onChange?.();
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
    this.cancelHide();
  }
}
