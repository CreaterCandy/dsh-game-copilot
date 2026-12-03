export class LlmError extends Error { constructor(code, message, status) { super(message); this.code = code; this.status = status; } }

export class LlmClient {
  constructor({ getConfig, getApiKey, logger }) { this.getConfig = getConfig; this.getApiKey = getApiKey; this.log = logger; }
  async chat({ messages, image, signal }) {
    const cfg = this.getConfig().api;
    const key = this.getApiKey();
    if (!key) throw new LlmError('auth', '尚未配置 API Key');
    const base = cfg.baseURL.replace(/\/+$/, '');
    const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
    const content = messages.map(m => ({ role: m.role, content: m.content }));
    if (image) {
      const part = cfg.imageFormat === 'image' ? { type: 'image_url', image_url: { url: image.dataUrl } } : { type: 'image_url', image_url: { url: image.dataUrl } };
      content.push({ role: 'user', content: [{ type: 'text', text: '请结合当前前台画面回答用户问题。' }, part] });
    }
    const payload = { model: cfg.model, messages: content, max_tokens: cfg.maxTokens, stream: false };
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), cfg.timeoutSec * 1000);
      const onAbort = () => ctrl.abort();
      signal?.addEventListener('abort', onAbort, { once: true });
      const started = Date.now();
      try {
        const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }, body: JSON.stringify(payload), signal: ctrl.signal });
        if (res.status === 429 || res.status >= 500) { lastError = new LlmError(res.status === 429 ? 'rate_limit' : 'network', `模型服务返回 ${res.status}`, res.status); }
        else if (!res.ok) {
          const text = (await res.text()).slice(0, 300);
          throw new LlmError(res.status === 401 || res.status === 403 ? 'auth' : 'invalid_response', `模型请求失败 ${res.status}：${text}`, res.status);
        } else {
          const data = await res.json();
          const answer = data?.choices?.[0]?.message?.content;
          if (typeof answer !== 'string' || !answer.trim()) throw new LlmError('invalid_response', '模型返回了空回答');
          this.log?.info('llm', 'request_ok', { model: cfg.model, ms: Date.now() - started, usage: data.usage || null, imageBytes: image?.bytes || 0 });
          return { text: answer.trim(), usage: data.usage || null };
        }
      } catch (e) {
        if (e instanceof LlmError) { if (e.code !== 'network' && e.code !== 'rate_limit') throw e; lastError = e; }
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
