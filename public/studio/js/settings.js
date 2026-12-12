// 偏好设置：localStorage 持久化，改动即时广播（change:settings）
import { bus } from './bus.js';
import { clone } from './util.js';

const KEY = 'studio.settings.v1';

export const DEFAULTS = {
  lang: 'auto',                 // auto | zh | en
  assetSize: 'md',              // sm | md | lg
  assetLayout: 'grid',          // grid | list
  autoRestore: true,
  autoSave: true,
  showDebug: false,
  fps: 25,
  fpsAuto: true,                // 导入时自动对齐片源帧率
  snap: 0,                      // 磁吸强度（帧），0 = 关闭
  markerPause: true,            // 打点自动暂停（播放中按 M 添加标记时自动停下）
  hoverScrub: true,             // 悬停无极预览
  detect: { engine: 'auto', sensitivity: 100, minShot: 0.5, mode: 'fast', showCuts: true },
  ai: {
    provider: 'qwen', model: 'qwen-vl-plus', key: '', baseUrl: '', style: '',
    audioProvider: 'gemini', audioModel: 'gemini-2.5-flash', audioKey: '',
    asr: { provider: 'whisper', model: 'whisper-1', key: '', baseUrl: '' },
    fill: { shotSize: true, camera: true, lighting: true, content: true },
    platform: false,              // 平台积分模式：AI 请求经服务器转发，按截图张数扣积分，无需自己的 Key
  },
  export: { resolution: 'source', perVideoDir: true },
  columns: { shotSize: true, camera: true, lighting: true, content: true, note: true },
  tableThumbs: true,            // 分镜表显示画面列
  boardAutoplay: true,          // 故事板悬停时自动播放
  layout: { left: 280, right: 300, deck: 0.4 },
};

function merge(base, extra) {
  for (const [k, v] of Object.entries(extra || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && typeof base[k] === 'object' && base[k]) merge(base[k], v);
    else base[k] = v;
  }
  return base;
}

function load() {
  try {
    return merge(clone(DEFAULTS), JSON.parse(localStorage.getItem(KEY) || '{}'));
  } catch {
    return clone(DEFAULTS);
  }
}

export const settings = load();

export function saveSettings(patch) {
  merge(settings, patch);
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch { /* 隐私模式等场景存不进去，仅本次会话有效 */ }
  bus.emit('change:settings', patch);
}

export function resetSettings() {
  for (const k of Object.keys(settings)) delete settings[k];
  Object.assign(settings, clone(DEFAULTS));
  try { localStorage.removeItem(KEY); } catch { /* ignore */ }
  bus.emit('change:settings', null);
  bus.emit('change:lang');
}
