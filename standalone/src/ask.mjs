import { EventEmitter } from 'node:events';
import { sceneOf, trimTitle } from './scene.mjs';
import { DEFAULT_PERSONA } from './config.mjs';

// 「没什么可说」的暗号。以前自动发言靠提示词说「无需打扰就不要重复建议」，
// 模型很听话地输出「按你的要求，无需打扰，不作提示」——这句话照样被念了出来，
// 而且听上去像在念报告。改成让它只回一个标记，代码看到就彻底静音。
export const PASS_MARK = '[[PASS]]';

// 这条口吻规则永远追加，用户改了自己的「助手设定」也不会丢——
// 它决定的是「她有没有眼睛」这件事，不是人设偏好。
// 不然后台日志里那句「当前画面仍是B站上的…」会被用户当成「你在看我发的截图」。
export const SCREEN_VOICE_RULE = '你看得见屏幕：画面是你自己亲眼看到的，不是主人发给你的图片。'
  + '所以永远不要说「你发的截图」「当前画面」「根据图片」「这张图」这类话，'
  + '直接说「我看到你……」或者「你这一步……」；不确定就凑近看看、问一句。';

// 自动发言的提问。不再限定游戏，也不许它汇报「我看了但不说」。
export const AUTO_PROMPT = '低头看一眼主人此刻的屏幕。'
  + '如果他卡住了、走错路了，或者正看到有意思的剧情、有个能顺手帮上的点，就用一两句口语接一句；'
  + `没什么值得说的，就只回复 ${PASS_MARK}，一个字都不要多写，也别解释为什么不说。`;

export function isPass(text) {
  // 模型经常给暗号加装饰：代码块包裹、句末句号、大小写变化。
  // 严格相等会漏掉这些，结果就是「我不说话」照样被念出来。
  const t = String(text || '')
    .trim()
    .replace(/^```[a-zA-Z]*\s*/, '')
    .replace(/\s*```$/, '')
    .trim()
    .replace(/[。．.!！\s]+$/, '');
  return t === PASS_MARK || /^\[{1,2}\s*PASS\s*\]{1,2}$/i.test(t);
}

// 句子终止符：流式收到这些字符就说明一句话可以拿去合成了。
const SENTENCE_END = '。！？；!?;\n';
// 攒够这么多字才切一句：太短的句子合成开销占比高，合并不划算。
const MIN_SEGMENT_CHARS = 8;

/**
 * 从增量文本里切出「可以拿去朗读」的完整句子。
 *
 * 为什么要边收边切：整段合成要等全部音频下载完（1.5~2.4 秒），
 * 一句话一成型就送 TTS，用户能早 1 秒多听到声。
 */
