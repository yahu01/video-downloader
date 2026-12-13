// AI 接入层：把各家接口统一成 chat()（文字 + 画面 / 声音）和 transcribe()（语音转文字）。
// 两种用法：
//   ① 自带 Key：密钥只保存在本机浏览器里，由浏览器直接发给服务商；直连被跨域策略拦截时，
//      退到同站的转发接口（/api/studio/ai，只放行白名单里的地址，不保存密钥）
//   ② 平台积分：不需要 Key，请求经 /api/studio/ai 由服务器转给平台 AI，按截图张数扣积分
import { settings, saveSettings } from './settings.js';
import { parseJSON } from './util.js';
import { bus } from './bus.js';
import { auth, refreshMe, setCredits } from './studio-auth.js';

export const PROVIDERS = {
  qwen: {
    label: '通义千问 Qwen', family: 'qwen', kind: 'openai', uses: ['chat', 'asr', 'audio'],
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: { chat: 'qwen-vl-plus', asr: 'qwen3-asr-flash', audio: 'qwen-omni-turbo' },
    keyUrl: 'https://bailian.console.aliyun.com/?apiKey=1', note: '阿里云百炼，国内可直连',
  },
  zhipu: {
    label: '智谱 GLM', family: 'zhipu', kind: 'openai', uses: ['chat'],
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    models: { chat: 'glm-4.5v' },
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys', note: '国内可直连',
  },
  openai: {
    label: 'OpenAI', family: 'openai', kind: 'openai', uses: ['chat', 'audio'],
    baseUrl: 'https://api.openai.com/v1',
    models: { chat: 'gpt-4o-mini', audio: 'gpt-4o-audio-preview' },
    keyUrl: 'https://platform.openai.com/api-keys', note: '',
  },
  gemini: {
    label: 'Google Gemini', family: 'gemini', kind: 'gemini', uses: ['chat', 'asr', 'audio'],
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    models: { chat: 'gemini-2.5-flash', asr: 'gemini-2.5-flash', audio: 'gemini-2.5-flash' },
    keyUrl: 'https://aistudio.google.com/apikey', note: '需要能访问 Google 的网络；有免费额度',
  },
  whisper: {
    label: 'Whisper / 语音识别接口（兼容 OpenAI）', family: 'whisper', kind: 'whisper', uses: ['asr'],
    baseUrl: 'https://api.openai.com/v1',
    models: { asr: 'whisper-1' },
    keyUrl: 'https://platform.openai.com/api-keys', note: '推荐硅基流动（有免费模型）：接口地址 https://api.siliconflow.cn/v1，模型 FunAudioLLM/SenseVoiceSmall；Groq 免费额度也兼容',
  },
  lmstudio: {
    label: 'LM Studio（本机）', family: 'lmstudio', kind: 'openai', uses: ['chat'],
    baseUrl: 'http://localhost:1234/v1',
    models: { chat: '' },
    keyUrl: '', note: '本机 LM Studio 的 OpenAI 兼容接口；需要加载视觉模型才能分析画面',
  },
  custom: {
    label: '自定义（OpenAI 兼容接口）', family: 'custom', kind: 'openai', uses: ['chat'],
    baseUrl: '', models: {},
    keyUrl: '', note: '任何提供 /chat/completions 的服务，如 OpenRouter、Moonshot、DeepSeek',
  },
};

export const providersFor = (use) => Object.entries(PROVIDERS).filter(([, p]) => p.uses.includes(use));

