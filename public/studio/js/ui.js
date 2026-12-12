// 界面浮层：轻提示、右键菜单、弹窗、确认 / 输入框、状态栏
import { $, el, icon, isTextInput } from './util.js';
import { bus } from './bus.js';
import { t } from './i18n.js';

export function toast(msg, type = '', ms = 2800) {
  const box = $('toasts');
  const node = el('div', { class: 'toast ' + type, text: t(msg) });
  box.append(node);
  while (box.children.length > 4) box.firstChild.remove();
  setTimeout(() => {
    node.style.transition = 'opacity .25s';
    node.style.opacity = '0';
    setTimeout(() => node.remove(), 260);
  }, ms);
}
bus.on('toast', (msg, type) => toast(msg, type));

export function setStatus(text) {
  $('status-text').textContent = t(text);
}

// 状态栏左下角的细进度条
export function setBusy(text, ratio) {
  const bar = $('busy-bar');
  const on = text != null;
  bar.hidden = !on;
  bar.style.width = on ? (ratio == null ? '100%' : Math.round(ratio * 100) + '%') : '0';
  bar.classList.toggle('indeterminate', on && ratio == null);
  if (on) setStatus(ratio == null ? t(text) : `${t(text)} ${Math.round(ratio * 100)}%`);
  else setStatus('等待操作...');
}

// 分段选择按钮组。options: [[值, 文案, 禁用?]]
export function segControl(options, value, onPick, cls = 'sm') {
  const box = el('div', { class: 'seg ' + cls });
  for (const [key, label, disabled] of options) {
    const btn = el('button', { type: 'button', text: label, disabled: !!disabled });
    btn.classList.toggle('on', key === value);
    btn.addEventListener('click', () => {
      for (const b of box.children) b.classList.toggle('on', b === btn);
      onPick?.(key);
    });
    box.append(btn);
  }
  return box;
}

// ---- 右键菜单 ----
let ctxEl = null;
export function closeMenu() {
  if (ctxEl) {
    ctxEl.remove();
    ctxEl = null;
  }
}
export function menu(items, x, y, below = null) {
  closeMenu();
  ctxEl = el('div', { class: 'ctx', role: 'menu' });
  for (const item of items || []) {
    if (!item || item.label == null) continue;
    if (item === '-') {
      ctxEl.append(el('div', { class: 'ctx-sep' }));
      continue;
    }
    if (item.head) {
      ctxEl.append(el('div', { class: 'ctx-head', text: item.head }));
      continue;
    }
    ctxEl.append(el('button', { type: 'button', role: 'menuitem', class: item.danger ? 'danger' : '', disabled: item.disabled,
      onclick: () => { closeMenu(); item.on?.(); } },
      item.icon ? icon(item.icon) : null,
      el('span', { text: item.label }),
      item.kbd ? el('kbd', { text: item.kbd }) : null));
  }
  document.body.append(ctxEl);
  const r = ctxEl.getBoundingClientRect();
  const left = below ? below.left : x;
  ctxEl.style.left = Math.max(8, Math.min(left, window.innerWidth - r.width - 8)) + 'px';
  ctxEl.style.top = Math.max(8, Math.min(below ? below.bottom : y, window.innerHeight - r.height - 8)) + 'px';
}
document.addEventListener('pointerdown', (e) => {
  if (ctxEl && !ctxEl.contains(e.target)) closeMenu();
}, true);
window.addEventListener('blur', closeMenu);

// ---- 弹窗 ----
const modalStack = [];

