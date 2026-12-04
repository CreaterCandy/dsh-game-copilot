export class LlmError extends Error { constructor(code, message, status) { super(message); this.code = code; this.status = status; } }

/**
 * 截图字节数。
 *
 * image.bytes 是 Buffer，直接丢进日志会被 JSON 序列化成
 * {"0":255,"1":216,...} 几千个键，一行日志能撑到十几 KB。
 */
function imageByteCount(image) {
  const bytes = image?.bytes;
  if (!bytes) return 0;
  return typeof bytes === 'number' ? bytes : (bytes.length || 0);
}

/**
 * 从 SSE 字节流里抽取增量文本。
 *
 * 为什么要流式：以前要等模型把整段答案生成完，文字才上屏、才开始合成语音，
 * 用户看到字还要再等一两秒才听到声。改成边收边用，
 * 第一句话一成型就能送去合成，和后面的生成并行。
 */
export class SseTextReader {
  constructor(onDelta) { this.onDelta = onDelta; this.buffer = ''; this.text = ''; this.decoder = new TextDecoder(); }
  push(chunk) {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let obj;
      try { obj = JSON.parse(payload); } catch { continue; }
      const delta = obj?.choices?.[0]?.delta?.content;
      // 只取 content：部分模型会先吐 reasoning_content（思考过程），
      // 那不是给用户看的答案，混进气泡和语音都会很怪。
      if (typeof delta === 'string' && delta) {
        this.text += delta;
        this.onDelta?.(delta, this.text);
      }
    }
  }
  flush() { this.buffer += this.decoder.decode(); this.buffer = ''; }
}

export class LlmClient {
  constructor({ getConfig, getApiKey, logger }) { this.getConfig = getConfig; this.getApiKey = getApiKey; this.log = logger; }
  buildMessages(messages, image) {
    const cfg = this.getConfig().api;
    const content = messages.map(m => ({ role: m.role, content: m.content }));
    if (image) {
      // 图必须和提问放在同一条 user 消息里。
      // 以前是 push 一条独立的 user 消息（question 在前、带图在后），
      // 变成两条连续 user，模型容易把带图那条当成新问题，答非所问。
      //
      // 附言刻意不写「用户发来的截图」「当前画面」：这两个说法会被模型学去，
      // 张嘴就是「你发我的截图里…」，陪伴感立刻变成审图工具。
      // 这里统一说成「你自己看到的屏幕」，和 system 里的口吻规则对齐。
      const NOTE = '这就是你自己看到的屏幕，不用等主人另外描述。';
      const part = { type: 'image_url', image_url: { url: image.dataUrl } };
      const last = content[content.length - 1];
      if (last && last.role === 'user') {
        const text = typeof last.content === 'string' ? last.content : '';
        last.content = [
          { type: 'text', text: `${text}\n\n${NOTE}` },
          part,
        ];
      } else {
        content.push({ role: 'user', content: [{ type: 'text', text: NOTE }, part] });
      }
    }
    return content;
  }
  async chat({ messages, image, signal, onDelta }) {
    const cfg = this.getConfig().api;
    const key = this.getApiKey();
    if (!key) throw new LlmError('auth', '尚未配置 API Key');
    const base = cfg.baseURL.replace(/\/+$/, '');
    const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const content = this.buildMessages(messages, image);
    // 流式只发一次试探：端点不支持 SSE 时退回一次性解析，
    // 否则整轮问答会因为「拿不到 delta」而一句都不出声。
    let useStream = !!onDelta;
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), cfg.timeoutSec * 1000);
      const onAbort = () => ctrl.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const started = Date.now();
      try {
        const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify({ model: cfg.model, messages: content, max_tokens: cfg.maxTokens, stream: useStream }), signal: ctrl.signal });
        if (res.status === 429 || res.status >= 500) { lastError = new LlmError(res.status === 429 ? 'rate_limit' : 'network', `模型服务返回 ${res.status}`, res.status); }
        else if (!res.ok) {
          const text = (await res.text()).slice(0, 300);
          throw new LlmError(res.status === 401 || res.status === 403 ? 'auth' : 'invalid_response', `模型请求失败 ${res.status}：${text}`, res.status);
        } else if (useStream) {
          const type = String(res.headers.get('content-type') || '');
          if (type.includes('application/json')) {
            // 端点没走 SSE（忽略了 stream 参数）：按一次性响应解析。
            const data = await res.json();
            const answer = data?.choices?.[0]?.message?.content;
            if (typeof answer !== 'string' || !answer.trim()) throw new LlmError('invalid_response', '模型返回了空回答');
            onDelta?.(answer, answer);
            this.log?.info('llm', 'request_ok', { model: cfg.model, ms: Date.now() - started, usage: data.usage || null, imageBytes: imageByteCount(image), streamed: false });
            return { text: answer.trim(), usage: data.usage || null };
          }
          const reader = new SseTextReader((delta, full) => onDelta(delta, full));
          const body = res.body;
          if (!body) throw new LlmError('invalid_response', '模型响应没有可读流');
          for await (const chunk of body) {
            if (ctrl.signal.aborted) throw new LlmError('cancelled', '请求已取消');
            reader.push(chunk);
          }
          reader.flush();
          if (!reader.text.trim()) {
            // 声称支持流式却没吐字：下一轮关掉 stream 走一次性。
            useStream = false;
            throw new LlmError('stream_unsupported', '模型没有返回流式内容');
          }
          this.log?.info('llm', 'request_ok', { model: cfg.model, ms: Date.now() - started, imageBytes: imageByteCount(image), streamed: true });
          return { text: reader.text.trim(), usage: null };
        } else {
          const data = await res.json();
          const answer = data?.choices?.[0]?.message?.content;
          if (typeof answer !== 'string' || !answer.trim()) throw new LlmError('invalid_response', '模型返回了空回答');
          onDelta?.(answer, answer);
          this.log?.info('llm', 'request_ok', { model: cfg.model, ms: Date.now() - started, usage: data.usage || null, imageBytes: imageByteCount(image), streamed: false });
          return { text: answer.trim(), usage: data.usage || null };
        }
      } catch (e) {
        if (e instanceof LlmError) {
          const retryable = e.code === 'network' || e.code === 'rate_limit' || e.code === 'stream_unsupported';
          if (!retryable) throw e;
          lastError = e;
        }
        else if (ctrl.signal.aborted && !signal?.aborted) lastError = new LlmError('timeout', '模型请求超时');
        else if (signal?.aborted) throw new LlmError('cancelled', '请求已取消');
        else lastError = new LlmError('network', `无法连接模型服务：${e.message}`);
      } finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
      if (attempt < 2 && lastError?.status !== 429) await new Promise(r => setTimeout(r, 400 * 2 ** attempt + Math.random() * 200));
    }
    throw lastError || new LlmError('network', '模型服务不可用');
  }
  async test() {
    const result = await this.chat({ messages: [{ role: 'user', content: 'Reply with OK only.' }] });
    return { ok: true, model: this.getConfig().api.model, sample: result.text.slice(0, 40) };
  }
}