// 某项功能（chat = AI 分析，asr = 语音识别，audio = 声音分析）当前用的服务商、模型、密钥、接口地址
export function aiConfig(use = 'chat') {
  const a = settings.ai;
  let id, model, key, baseUrl;
  if (use === 'asr') ({ provider: id, model, key, baseUrl } = a.asr);
  else if (use === 'audio') { id = a.audioProvider; model = a.audioModel; key = a.audioKey; baseUrl = ''; }
  else { id = a.provider; model = a.model; key = a.key; baseUrl = a.baseUrl; }
  // 存过的服务商不支持这项功能（比如旧设置）时，退到第一个支持的
  const supports = (k) => !!PROVIDERS[k]?.uses.includes(use);
  const used = supports(id) ? id : Object.keys(PROVIDERS).find(supports);
  const def = PROVIDERS[used] || PROVIDERS.custom;
  const family = def.family;
  // 同一家服务的密钥可以共用：语音识别 / 声音分析没有单独填时，用「AI 分析」里那一把
  const shared = use !== 'chat' && !key && PROVIDERS[a.provider]?.family === family ? (a.key || '').trim() : '';
  return {
    id: used, use, kind: def.kind, family, label: def.label,
    base: (baseUrl || def.baseUrl || '').trim().replace(/\/+$/, ''),
    model: (model || '').trim() || def.models[use] || '',
    key: (key || '').trim() || shared,
    rawModel: (model || '').trim(),      // 用户亲手填的值（设置界面显示用）
    rawKey: (key || '').trim(),
    rawBaseUrl: (baseUrl || '').trim(),
    shared: !!shared,
  };
}

const clean = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));

export function saveAiConfig(use, patch) {
  const { provider, model, key, baseUrl } = patch;
  if (use === 'asr') saveSettings({ ai: { asr: clean({ provider, model, key, baseUrl }) } });
  else if (use === 'audio') saveSettings({ ai: clean({ audioProvider: provider, audioModel: model, audioKey: key }) });
  else saveSettings({ ai: clean({ provider, model, key, baseUrl }) });
}

// ---- 请求 ----
const PROXY = '/api/studio/ai';

function bufToB64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const blobToB64 = async (blob) => bufToB64(await blob.arrayBuffer());
const blobDataURL = async (blob) => 'data:' + (blob.type || 'image/jpeg') + ';base64,' + (await blobToB64(blob));

// 平台积分通道自己的错误码：界面按 code 处理，不再套用「API Key 不正确」之类的提示
const PLATFORM_CODES = new Set(['LOGIN_REQUIRED', 'NO_CREDITS', 'NO_PLATFORM_KEY', 'NO_PLATFORM_ASR', 'PLATFORM_CHANGED', 'UPSTREAM', 'CREDIT_UNAVAILABLE']);

async function readError(res) {
  let text = '';
  try { text = await res.text(); } catch { /* ignore */ }
  let msg = text.slice(0, 400);
  let code = '';
  try {
    const j = JSON.parse(text);
    msg = j.error?.message || (typeof j.error === 'string' ? j.error : '') || j.message || j.error?.error?.message || msg;
    code = j.error?.code || '';
  } catch { /* 不是 JSON：保留原文 */ }
  const hint = PLATFORM_CODES.has(code) ? '' : { 401: '（API Key 不正确，或没有这个模型的权限）', 403: '（API Key 没有访问权限）', 404: '（接口地址或模型名不对）', 429: '（请求太频繁，或额度已用完）' }[res.status] || '';
  return Object.assign(new Error(`${res.status} ${msg}${hint}`), { status: res.status, code });
}

// 直连；网络层失败（跨域被拦、断网）再试同站转发
// 有地域限制的服务商（大陆 IP 直连会被拒）：不再尝试直连，一律走转发，由服务器端经 intl_proxy 出去
const GEO_HOSTS = ['generativelanguage.googleapis.com', 'api.openai.com', 'api.groq.com'];
const isGeo = (u) => {
  try { return GEO_HOSTS.includes(new URL(u).host); } catch { return false; }
};
const GEO_HINT = '（已尝试服务器代理转发仍受限：请确认代理软件在运行、且出口节点在 Gemini / OpenAI 支持的地区，如新加坡、美国、日本）';

