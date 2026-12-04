// 打印「实际发给模型的请求体」，用来核对人设和口吻，不连网络、不花 token。
// 用法：node scripts/show-prompt.mjs [auto|type|voice]
import { AskService } from '../src/ask.mjs';
import { LlmClient } from '../src/llm.mjs';
import { DEFAULTS } from '../src/config.mjs';

const mode = process.argv[2] || 'auto';
const cfg = structuredClone(DEFAULTS);
// 和当前用户配置保持一致的人设
cfg.persona = '你是主人电脑桌面上的一只陪伴小宠，有自己的小性子，不是工具。'
  + '主人的游戏、工作、追剧、写代码你都能搭上话，懂一点生活常识和网络梗。'
  + '说话短、口语化，像坐在旁边随口聊两句：不列条目、不加标题、不念说明书，也不用敬语。';

let captured = null;
const llm = {
  async chat({ messages }) {
    captured = messages;
    return { text: '（这里只是预览，不会真的请求模型）', usage: null };
  },
};
const service = new AskService({ llm, capture: {}, getConfig: () => cfg, getText: async () => '', logger: null });

const image = { dataUrl: 'data:image/jpeg;base64,PREVIEW', bytes: 7 };
if (mode === 'auto') {
  await service.submit({ mode: 'auto', image, context: { app: 'chrome.exe', title: '纸牌屋 第一季 第1集 - 哔哩哔哩' } });
} else {
  await service.submit({ mode, text: '这个怎么过？', image });
}

// 用真正的 buildMessages 走一遍，看图注是怎么拼进去的
const built = new LlmClient({ getConfig: () => cfg, getApiKey: () => 'preview', logger: null }).buildMessages(captured, image);
const out = built.map(m => ({
  role: m.role,
  content: typeof m.content === 'string' ? m.content
    : m.content.map(p => p.type === 'text' ? { type: 'text', text: p.text } : { type: 'image_url(省略 base64)' }),
}));
console.log(JSON.stringify(out, null, 2));
