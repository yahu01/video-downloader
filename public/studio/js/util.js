// 通用小工具：DOM、格式化、下载、事件发射器
export const $ = (id, root = document) => root.getElementById(id);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const SVG_NS = 'http://www.w3.org/2000/svg';

export function el(tag, attrs, ...children) {
  const node = tag.startsWith('svg:')
    ? document.createElementNS(SVG_NS, tag.slice(4))
    : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') node.setAttribute('class', v);
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  append(node, children);
  return node;
}

// 往节点里加子节点：会拍平数组、跳过 null / false（直接用原生 append 会把它们变成字面量 "null"）
export function append(node, children) {
  for (const c of children.flat(9)) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : String(c));
  }
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

// 行内图标：<use href="#i-名称">
export function icon(name, cls = 'i') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

export function iconHTML(name, cls = 'i') {
  return `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

export class Emitter {
  constructor() { this._m = new Map(); }
  on(ev, fn) {
    if (!this._m.has(ev)) this._m.set(ev, new Set());
    this._m.get(ev).add(fn);
    return () => this.off(ev, fn);
  }
  once(ev, fn) {
    const off = this.on(ev, (...a) => { off(); fn(...a); });
    return off;
  }
  off(ev, fn) { this._m.get(ev)?.delete(fn); }
  emit(ev, ...args) {
    const set = this._m.get(ev);
    if (!set) return;
    for (const fn of [...set]) {
      try { fn(...args); } catch (err) { console.error('[bus]', ev, err); }
    }
  }
}

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const lerp = (a, b, k) => a + (b - a) * k;
export const uid = (prefix = '') => prefix + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4);

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 让出事件循环，长任务里定期调用避免卡界面
export const nextTick = () => new Promise((r) => setTimeout(r, 0));
export const nextFrame = () => new Promise((r) => requestAnimationFrame(r));
// 下一帧回调：优先 requestAnimationFrame；页面在后台或内嵌浏览器里 rAF 不触发时，用定时器兜底。返回取消函数
export function onNextFrame(fn, fallbackMs = 50) {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    fn();
  };
  const raf = requestAnimationFrame(run);
  const timer = setTimeout(run, fallbackMs);
  return () => {
    done = true;
    cancelAnimationFrame(raf);
    clearTimeout(timer);
  };
}

export function debounce(fn, wait = 200) {
  let timer = null;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
  wrapped.cancel = () => clearTimeout(timer);
  wrapped.now = (...args) => { clearTimeout(timer); fn(...args); };
  return wrapped;
}

export function throttle(fn, wait = 60) {
  let last = 0, timer = null, pendingArgs = null;
  return (...args) => {
    pendingArgs = args;
    const run = () => { last = performance.now(); timer = null; fn(...pendingArgs); };
    const left = wait - (performance.now() - last);
    if (left <= 0) run();
    else if (!timer) timer = setTimeout(run, left);
  };
}

// ---- 时间格式 ----
// 时间线刻度用：不足 1 小时显示 mm:ss，否则 h:mm:ss
export function fmtClock(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(ss)}` : `${pad(m)}:${pad(ss)}`;
}

// 帧时间码 HH:MM:SS:FF
export function fmtTC(sec, fps = 25) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const fd = 1 / (fps || 25);
  const frames = Math.round(sec / fd);
  const f = fps >= 59 ? Math.round(frames % Math.round(fps)) : frames % Math.round(fps);
  const total = Math.floor(frames / Math.round(fps));
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(total / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}:${pad(f)}`;
}

// 表格里的时间段：00:00 – 00:07
export function fmtRange(a, b) {
  return `${fmtClock(a)} – ${fmtClock(b)}`;
}

export function fmtDur(sec) {
  if (!isFinite(sec)) return '-';
  if (sec < 60) return sec.toFixed(1) + 's';
  const m = Math.floor(sec / 60), s = Math.round(sec % 60);
  return s ? `${m}m${s}s` : `${m}m`;
}

export function fmtBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return (n / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + units[i];
}

// 文件名里的非法字符
export function safeName(name, fallback = '未命名') {
  const s = String(name || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return s || fallback;
}

export function stripExt(name) {
  return String(name || '').replace(/\.[^.]+$/, '');
}

// ---- 媒体小工具 ----
export function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.92) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('画面导出失败'))), type, quality);
  });
}

export function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(blob);
  });
}

export function createCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

// 等比缩到最长边不超过 maxW
export function fitSize(w, h, maxW) {
  const k = Math.min(1, maxW / Math.max(w, h));
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
}

// ---- 下载 / 剪贴板 ----
export function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 非安全上下文或权限被拒时的兜底
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

export function copyImage(blob) {
  const item = new ClipboardItem({ 'image/png': blob });
  return navigator.clipboard.write([item]);
}

// ---- 杂项 ----
export function formatError(err) {
  if (!err) return '未知错误';
  if (err.name === 'AbortError') return '已取消';
  if (err.name === 'NotAllowedError') return '权限被拒绝，请在浏览器地址栏允许访问';
  if (err.name === 'NotFoundError') return '没有找到对应的文件或文件夹';
  if (err.name === 'QuotaExceededError') return '浏览器存储空间不足，请到「设置 › 存储」清理';
  return err.message || String(err);
}

// 简易深拷贝（仅用于纯数据）
export function clone(obj) {
  return obj == null ? obj : JSON.parse(JSON.stringify(obj));
}

export function escapeHTML(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// 从模型回复里抠出第一段 JSON
export function parseJSON(text) {
  if (!text) return null;
  const trimmed = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = trimmed.search(/[{[]/);
  if (start < 0) return null;
  const body = trimmed.slice(start);
  try { return JSON.parse(body); } catch { /* 继续尝试截断修复 */ }
  // 去掉尾部多余内容后重试
  for (const end of [body.lastIndexOf('}'), body.lastIndexOf(']')]) {
    if (end > 0) {
      try { return JSON.parse(body.slice(0, end + 1)); } catch { /* ignore */ }
    }
  }
  return null;
}

export function isTextInput(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function hasCJK(s) {
  return /[\u3400-\u9fff\uf900-\ufaff]/.test(s);
}