// 平台积分模式：请求经同站 /api/studio/ai 转发，不带任何 Key，由服务器注入平台 Key 并扣积分。
// 服务器每次扣费 / 返还都在响应头里带回最新余额
async function sendViaServer(url, headers, body, signal) {
  const h = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (!/^(authorization|x-goog-api-key)$/i.test(k)) h[k] = v;
  }
  const bytes = body == null ? null : (typeof body === 'string' ? new TextEncoder().encode(body) : new Uint8Array(await body.arrayBuffer()));
  const payload = { url, method: 'POST', headers: h, body_b64: bytes ? bufToB64(bytes) : '', platform: true };
  const res = await fetch('/api/studio/ai', {
    method: 'POST', credentials: 'same-origin', signal,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  if (res.headers.has('X-Studio-Credits')) setCredits(Number(res.headers.get('X-Studio-Credits')));
  if (res.status === 401) { bus.emit('auth:loginRequired'); }
  if (res.status === 402) {
    // 用 clone 读：响应体还要留给 readError 解析出错误码（批量任务靠它知道该停）
    const d = await res.clone().json().catch(() => null);
    bus.emit('auth:noCredits', { need: d?.error?.need, balance: d?.error?.balance });
  }
  return res;
}

// 平台积分默认开启（登录即用）；只有用户在设置里明确关掉、或后台没开放时才走自己的 Key
export const platformMode = () => !settings.ai.platformOptOut && !!auth.caps?.platform?.enabled;
// 平台积分当前是否可用（后台配好了平台 Key 才算）；返回下发给前端的平台信息 {enabled, kind, model, asr}
export const platformInfo = () => (platformMode() ? auth.caps?.platform : null);
export const noPlatform = () => Object.assign(new Error('平台积分服务还没开放：请在「偏好设置 › AI」里改用自己的 API Key'), { code: 'NO_PLATFORM' });

async function send(url, headers, body, signal) {
  if (platformMode()) {
    const res = await sendViaServer(url, headers, body, signal);
    if (!res.ok) throw await readError(res);
    return res;
  }
  if (!isGeo(url)) {
    let res;
    try {
      res = await fetch(url, { method: 'POST', headers, body, signal });
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      res = null;          // 网络层失败（跨域拦截、断网）→ 走转发
    }
    if (res && res.ok) return res;
    if (res) {
      // 个别服务商的地域限制是正常响应（带 CORS 头），不会抛网络错误：命中特征同样改走转发
      const text = await res.clone().text().catch(() => '');
      if (!/location\s+is\s+not\s+supported/i.test(text)) throw await readError(res);
    }
  }
  const proxied = await viaProxy(url, headers, body, signal);
  if (!proxied.ok) {
    const err = await readError(proxied);
    if (/location/i.test(err.message)) err.message += ' ' + GEO_HINT;
    throw err;
  }
  return proxied;
}

async function viaProxy(url, headers, body, signal, method = 'POST') {
  let host = '';
  try { host = new URL(url).host; } catch { /* ignore */ }
  // body 可能是 JSON 字符串（对话）或 Blob（multipart 上传），统一转成字节再转 base64
  const bytes = body == null ? null
    : typeof body === 'string' ? new TextEncoder().encode(body)
    : new Uint8Array(await body.arrayBuffer());
  const payload = { url, method, headers, body_b64: bytes ? bufToB64(bytes) : '' };
  let res = null;
  try {
    res = await fetch(PROXY, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal });
  } catch (err) {
    if (err.name === 'AbortError') throw err;
  }
  // 没有转发接口（纯静态托管）：说明清楚原因，别留一个看不懂的 Failed to fetch
  if (!res || res.status === 404 || res.status === 405) {
    throw Object.assign(new Error(`连不上 ${host || '服务商'}：浏览器直连被跨域策略拦截，而当前站点没有提供转发接口`), { code: 'NETWORK' });
  }
  if (!res.ok) {
    const err = await readError(res);
    if (res.status === 403) err.message = '转发接口不允许访问这个地址（' + (host || '未知主机') + '）';
    throw err;
  }
  return res;
}