export function modal({ title, body, foot, size = '', onClose, closable = true }) {
  const host = $('modal-host');
  host.hidden = false;
  const prev = modalStack[modalStack.length - 1];
  if (prev) prev.el.hidden = true;
  const head = el('div', { class: 'modal-head' }, el('h2', { text: title }));
  const bodyEl = el('div', { class: 'modal-body' });
  const box = el('div', { class: 'modal ' + size, role: 'dialog', 'aria-label': title }, head, bodyEl);
  const api = {
    el: box,
    body: bodyEl,
    close() {
      const i = modalStack.indexOf(api);
      if (i < 0) return;
      modalStack.splice(i, 1);
      box.remove();
      const top = modalStack[modalStack.length - 1];
      if (top) top.el.hidden = false;
      else host.hidden = true;
      onClose?.();
    },
  };
  for (const part of [body].flat(9)) {
    if (part == null || part === false) continue;
    bodyEl.append(part instanceof Node ? part : el('div', { html: String(part) }));
  }
  if (closable) head.append(el('button', { type: 'button', class: 'icon-btn', title: '关闭', 'aria-label': '关闭', onclick: () => api.close() }, icon('close')));
  const footNodes = [foot || []].flat(9).filter(Boolean);
  if (footNodes.length) box.append(el('div', { class: 'modal-foot' }, ...footNodes));
  host.append(box);
  modalStack.push(api);
  return api;
}

export function closeModal() {
  modalStack[modalStack.length - 1]?.close();
}
export const hasModal = () => modalStack.length > 0;

$('modal-host').addEventListener('pointerdown', (e) => {
  if (e.target === $('modal-host')) closeModal();
});

export function confirmDialog({ title = '确认', message, okText = '确定', cancelText = '取消', danger = false }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => { if (!done) { done = true; resolve(value); } };
    const m = modal({
      title,
      body: el('p', { class: 'confirm-msg', text: message }),
      onClose: () => finish(false),
      foot: [
        el('button', { type: 'button', class: 'btn-line', text: cancelText, onclick: () => { m.close(); } }),
        el('button', { type: 'button', class: danger ? 'btn-line danger' : 'primary-btn', text: okText, onclick: () => { finish(true); m.close(); } }),
      ],
    });
  });
}

export function promptDialog({ title, label, value = '', placeholder = '', okText = '确定', multiline = false }) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (result) => { if (!done) { done = true; resolve(result); } };
    const input = multiline ? el('textarea', { rows: 3, value, placeholder }) : el('input', { type: 'text', value, placeholder });
    const ok = () => { finish(input.value.trim() || null); m.close(); };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !multiline) { e.preventDefault(); ok(); }
    });
    const m = modal({
      title,
      body: el('div', { class: 'prompt-box' }, label ? el('label', { class: 'dim small', text: label }) : null, input),
      onClose: () => finish(null),
      foot: [
        el('button', { type: 'button', class: 'btn-line', text: '取消', onclick: () => m.close() }),
        el('button', { type: 'button', class: 'primary-btn', text: okText, onclick: ok }),
      ],
    });
    requestAnimationFrame(() => { input.focus(); input.select?.(); });
  });
}

// 全屏图片查看器
export function viewImage(url, { actions, name } = {}) {
  const bar = el('div', { class: 'v-bar' });
  const box = el('div', { class: 'viewer', role: 'dialog', 'aria-label': name || '图片预览' },
    el('div', { class: 'v-body', onclick: (e) => { if (e.target === e.currentTarget) close(); } }, el('img', { src: url, alt: name || '' })),
    bar);
  const close = () => box.remove();
  for (const a of actions || []) {
    bar.append(el('button', { type: 'button', class: a.primary ? 'primary-btn xs' : 'ghost-btn xs', text: a.label, onclick: () => a.on(close) }));
  }
  bar.append(el('button', { type: 'button', class: 'ghost-btn xs', text: '关闭', onclick: close }));
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  document.body.append(box);
  return { close, el: box };
}

// Esc 统一收口：先关菜单 / 弹窗，再交给各模块的取消逻辑
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented) return;
  if (ctxEl) { closeMenu(); e.preventDefault(); return; }
  if (modalStack.length) { modalStack[modalStack.length - 1].close(); e.preventDefault(); }
});
export { isTextInput };
