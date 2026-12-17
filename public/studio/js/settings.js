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
    platformOptOut: false,        // true = 不用平台积分，改用下面填的自己的 Key（默认登录就用积分）
    shotFrames: 'auto',           // 单镜分析截图帧数：'auto'（按镜头长短 1–3 帧）或固定 1–8
    outputLang: 'zh',             // AI 输出语言：zh | en
    presets: [],                  // 用户自定义分析预设：[{ name, text }]
  },
  tableFilter: 'all',           // 分镜表筛选：all / fav / ai / todo
  boardRefCol: false,           // 画布分镜表是否显示空白「参考列」
  volume: 1,                    // 播放音量 0–1
  muted: false,
  export: { resolution: 'source', perVideoDir: true },
  columns: { content: true, shotSize: true, lighting: true, style: true, camera: true, tone: true, voice: true, aiPrompt: true, note: true },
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