// 拉取 /v1/models 的模型 id 列表（LM Studio 等本地服务用）。直连被拦时走同站转发
export async function fetchModels(config, signal) {
  const url = `${config.base}/models`;
  const headers = config.key ? { Authorization: 'Bearer ' + config.key } : {};
  let res = null;
  if (!isGeo(url)) {
    try {
      res = await fetch(url, { headers, signal });
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      res = null;
    }
    if (res && res.ok) {
      const data = await res.json().catch(() => null);
      return (data?.data || []).map((m) => m.id).filter(Boolean);
    }
  }
  res = await viaProxy(url, headers, null, signal, 'GET');
  if (!res.ok) {
    const err = await readError(res);
    if (/location/i.test(err.message)) err.message += ' ' + GEO_HINT;
    throw err;
  }
  const data = await res.json().catch(() => null);
  return (data?.data || []).map((m) => m.id).filter(Boolean);
}

// 消息内容可以是字符串，或部件数组：{ type: 'text', text } / { type: 'image', data: Blob } / { type: 'audio', data: Blob, mime }
async function openaiParts(content) {
  if (typeof content === 'string') return content;
  const out = [];
  for (const part of content) {
    if (part.type === 'text') out.push({ type: 'text', text: part.text });
    else if (part.type === 'image') out.push({ type: 'image_url', image_url: { url: await blobDataURL(part.data) } });
    else if (part.type === 'audio') out.push({ type: 'input_audio', input_audio: { data: await blobToB64(part.data), format: 'wav' } });
  }
  return out;
}

async function geminiParts(content) {
  if (typeof content === 'string') return [{ text: content }];
  const out = [];
  for (const part of content) {
    if (part.type === 'text') out.push({ text: part.text });
    else if (part.type === 'image') out.push({ inline_data: { mime_type: part.mime || 'image/jpeg', data: await blobToB64(part.data) } });
    else if (part.type === 'audio') out.push({ inline_data: { mime_type: part.mime || 'audio/wav', data: await blobToB64(part.data) } });
  }
  return out;
}

function extractText(data, kind) {
  if (!data || typeof data !== 'object') throw new Error('接口返回了无法识别的内容');
  if (data.error) {
    const e = data.error;
    throw new Error((typeof e === 'string' ? e : e.message) || '接口返回错误');
  }
  if (kind === 'gemini') {
    const cand = data.candidates?.[0];
    const text = (cand?.content?.parts || []).map((p) => p.text || '').join('');
    if (!text) throw new Error(cand?.finishReason === 'SAFETY' ? '内容被服务商的安全策略拦截' : '模型没有返回内容');
    return text;
  }
  const c = data.choices?.[0]?.message?.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.text || '').join('') : '';
  if (!text) throw new Error(data.choices?.[0]?.finish_reason === 'content_filter' ? '内容被服务商的安全策略拦截' : '模型没有返回内容');
  return text;
}

// 遇到这些错误，继续跑剩下的镜头 / 字幕块也没有意义（没 Key、没积分、没登录、断网）：整批一起停
export const FATAL_CODES = new Set(['NO_KEY', 'NO_URL', 'NETWORK', 'NO_CREDITS', 'LOGIN_REQUIRED', 'NO_PLATFORM', 'NO_PLATFORM_ASR', 'CREDIT_UNAVAILABLE']);

// 一轮对话。messages: [{ role: 'system' | 'user' | 'assistant', content: 字符串 | 部件数组 }]。返回模型的文字
// forceOwn = true：即使开着平台积分，也用调用方传入的 config（设置页里「测试」自己的 Key 用）
export async function chat(args) {
  const { messages, json = false, signal, config = aiConfig(), temperature = 0.4, timeout = 180, forceOwn = false } = args;
  const onPlatform = platformMode() && !forceOwn;
  const plat = onPlatform ? platformInfo() : null;
  if (onPlatform && !plat?.enabled) throw noPlatform();
  if (!config.key && !onPlatform) throw Object.assign(new Error('还没有填写 API Key（偏好设置 › AI，或开启平台积分）'), { code: 'NO_KEY' });
  if (!config.base && !onPlatform) throw Object.assign(new Error('还没有填写接口地址（偏好设置 › AI）'), { code: 'NO_URL' });
  // 平台积分：服务商和模型由服务器决定，这里只按平台的接口类型拼请求体
  const use = onPlatform ? { ...config, kind: plat.kind, model: plat.model, base: 'https://platform.local' } : config;
  try {
    return await chatOnce({ messages, json, signal, config: use, temperature, timeout });
  } catch (err) {
    // 平台刚换了服务商 / 模型：刷新平台信息后按新配置重试一次（这次请求没有扣积分）
    if (err?.code === 'PLATFORM_CHANGED' && !args.retried) {
      await refreshMe();
      if (!platformInfo()?.enabled) throw noPlatform();
      return chat({ ...args, retried: true });
    }
    throw err;
  }
}

