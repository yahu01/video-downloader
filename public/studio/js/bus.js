// 全局状态与事件总线：任何模块 set() 之后，关心该键的模块通过 change:<键> 收到通知
import { Emitter } from './util.js';

export const bus = new Emitter();

export const S = {
  view: 'workspace',        // workspace | audio | canvas
  deck: 'timeline',         // timeline | table | board
  leftTab: 'assets',        // assets | scopes
  rightTab: 'ai',           // ai | subs
  aiMode: 'shot',           // shot | film
  project: null,            // 当前工程（见 project.js）
  t: 0,                     // 播放头时间（秒）
  playing: false,
  speed: 1,
  pxPerSec: 60,             // 时间线缩放
  scrollX: 0,               // 时间线左边缘对应的时间（秒）
  shotKey: null,            // 选中的镜头 key
  hoverT: null,             // 时间线悬停时间（悬停预览用）
  assetsSel: new Set(),     // 素材栏多选
  assetsTab: 'videos',      // videos | images | boards
  subsSel: null,            // 选中的字幕条 id
};

const EVENT_OF = {
  view: 'view', deck: 'deck', leftTab: 'leftTab', rightTab: 'rightTab', aiMode: 'aiMode',
  project: 'project', t: 'time', playing: 'play', speed: 'play', pxPerSec: 'zoom',
  scrollX: 'scroll', shotKey: 'select', hoverT: 'hover', assetsSel: 'assetsSel', assetsTab: 'assetsTab',
  subsSel: 'subsSel',
};

export function set(patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (S[k] === v) continue;
    S[k] = v;
    const ev = EVENT_OF[k];
    if (ev && ev !== k) bus.emit('change:' + ev, v, k);
    bus.emit('change:' + k, v, k);
  }
}

// 轻量进度提示：busy = null 表示空闲
export function busy(text, progress) {
  set({ busyText: text || null, busyProgress: progress ?? null });
  bus.emit('busy', text || null, progress ?? null);
}