export class SentenceSplitter {
  constructor(onSentence) { this.onSentence = onSentence; this.buffer = ''; }
  push(delta) {
    this.buffer += delta;
    let idx;
    while ((idx = this.buffer.search(/[。！？；!?;\n]/)) >= 0) {
      const piece = this.buffer.slice(0, idx + 1).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (piece) this.onSentence?.(piece);
    }
    // 缓冲里已经攒够字数但还没有标点：按逗号切，避免长句迟迟不合成。
    if (this.buffer.length >= 40) {
      const cut = this.buffer.lastIndexOf('，');
      if (cut >= MIN_SEGMENT_CHARS) {
        const piece = this.buffer.slice(0, cut + 1).trim();
        this.buffer = this.buffer.slice(cut + 1);
        if (piece) this.onSentence?.(piece);
      }
    }
  }
  flush() {
    const tail = this.buffer.trim();
    this.buffer = '';
    if (tail) this.onSentence?.(tail);
  }
}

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
  async submit({ mode, text, image = null, context = null }) {
    if (!['clipboard', 'type', 'voice', 'auto'].includes(mode)) throw new Error('无效问答来源');
    this.cancel(mode === 'auto' ? '手动问答已接管' : '已开始新的问答');
    const cfg = this.getConfig();
    const controller = new AbortController();
    const run = { mode, controller }; this.current = run;
    // 自动发言是「偷偷看一眼」，不该在界面上留任何痕迹：
    // 以前这里无差别弹「正在看看画面…」，模型决定不说话时又没有内容接上，
    // 用户看到的就是气泡闪一下再空掉，像卡了一下。
    if (mode !== 'auto') this._set('thinking', { bubble: '正在思考…', bubbleKind: 'info' });
    try {
      let prompt = typeof text === 'string' ? text.trim() : '';
      if (mode === 'clipboard') prompt = (await this.getText()) || '';
      if (mode === 'clipboard' && !prompt) throw new Error('剪贴板为空');
      if (mode === 'voice' && !prompt) throw new Error('没有识别到语音内容');
      if (prompt.length > 12000) { prompt = prompt.slice(0, 12000); this.emit('notice', '文字过长，已截断到前 12000 字'); }
      if (mode !== 'auto' && !prompt) throw new Error('请输入问题');
      let shot = image;
      if (!shot && cfg.api.vision && mode !== 'auto') {
        if (cfg.api.captureScope === 'screen') {
          // 整屏模式：不挑窗口、不查前台，屏幕上同时开着的几个窗口都能看到。
          // 这是老大 12-04 选的范围（原「只抓前台窗口」会漏掉非激活的窗口）。
          try {
            shot = await this.capture.screenShot();
          } catch (e) {
            this.log?.warn('capture', 'screen_shot_failed', { mode, error: e.message });
            this.emit('notice', '这次没看到屏幕，先按文字回你');
          }
        } else if (mode === 'type') {
          // 打字提问时焦点已经在小窗上，事后再抓前台只能抓到自己。
          // 画面由主进程在抢焦点之前预取，这里拿不到就退回纯文字回答。
          this.emit('notice', '这次没看到屏幕，先按文字回你');
        } else {
          // 语音提问同样要能看画面。以前这里写着 mode !== 'voice'，
          // 结果语音问答永远只发纯文字，模型自然回答「我看不到你的屏幕」——
          // 不是模型不支持看图，是我们压根没把图发出去。
          // 用 fgMeta()（Python ctypes，约 200ms）而不是 meta()（PowerShell，1.4 秒）：
          // 这一步在关键路径上，省下的就是用户等的时间。
          let meta = null;
          try {
            meta = await (this.capture.fgMeta ? this.capture.fgMeta() : this.capture.meta());
          } catch (e) {
            this.log?.warn('capture', 'ask_fg_failed', { mode, error: e.message });
          }
          if (meta && meta.isOwnProcess) {
            // 前台是助理自己的窗口（设置页启动就弹出并抢焦点、小窗被点了一下）：
            // 这里以前直接放弃，于是模型收到纯文字，只能回答「我看不到你的屏幕」，
            // 而且连一句提示都没有——用户完全不知道发生了什么。
            // 退到「最近一次用过的外部窗口」去补拍，绝大多数情况能救回来。
            const fallback = this.capture.lastForeignMeta?.();
            if (fallback && !fallback.isOwnProcess && fallback.rect?.width) {
              try {
                // 目标可能已经退到后台，不能再断言「它还在前台」——
                // 前台现在是助理自己，断言必然失败，画面就永远拿不到。
                shot = await this.capture.prefetchForeground(fallback, { requireForeground: false });
                if (shot) this.emit('notice', '焦点在我自己身上，改用刚才那个窗口的画面');
              } catch (e) {
                this.log?.warn('capture', 'ask_capture_failed', { mode, error: e.message });
                shot = null;
              }
            }
            if (!shot) this.emit('notice', '焦点在我自己身上，这次先按文字回你');
          } else if (meta) {
            try {
              // 这里刻意不做「前台是否还是它」的断言（allowedCapture 会断言）：
              // 从按键到截图之间隔了将近一秒，中间冒出个提示气泡、窗口轻微移动
              // 都足以让断言失败，结果是「明明有画面，却一个字都没发给模型」。
              // 截图是按句柄直接抓那个窗口的，抓到的就是用户当时在看的东西；
              // 画面旧一点，远好过完全没有画面。
              shot = await this.capture.prefetchForeground(meta, { requireForeground: false });
            } catch (e) {
              this.log?.warn('capture', 'ask_capture_failed', { mode, error: e.message });
              shot = null;
            }
            if (!shot) this.emit('notice', '这次没看到屏幕，先按文字回你');
          } else {
            this.emit('notice', '这次没看到屏幕，先按文字回你');
          }
        }
      }
      if (mode === 'auto' && !shot) throw new Error('自动发言需要有效画面');
      // persona 必须真的发给模型，否则用户在设置页写的「助手设定」形同虚设。
      // 用户没写（空串）时用陪伴型默认人设，不再是「《幸福工厂》游戏助手」——
      // 那句话会让模型认定自己只负责一个游戏，看见别的画面就判「不归我管」。
      const persona = String(cfg.persona || '').trim() || DEFAULT_PERSONA;
      const messages = [{ role: 'system', content: `${persona}\n\n${SCREEN_VOICE_RULE}` }];
      messages.push(...this.history);
      let userText = prompt;
      if (mode === 'auto') {
        // 把「她现在在干什么」一并告诉模型。整屏截图里同时有游戏、浏览器、
        // 命令行时，模型分不清哪个是主角；一句场景标签比让它自己猜准得多。
        const scene = sceneOf(context?.app, context?.title);
        const detail = trimTitle(context?.title);
        userText = AUTO_PROMPT + `\n（主人现在${scene.label}${detail ? `，窗口标题：${detail}` : ''}）`;
      }
      messages.push({ role: 'user', content: userText });

      // 逐句派发：每凑够一句就送 TTS，不用等整段生成完。
      // 自动发言要额外防一手：它的正文可能就是一个「我不说话」的暗号。
      // 但以前是「干脆不走流式」，代价是必须等整段生成完才出声（实测 3–8 秒，
      // 最慢 24 秒）。现在改成只压住开头几个字符——暗号一定以 "[" 开头，
      // 只要首字符不是它，立刻放行，边生成边合成。
      let spoken = 0;
      const splitter = new SentenceSplitter(sentence => {
        if (this.current !== run) return;
        spoken += 1;
        this.emit('speech', { sentence, mode });
      });
      let held = '';
      let released = mode !== 'auto';
      const onDelta = (delta) => {
        if (this.current !== run) return;
        if (released) { splitter.push(delta); return; }
        held += delta;
        const head = held.replace(/^\s+/, '');
        if (head && !head.startsWith('[')) {
          released = true;
          splitter.push(held);
          held = '';
        }
      };
      const result = await this.llm.chat({
        messages,
        image: shot,
        signal: controller.signal,
        onDelta,
      });
      if (mode === 'auto' && isPass(result.text)) {
        // 看过、没事、不打扰：整体静默，连状态都不发。
        // 不发 state 才能让界面上原来显示的内容（上一轮的回答气泡、人物动作）原封不动。
        this.log?.info('ask', 'auto_silent', { scene: context?.app ? sceneOf(context.app, context.title).key : 'unknown' });
        if (this.current === run) this.current = null;
        return { silent: true, text: '' };
      }
      // 一直被压住没放行：说明整段都以 "[" 开头。真的暗号上面已经返回了，
      // 走到这里说明是罕见的格式（比如 [注] 开头的一句），整体放出去，
      // 宁可晚一点也不要吞掉正常内容。
      if (!released) {
        const tail = held.trim();
        held = '';
        if (tail) splitter.push(tail);
      }
      splitter.flush();
      // 端点不支持流式时 onDelta 一次都不会触发，
      // 这时必须把整段回答当成一句送出去，否则语音会整个丢掉。
      if (this.current === run && spoken === 0) {
        spoken += 1;
        this.emit('speech', { sentence: result.text, mode });
      }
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
      // 自动发言失败只进日志和状态（由 AutoSpeaker 负责熔断），
      // 不弹错误气泡：它每隔一分钟就试一次，弹一次就够烦的了。
      if (mode !== 'auto') {
        this._set('idle', { bubble: message, bubbleKind: 'error' });
        this.emit('error', { mode, code: e.code || 'ask-failed', message });
      } else {
        this.log?.warn('ask', 'auto_failed', { error: e.message, code: e.code || 'ask-failed' });
      }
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