async function chatOnce({ messages, json, signal, config, temperature, timeout }) {
  const ctl = new AbortController();
  const abort = () => ctl.abort();
  signal?.addEventListener('abort', abort);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeout * 1000);
  try {
    const sys = messages.filter((m) => m.role === 'system').map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n\n');
    const rest = messages.filter((m) => m.role !== 'system');
    const headers = { 'Content-Type': 'application/json' };
    let url;
    let body;
    if (config.kind === 'gemini') {
      headers['x-goog-api-key'] = config.key;
      url = `${config.base}/models/${encodeURIComponent(config.model)}:generateContent`;
      body = { contents: [], generationConfig: { temperature } };
      for (const m of rest) body.contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: await geminiParts(m.content) });
      if (sys) body.systemInstruction = { parts: [{ text: sys }] };
      if (json) body.generationConfig.responseMimeType = 'application/json';
    } else {
      headers.Authorization = 'Bearer ' + config.key;
      url = `${config.base}/chat/completions`;
      body = { model: config.model, temperature, stream: false, messages: [] };
      if (sys) body.messages.push({ role: 'system', content: sys });
      for (const m of rest) body.messages.push({ role: m.role, content: await openaiParts(m.content) });
    }
    const res = await send(url, headers, JSON.stringify(body), ctl.signal);
    const data = await res.json().catch(() => null);
    return extractText(data, config.kind);
  } catch (err) {
    if (timedOut) throw new Error('请求超时，请稍后重试');
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

// 要模型返回 JSON 的一轮对话；输出不是合法 JSON 时让它修正一次
export async function chatJSON(args) {
  const base = { ...args, json: true };
  let text = await chat(base);
  let data = parseJSON(text);
  if (data == null || typeof data !== 'object') {
    text = await chat({ ...base, messages: [...args.messages, { role: 'assistant', content: text }, { role: 'user', content: '上面输出的不是合法的 JSON。请修正后只输出一个 JSON，不要任何其它文字。' }] });
    data = parseJSON(text);
  }
  if (data == null || typeof data !== 'object') throw new Error('AI 返回的内容不是有效的 JSON，请重试');
  return data;
}

// 试一下某套自己的配置能不能用（不走平台积分）
export async function testConnection(config) {
  const text = await chat({ config, temperature: 0, forceOwn: true, messages: [{ role: 'user', content: '请只回复四个字：连接成功' }] });
  return text.trim().slice(0, 60);
}

// ---- 语音转文字 ----
// 手工拼 multipart：这样同一套请求 / 转发逻辑也能用于文件上传
function multipart(fields, file, filename) {
  const boundary = '----studio' + Math.random().toString(36).slice(2);
  const parts = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(new Blob([`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`]));
  }
  parts.push(new Blob([`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: audio/wav\r\n\r\n`]), file, new Blob([`\r\n--${boundary}--\r\n`]));
  return { body: new Blob(parts), type: 'multipart/form-data; boundary=' + boundary };
}

const ASR_PROMPT = '你是专业的字幕转写员。把用户给的这段音频逐句转写成文字，并给出每句相对这段音频开头的起止时间（秒，保留两位小数）。\n' +
  '只输出一个 JSON 对象：{"segments":[{"start":0.00,"end":1.20,"text":"…"}]}。\n' +
  '按语义和停顿断句，每条不超过 40 个字（英文不超过 84 个字符）；说话有停顿就分成两条；不要翻译、不要润色，保留语气词和口语；听不清的地方写「（听不清）」；没有人声就返回空的 segments。';

// 用半秒静音试一下语音识别接口通不通
export async function testAsr(config = aiConfig('asr')) {
  const sr = 16000;
  const frames = sr / 2;
  const wav = new ArrayBuffer(44 + frames * 2);
  const v = new DataView(wav);
  const wstr = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  wstr(0, 'RIFF'); v.setUint32(4, 36 + frames * 2, true); wstr(8, 'WAVE');
  wstr(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  wstr(36, 'data'); v.setUint32(40, frames * 2, true);
  await transcribe({ wav: new Blob([wav], { type: 'audio/wav' }), duration: frames / sr, config, forceOwn: true });
  return '连接成功';
}

// 把一段 WAV（16kHz 单声道）转成分句。返回 [{ start, end, text }]，时间是相对这段音频的秒数
export async function transcribe({ wav, duration, signal, config = aiConfig('asr'), forceOwn = false }) {
  const onPlatform = platformMode() && !forceOwn;
  const plat = onPlatform ? platformInfo() : null;
  if (onPlatform && !plat?.enabled) throw noPlatform();
  if (!config.key && !onPlatform) throw Object.assign(new Error('还没有填写语音识别的 API Key（偏好设置 › 智能字幕）'), { code: 'NO_KEY' });
  if (onPlatform && !plat.asr) {
    // 平台没有单独配语音识别接口：Gemini 能直接听音频，交给平台的对话接口；别家不支持
    if (plat.kind !== 'gemini') {
      throw Object.assign(new Error('平台积分暂不支持语音识别：请在「偏好设置 › 智能字幕」里填自己的 API Key'), { code: 'NO_PLATFORM_ASR' });
    }
    const spoken = await chatJSON({
      signal, temperature: 0,
      messages: [{ role: 'system', content: ASR_PROMPT }, { role: 'user', content: [{ type: 'audio', data: wav, mime: 'audio/wav' }] }],
    });
    const heard = Array.isArray(spoken) ? spoken : spoken.segments;
    return Array.isArray(heard) ? toCues(heard) : [];
  }
  if (config.kind === 'whisper' || config.family === 'lmstudio' || onPlatform) {
    // 平台积分下这个地址只是占位：服务器一律转发到平台自己的语音识别接口
    const endpoint = (onPlatform ? 'https://platform.local/v1' : config.base) + '/audio/transcriptions';
    const headers = { Authorization: 'Bearer ' + (onPlatform ? 'platform' : config.key) };
    const form = multipart({ model: config.model, response_format: 'verbose_json' }, wav, 'audio.wav');
    let data;
    try {
      headers['Content-Type'] = form.type;
      data = await (await send(endpoint, headers, form.body, signal)).json();
    } catch (err) {
      // 个别模型不支持 verbose_json：退到只要文字，时间后面再按句长推
      if (err.status !== 400 && err.status !== 422) throw err;
      const plain = multipart({ model: config.model, response_format: 'json' }, wav, 'audio.wav');
      headers['Content-Type'] = plain.type;
      data = await (await send(endpoint, headers, plain.body, signal)).json();
    }
    const segs = Array.isArray(data.segments) ? data.segments : null;
    if (segs && segs.length) {
      return segs.map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: String(s.text || '').trim() })).filter((c) => c.text);
    }
    const text = String(data.text || '').trim();
    return text ? [{ start: 0, end: duration, text }] : [];
  }
  // 对话式接口：音频作为输入的一部分
  const data = await chatJSON({
    config, signal, temperature: 0,
    messages: [{ role: 'system', content: ASR_PROMPT }, { role: 'user', content: [{ type: 'audio', data: wav, mime: 'audio/wav' }] }],
  });
  const list = Array.isArray(data) ? data : data.segments;
  return Array.isArray(list) ? toCues(list) : [];
}

const toCues = (list) => list
  .map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: String(s.text || '').trim() }))
  .filter((c) => c.text)
  .sort((a, b) => a.start - b.start);
